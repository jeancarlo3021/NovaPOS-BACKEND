import { Hono } from 'hono';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';
import {
  corregirArqueo, validarCorreccion, describirCambios,
  type CorreccionArqueo,
} from '../services/cierreCorregido.js';

/**
 * MODIFICAR UN CIERRE DE CAJA, CON PERMISO DEL ADMIN.
 *
 * El problema: un cierre mal hecho no se podía arreglar. El cajero teclea
 * ₡39.210 donde contó ₡29.210 y el turno queda con un faltante de diez mil que
 * no existe. Registra una salida de cajón de más y el arqueo del día arrastra
 * el error para siempre.
 *
 * Pero un cierre es lo que se archiva: si el cajero lo puede cambiar solo, el
 * arqueo deja de ser un control y pasa a ser una opinión. Así que el cambio
 * necesita permiso de alguien que no esté en la caja.
 *
 * ── EL FLUJO ──────────────────────────────────────────────────────────────
 *   1. El cajero PIDE: dice qué quiere corregir y por qué.
 *   2. Al admin le llega un WhatsApp con el detalle y un código de 6 dígitos.
 *   3. El admin lo pasa si está de acuerdo. Si no, no hace nada: el código
 *      vence solo.
 *   4. El cajero entra el código y el cambio se aplica, con rastro.
 *
 * ── LO QUE HACE QUE ESTO SIRVA DE ALGO ────────────────────────────────────
 * El código vale para ESE cambio y para nada más. Se ata a la huella del
 * cambio (`payload_hash`), así que un código aprobado para corregir ₡100 no
 * sirve para corregir ₡100.000: cambiar el monto después del sí lo invalida.
 * Sin eso, pedir permiso para una cosa y aplicar otra sería trivial, y todo
 * este camino no protegería nada.
 *
 * Y lo que el cajero NO puede tocar por acá: las ventas del turno, los medios
 * de pago, las anuladas. Eso es lo que el sistema midió. Un arqueo compara lo
 * que el sistema dice con lo que la persona contó; si la persona puede mover
 * los dos lados, no compara nada.
 */
const cashCloseEdits = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

/** Cuánto vive un código. Suficiente para una llamada, no para el otro turno. */
const MINUTOS_DE_VIDA = 30;
/** A los 5 intentos el permiso muere: 6 dígitos se adivinan si se deja probar. */
const INTENTOS_MAXIMOS = 5;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Comparación en tiempo constante: comparar hashes con `===` filtra el prefijo. */
function mismoHash(a: string, b: string): boolean {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * La huella del cambio pedido.
 *
 * Las llaves se ordenan para que el mismo cambio dé siempre la misma huella:
 * `{cash:1,card:2}` y `{card:2,cash:1}` son el mismo cambio, y si dieran
 * huellas distintas el código se invalidaría solo por el orden en que la
 * pantalla armó el objeto.
 */
function huellaDe(action: string, payload: unknown): string {
  const ordenar = (v: any): any => {
    if (Array.isArray(v)) return v.map(ordenar);
    if (v && typeof v === 'object') {
      return Object.keys(v).sort().reduce((acc: any, k) => { acc[k] = ordenar(v[k]); return acc; }, {});
    }
    return v;
  };
  return sha(`${action}:${JSON.stringify(ordenar(payload))}`);
}

/** El teléfono enmascarado, para poder decir a quién se le avisó sin exponerlo. */
function enmascarar(tel: string): string {
  const s = String(tel ?? '').replace(/\D/g, '');
  return s.length <= 4 ? '****' : `****${s.slice(-4)}`;
}

/**
 * A quién se le pide permiso.
 *
 * Al dueño primero y después a los admin: el dueño es quien responde por la
 * plata. Tiene que tener teléfono; sin teléfono no hay a dónde mandar el
 * código, y eso se le dice al cajero en vez de dejarlo esperando un WhatsApp
 * que nunca va a llegar.
 */
async function quienAutoriza(tenantId: string, exceptoUserId: string) {
  const { data, error } = await db.from('users')
    .select('id, full_name, email, role, phone')
    .eq('tenant_id', tenantId)
    .in('role', ['owner', 'admin']);
  if (error) throw new Error(error.message);
  const candidatos = (data ?? [])
    /* No se le pide permiso a uno mismo: la gracia es que autorice otro. */
    .filter(u => u.id !== exceptoUserId)
    .filter(u => String(u.phone ?? '').replace(/\D/g, '').length >= 8)
    .sort((a, b) => (a.role === 'owner' ? -1 : 0) - (b.role === 'owner' ? -1 : 0));
  return candidatos[0] ?? null;
}

/** La caja, con su cierre. */
async function cajaDe(tenantId: string, id: string) {
  const { data, error } = await db.from('cash_sessions')
    .select('id, user_id, status, opening_amount, opening_usd, closing_amount, closing_usd,'
      + ' opening_date, closing_date, cierre_detalle, edit_count')
    .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
  if (error) throw new Error(error.message);
  return data as any;
}

/**
 * POST /:id/solicitar — el cajero pide permiso.
 *
 * Devuelve a quién se le avisó (enmascarado) y cuándo vence, nunca el código:
 * si la respuesta trajera el código, el cajero se autorizaría solo mirando la
 * pestaña de red del navegador.
 */
cashCloseEdits.post('/:id/solicitar', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId = c.get('userId');
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({} as any));

    const action = String(body?.action ?? '');
    if (!['arqueo', 'movimientos'].includes(action)) return fail(c, 'Acción inválida', 422);
    const motivo = String(body?.reason ?? '').trim();
    if (motivo.length < 5) {
      return fail(c, 'Escribí el motivo: es lo que el admin lee para decidir', 422);
    }

    const caja = await cajaDe(tenantId, id);
    if (!caja) return fail(c, 'Caja no encontrada', 404);
    if (caja.status !== 'closed') {
      return fail(c, 'La caja todavía está abierta: el cierre se corrige después de cerrarla', 409);
    }

    /* El cambio se valida ANTES de molestar al admin: pedirle permiso para
       algo que después no se va a poder aplicar le quema la confianza en el
       aviso. */
    let descripcion = '';
    if (action === 'arqueo') {
      const malo = validarCorreccion(body?.payload ?? {});
      if (malo) return fail(c, malo, 422);
      const prueba = corregirArqueo(caja.cierre_detalle ?? null, body.payload as CorreccionArqueo);
      if (prueba.cambios.length === 0) {
        return fail(c, 'Esos montos son los que ya tiene el cierre: no hay nada que corregir', 422);
      }
      descripcion = describirCambios(prueba.cambios)
        + `\nDiferencia: ${Math.round(Number(caja.cierre_detalle?.difference ?? 0)).toLocaleString('es-CR')}`
        + ` -> ${Math.round(prueba.detalle.difference).toLocaleString('es-CR')}`;
    } else {
      const movs: any[] = Array.isArray(body?.payload?.movimientos) ? body.payload.movimientos : [];
      if (movs.length === 0) return fail(c, 'No se indicó ningún movimiento', 422);
      descripcion = movs.map(m => m?.borrar
        ? `Quitar: ${m?.description ?? m?.id}`
        : `${m?.description ?? m?.id}: ${Math.round(Number(m?.amount ?? 0)).toLocaleString('es-CR')}`).join('\n');
    }

    const admin = await quienAutoriza(tenantId, userId);
    if (!admin) {
      return fail(c,
        'No hay un dueño o admin con teléfono registrado para pedirle el código. '
        + 'Ponele el teléfono en Usuarios y volvé a intentar.', 409);
    }

    const codigo = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const { data: quien } = await db.from('users').select('full_name, email').eq('id', userId).maybeSingle();
    const nombreCajero = (quien as any)?.full_name || (quien as any)?.email || 'un cajero';

    const { data: req, error: eReq } = await db.from('cash_close_auth_requests')
      .insert({
        tenant_id: tenantId,
        cash_session_id: id,
        action,
        payload: body.payload ?? {},
        payload_hash: huellaDe(action, body.payload ?? {}),
        reason: motivo,
        code_hash: sha(codigo),
        requested_by: userId,
        requested_name: nombreCajero,
        notified_to: enmascarar(admin.phone),
        expires_at: new Date(Date.now() + MINUTOS_DE_VIDA * 60_000).toISOString(),
      })
      .select('id, expires_at, notified_to')
      .single();
    if (eReq) throw new Error(eReq.message);

    /* El aviso. Si falla, la solicitud queda viva y se dice por qué: el admin
       puede tener el código por otra vía, y borrar la solicitud por un fallo
       de WhatsApp obligaría a escribir el motivo de nuevo. */
    const texto = [
      `*Permiso para corregir un cierre de caja*`,
      ``,
      `${nombreCajero} pide corregir el cierre del`,
      `${new Date(caja.closing_date ?? caja.opening_date).toLocaleString('es-CR', { timeZone: 'America/Costa_Rica' })}.`,
      ``,
      `Motivo: ${motivo}`,
      ``,
      descripcion,
      ``,
      `Si estás de acuerdo, pasale este código:`,
      `*${codigo}*`,
      ``,
      `Vence en ${MINUTOS_DE_VIDA} minutos y sirve una sola vez, solo para este cambio.`,
      `Si no estás de acuerdo, no hagas nada.`,
    ].join('\n');

    let estado = 'enviado';
    try {
      const { sendText, whatsappEnabled } = await import('../services/whatsapp.js');
      if (!whatsappEnabled()) estado = 'sin_whatsapp';
      else {
        const r: any = await sendText(admin.phone as string, texto);
        estado = r?.ok === false ? `error: ${String(r?.error ?? '').slice(0, 120)}` : 'enviado';
      }
    } catch (e: any) {
      estado = `error: ${String(e?.message ?? e).slice(0, 120)}`;
    }
    await db.from('cash_close_auth_requests').update({ notify_status: estado }).eq('id', req.id);

    return ok(c, {
      request_id: req.id,
      /* El nombre y el teléfono tapado: el cajero tiene que saber a quién
         llamar si el WhatsApp no llegó. */
      admin: admin.full_name || admin.email,
      notificado_a: req.notified_to,
      expira: req.expires_at,
      envio: estado,
      resumen: descripcion,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /:id/aplicar — con el código, se aplica.
 *
 * Cada «no» cuesta un intento y a los 5 el permiso muere. Y el código se
 * valida contra la huella del cambio: el que se manda ahora tiene que ser el
 * mismo que el admin aprobó.
 */
cashCloseEdits.post('/:id/aplicar', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId = c.get('userId');
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({} as any));
    const codigo = String(body?.code ?? '').replace(/\D/g, '');
    const requestId = String(body?.request_id ?? '');
    if (codigo.length !== 6) return fail(c, 'El código son 6 dígitos', 422);

    const { data: req, error: eReq } = await db.from('cash_close_auth_requests')
      .select('*').eq('id', requestId).eq('tenant_id', tenantId).maybeSingle();
    if (eReq) throw new Error(eReq.message);
    if (!req) return fail(c, 'No existe esa solicitud', 404);
    if ((req as any).cash_session_id !== id) return fail(c, 'La solicitud no es de esta caja', 409);
    if ((req as any).used_at) return fail(c, 'Ese código ya se usó', 409);
    if (new Date((req as any).expires_at).getTime() < Date.now()) {
      return fail(c, 'El código venció. Pedí uno nuevo.', 409);
    }
    if (Number((req as any).attempts ?? 0) >= INTENTOS_MAXIMOS) {
      return fail(c, 'Se falló el código demasiadas veces. Pedí uno nuevo.', 429);
    }

    /* EL CAMBIO TIENE QUE SER EL QUE SE APROBÓ. Sin esto, el permiso serviría
       para aplicar cualquier otra cosa. */
    const payload = body?.payload ?? (req as any).payload;
    if (huellaDe((req as any).action, payload) !== (req as any).payload_hash) {
      return fail(c, 'El cambio no es el que se autorizó. Pedí un código nuevo para este cambio.', 409);
    }

    if (!mismoHash(sha(codigo), (req as any).code_hash)) {
      const quedan = INTENTOS_MAXIMOS - (Number((req as any).attempts ?? 0) + 1);
      await db.from('cash_close_auth_requests')
        .update({ attempts: Number((req as any).attempts ?? 0) + 1 }).eq('id', requestId);
      return fail(c, quedan > 0
        ? `Código incorrecto. Te quedan ${quedan} intento(s).`
        : 'Código incorrecto. Se agotaron los intentos: pedí uno nuevo.', 403);
    }

    const caja = await cajaDe(tenantId, id);
    if (!caja) return fail(c, 'Caja no encontrada', 404);

    const { data: cajero } = await db.from('users').select('full_name, email').eq('id', userId).maybeSingle();
    const antes = {
      cierre_detalle: caja.cierre_detalle,
      closing_amount: caja.closing_amount, closing_usd: caja.closing_usd,
      opening_amount: caja.opening_amount, opening_usd: caja.opening_usd,
    };

    let despues: any = null;
    let cambios: any[] = [];

    if ((req as any).action === 'arqueo') {
      const r = corregirArqueo(caja.cierre_detalle ?? null, payload as CorreccionArqueo);
      cambios = r.cambios;
      const { error } = await db.from('cash_sessions').update({
        ...r.columnas,
        cierre_detalle: r.detalle,
        edited_at: new Date().toISOString(),
        edit_count: Number(caja.edit_count ?? 0) + 1,
        updated_at: new Date().toISOString(),
      }).eq('id', id).eq('tenant_id', tenantId);
      if (error) throw new Error(error.message);
      despues = { cierre_detalle: r.detalle, ...r.columnas };
    } else {
      /* Movimientos del turno: corregir el monto o quitarlo. Solo los de ESTA
         caja, comprobado contra la base y no contra lo que mandó la pantalla. */
      const movs: any[] = Array.isArray((payload as any)?.movimientos) ? (payload as any).movimientos : [];
      const ids = movs.map(m => String(m?.id)).filter(Boolean);
      const { data: suyos, error: eMov } = await db.from('cash_movements')
        .select('id, type, amount, description').eq('cash_session_id', id).in('id', ids);
      if (eMov) throw new Error(eMov.message);
      const propios = new Set((suyos ?? []).map((m: any) => String(m.id)));
      const ajenos = ids.filter(x => !propios.has(x));
      if (ajenos.length) return fail(c, 'Algún movimiento no es de esta caja', 409);

      for (const m of movs) {
        if (m?.borrar) {
          const { error } = await db.from('cash_movements').delete().eq('id', m.id).eq('cash_session_id', id);
          if (error) throw new Error(error.message);
        } else {
          const monto = Number(m?.amount);
          if (!Number.isFinite(monto)) return fail(c, 'Monto inválido en un movimiento', 422);
          const { error } = await db.from('cash_movements')
            .update({ amount: monto, description: m?.description ?? undefined })
            .eq('id', m.id).eq('cash_session_id', id);
          if (error) throw new Error(error.message);
        }
      }
      const { data: quedaron } = await db.from('cash_movements')
        .select('id, type, amount, description').eq('cash_session_id', id);
      cambios = movs.map(m => ({
        campo: String(m?.id), etiqueta: m?.description ?? 'Movimiento',
        antes: Number((suyos ?? []).find((x: any) => String(x.id) === String(m?.id))?.amount ?? 0),
        despues: m?.borrar ? 0 : Number(m?.amount ?? 0),
      }));
      await db.from('cash_sessions').update({
        edited_at: new Date().toISOString(),
        edit_count: Number(caja.edit_count ?? 0) + 1,
        updated_at: new Date().toISOString(),
      }).eq('id', id).eq('tenant_id', tenantId);
      despues = { cash_movements: quedaron ?? [] };
    }

    /* El código se quema DESPUÉS de aplicar: si se quemara antes y el cambio
       fallara, el cajero se quedaría sin permiso y sin corrección. */
    await db.from('cash_close_auth_requests').update({ used_at: new Date().toISOString() }).eq('id', requestId);

    /* El rastro. Si esto falla no se deshace el cambio —la plata ya quedó
       corregida—, pero se avisa: un cierre corregido sin rastro es lo que hay
       que poder detectar. */
    let rastro = true;
    const { error: eAud } = await db.from('cash_close_edits').insert({
      tenant_id: tenantId,
      cash_session_id: id,
      request_id: requestId,
      action: (req as any).action,
      before_state: antes,
      after_state: despues,
      reason: (req as any).reason,
      edited_by: userId,
      edited_name: (cajero as any)?.full_name || (cajero as any)?.email || null,
      authorized_name: (req as any).notified_to,
    });
    if (eAud) { rastro = false; console.error('[cierre] no se pudo guardar el rastro:', eAud.message); }

    return ok(c, {
      ok: true,
      cambios,
      rastro,
      aviso: rastro ? undefined
        : 'El cambio se aplicó pero no se pudo guardar el rastro. Avisale a soporte: '
          + 'puede faltar correr la migración 165.',
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /:id/ediciones — el rastro de esa caja.
 *
 * Para que el dueño pueda ver, de un cierre corregido, qué decía antes. Un
 * arqueo que cambió y no se puede comparar con el original no sirve de control.
 */
cashCloseEdits.get('/:id/ediciones', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data, error } = await db.from('cash_close_edits')
      .select('id, action, before_state, after_state, reason, edited_name, authorized_name, created_at')
      .eq('tenant_id', tenantId).eq('cash_session_id', c.req.param('id'))
      .order('created_at', { ascending: false }).limit(50);
    /* Sin la migración 165 no hay rastro que mostrar, pero la pantalla del
       cierre sí tiene que abrir. */
    if (error) return ok(c, { rows: [], available: false, message: error.message });
    return ok(c, { rows: data ?? [], available: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

export default cashCloseEdits;
