import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';
import {
  ganaPorCompra, puedeCanjear, costoDelCanje, estadoDeTarjeta, metaDe,
  nuevoCodigo, normalizarCodigo, codigoPosible, unidadDe,
  type Programa,
} from '../services/puntos.js';

/**
 * PROGRAMA DE PUNTOS Y SELLOS. Ver migración 158.
 *
 * Dos superficies:
 *
 *  · `/api/puntos` — el negocio: configurar el programa, dar tarjetas, sumar
 *    sellos, canjear premios y ver cómo va.
 *  · `/tarjeta` (público, sin token) — el cliente: ver su tarjeta y darse de
 *    alta escaneando el QR de la caja. Sin cuenta y sin app, que es lo único
 *    que hace que alguien la use.
 *
 * Está pensado para venderse SOLO. Nada de acá necesita el punto de venta: los
 * sellos se pueden sumar a mano desde la pantalla del programa, escaneando el
 * código del cliente. El enganche con el cobro es un extra, no un requisito.
 */
export const puntos = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

const SIN_TABLA = 'El programa de puntos necesita la migración 158, que todavía no se corrió.';
const sinTabla = (m?: string) => /loyalty_/.test(m ?? '');

const ProgramaSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  mode: z.enum(['sellos', 'puntos']).optional(),
  stamps_goal: z.number().int().min(1).max(100).optional(),
  min_purchase: z.number().min(0).optional(),
  colones_per_point: z.number().positive().optional(),
  points_goal: z.number().int().min(1).max(1_000_000).optional(),
  reward_text: z.string().min(1).max(160).optional(),
  /**
   * Qué es el premio. `producto` lo entrega del catálogo (el canje puede meterlo
   * al carrito en ₡0 y el inventario baja solo); `descuento` rebaja la venta de
   * ese momento; `texto` es lo que no está en el catálogo.
   */
  reward_type: z.enum(['texto', 'producto', 'descuento']).optional(),
  reward_product_id: z.string().uuid().nullable().optional(),
  reward_discount_pct: z.number().min(0.01).max(100).nullable().optional(),
  reward_discount_amount: z.number().positive().nullable().optional(),
  design: z.record(z.any()).optional(),
  expires_days: z.number().int().min(1).max(3650).nullable().optional(),
  is_active: z.boolean().optional(),
});

/**
 * El token de la calcomanía NFC.
 *
 * Largo y al azar porque va impreso en un tag que cualquiera puede leer: lo
 * único que protege es que no se pueda adivinar el de OTRO negocio. Que el
 * dueño del tag lo lea es inevitable y no importa — el sello que pide igual
 * lo tiene que aprobar el cajero.
 */
function nuevoToken(): string {
  const c = (globalThis.crypto as any);
  if (c?.randomUUID) return String(c.randomUUID()).replace(/-/g, '');
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

/** Dirección pública del alta, a partir del nombre del negocio. */
function slugDe(nombre: string): string {
  const base = String(nombre ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    .slice(0, 28);
  return `${base || 'tarjeta'}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * EL SALDO SE RECALCULA DE LOS MOVIMIENTOS, SIEMPRE.
 *
 * Las columnas `stamps`/`points` son una copia para poder leer el saldo en la
 * caja sin sumar cien filas. La verdad son los movimientos. Si las dos cosas
 * se pudieran separar —un insert que falla a mitad, dos cobros a la vez— la
 * tarjeta diría 7 y el historial 6, y no habría forma de saber cuál miente.
 * Recalcular después de cada escritura cuesta una consulta y cierra esa puerta.
 */
async function recalcular(cardId: string, modo: string) {
  const { data } = await db.from('loyalty_movements')
    .select('amount, kind').eq('card_id', cardId);
  const filas = (data ?? []) as any[];
  const saldo = filas.reduce((s, m) => s + (Number(m.amount) || 0), 0);
  const ganado = filas.filter(m => Number(m.amount) > 0).reduce((s, m) => s + Number(m.amount), 0);
  const canjeado = filas.filter(m => m.kind === 'canje').reduce((s, m) => s - Number(m.amount), 0);
  const premios = filas.filter(m => m.kind === 'canje').length;
  const campo = modo === 'sellos' ? 'stamps' : 'points';
  const cambios: Record<string, any> = {
    [campo]: Math.max(0, saldo),
    total_earned: ganado,
    total_redeemed: canjeado,
    rewards_given: premios,
    last_activity: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  await db.from('loyalty_cards').update(cambios).eq('id', cardId);
  return Math.max(0, saldo);
}

/** Suma uno a un contador. Que se pierda una vista no le importa a nadie. */
async function sumarContador(tabla: string, id: string, campo: string) {
  try {
    const { data } = await db.from(tabla).select(campo).eq('id', id).maybeSingle();
    const n = Number((data as any)?.[campo]) || 0;
    await db.from(tabla).update({ [campo]: n + 1 }).eq('id', id);
  } catch { /* un contador no puede tumbar una pantalla */ }
}

/** El programa activo del negocio, o null. */
async function programaDe(tenantId: string): Promise<any | null> {
  const { data, error } = await db.from('loyalty_programs')
    .select('*').eq('tenant_id', tenantId).eq('is_active', true).maybeSingle();
  if (error) {
    if (sinTabla(error.message)) return null;
    throw new Error(error.message);
  }
  return data ?? null;
}

// ── GET /programa ─────────────────────────────────────────────────────────
puntos.get('/programa', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data, error } = await db.from('loyalty_programs')
      .select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(1);
    if (error) {
      if (sinTabla(error.message)) return ok(c, { programa: null, aviso: SIN_TABLA });
      throw new Error(error.message);
    }
    let prog = (data ?? [])[0] ?? null;
    /**
     * Los programas creados ANTES de la migración 160 no tienen token de tag.
     * Se les genera al leerlos, una sola vez: pedirle al negocio que «vuelva a
     * guardar» para habilitar una función nueva es hacerle hacer un trámite
     * que el sistema puede hacer solo.
     */
    if (prog && !(prog as any).stamp_token) {
      const { data: conToken } = await db.from('loyalty_programs')
        .update({ stamp_token: nuevoToken() })
        .eq('id', (prog as any).id).eq('tenant_id', tenantId).select().single();
      if (conToken) prog = conToken;
    }
    return ok(c, { programa: prog });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * Reenvía la plantilla a Google al guardar el programa.
 *
 * Lo que el negocio cambia acá —el logo, el color, el premio— es exactamente
 * lo que se ve en la tarjeta que el cliente ya tiene en el teléfono. Dejarlo
 * para un segundo botón significa que casi siempre quedan distintos: nadie
 * guarda un color y después se acuerda de «enviar la plantilla».
 *
 * NUNCA tumba el guardado. El programa ya quedó en la base cuando esto corre,
 * y que Google esté caído no puede hacerle creer al negocio que su cambio no
 * se guardó. Si falla, se devuelve el motivo y la pantalla lo cuenta aparte,
 * con el botón de reenviar a mano al lado.
 */
async function sincronizarWallet(tenantId: string, prog: any): Promise<{
  enviada: boolean; error?: string;
}> {
  try {
    const { estadoWallet, asegurarClase } = await import('../services/walletGoogle.js');
    if (!estadoWallet().configurado) return { enviada: false };

    const { data: t } = await db.from('tenants').select('name').eq('id', tenantId).maybeSingle();
    const claseId = await asegurarClase(prog, String((t as any)?.name ?? ''));
    await db.from('loyalty_programs').update({
      wallet_google_class_id: claseId,
      wallet_google_synced_at: new Date().toISOString(),
    }).eq('id', prog.id).then(() => {}, () => {});
    return { enviada: true };
  } catch (e: any) {
    console.warn('[wallet] no se pudo reenviar la plantilla al guardar:', e?.message);
    return { enviada: false, error: e?.message ?? 'Google no respondió' };
  }
}

// ── PUT /programa — crear o cambiar ───────────────────────────────────────
puntos.put('/programa', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const parsed = ProgramaSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, parsed.error.message, 422);

    const { data: existe } = await db.from('loyalty_programs')
      .select('id, public_slug').eq('tenant_id', tenantId).limit(1).maybeSingle();

    if (existe) {
      const { data, error } = await db.from('loyalty_programs')
        .update({ ...parsed.data, updated_at: new Date().toISOString() })
        .eq('id', (existe as any).id).eq('tenant_id', tenantId).select().single();
      if (error) throw new Error(error.message);
      return ok(c, { ...(data as any), wallet: await sincronizarWallet(tenantId, data) });
    }

    const { data: t } = await db.from('tenants').select('name').eq('id', tenantId).maybeSingle();
    const { data, error } = await db.from('loyalty_programs').insert({
      tenant_id: tenantId,
      public_slug: slugDe((t as any)?.name ?? 'tarjeta'),
      /* El token del tag NFC, aparte del slug del alta: si clonan la
         calcomanía se rota este y el QR del alta sigue sirviendo. */
      stamp_token: nuevoToken(),
      ...parsed.data,
    }).select().single();
    if (error) {
      if (sinTabla(error.message)) return fail(c, SIN_TABLA, 409);
      throw new Error(error.message);
    }
    return ok(c, { ...(data as any), wallet: await sincronizarWallet(tenantId, data) }, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── GET /tarjetas?q= ──────────────────────────────────────────────────────
puntos.get('/tarjetas', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const q = String(c.req.query('q') ?? '').trim();
    let consulta = db.from('loyalty_cards').select('*').eq('tenant_id', tenantId);
    if (q) {
      const code = normalizarCodigo(q);
      consulta = consulta.or(
        `code.eq.${code},holder_name.ilike.%${q}%,holder_phone.ilike.%${q}%`);
    }
    const { data, error } = await consulta
      .order('last_activity', { ascending: false, nullsFirst: false }).limit(200);
    if (error) {
      if (sinTabla(error.message)) return ok(c, { items: [], aviso: SIN_TABLA });
      throw new Error(error.message);
    }
    const prog = await programaDe(tenantId);
    return ok(c, {
      items: (data ?? []).map((t: any) => ({
        ...t, estado: prog ? estadoDeTarjeta(prog as Programa, t) : null,
      })),
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/** Una tarjeta nueva, con código libre. */
async function crearTarjeta(tenantId: string, programId: string, datos: {
  customer_id?: string | null; holder_name?: string | null; holder_phone?: string | null;
  /** Correo y cumpleaños: los datos con los que después se le puede escribir. */
  holder_email?: string | null; holder_birthdate?: string | null;
}) {
  /* `holder_email` y `holder_birthdate` son de la migración 169: si no corrió,
     la tarjeta se crea IGUAL sin esos campos. Que falte una columna no puede
     dejar a un cliente sin tarjeta con el QR escaneado y el teléfono en la
     mano. */
  let sinColumnasNuevas = false;
  for (let intento = 0; intento < 8; intento++) {
    const fila: Record<string, any> = {
      tenant_id: tenantId, program_id: programId,
      customer_id: datos.customer_id ?? null,
      holder_name: datos.holder_name ?? null,
      holder_phone: datos.holder_phone ?? null,
      code: nuevoCodigo(),
    };
    if (!sinColumnasNuevas) {
      fila.holder_email = datos.holder_email ?? null;
      fila.holder_birthdate = datos.holder_birthdate ?? null;
    }
    const { data, error } = await db.from('loyalty_cards').insert(fila).select().single();
    if (!error) return data as any;
    if (/holder_email|holder_birthdate/.test(error.message ?? '')) {
      console.warn('[puntos] sin las columnas de la migración 169: la tarjeta se crea sin correo ni cumpleaños');
      sinColumnasNuevas = true;
      continue;
    }
    /* Mismo correo en el mismo programa: es su tarjeta, no una nueva. */
    if (/loyalty_cards_correo_idx/.test(error.message ?? '') && datos.holder_email) {
      const { data: suya } = await db.from('loyalty_cards')
        .select('*').eq('program_id', programId)
        .ilike('holder_email', datos.holder_email).maybeSingle();
      if (suya) return suya as any;
    }
    /* Código repetido: se reintenta con otro. Cliente repetido: es su tarjeta. */
    if (/loyalty_cards_cliente_idx/.test(error.message ?? '')) {
      const { data: suya } = await db.from('loyalty_cards')
        .select('*').eq('program_id', programId).eq('customer_id', datos.customer_id!).maybeSingle();
      if (suya) return suya as any;
    }
    if (!/duplicate|unique/i.test(error.message ?? '')) throw new Error(error.message);
  }
  throw new Error('No se pudo generar un código libre para la tarjeta.');
}

// ── POST /tarjetas — dar una tarjeta ──────────────────────────────────────
puntos.post('/tarjetas', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const prog = await programaDe(tenantId);
    if (!prog) return fail(c, 'Todavía no hay un programa de puntos activo. Crealo primero.', 409);
    const b = await c.req.json().catch(() => ({} as any));
    const t = await crearTarjeta(tenantId, prog.id, {
      customer_id: b?.customer_id ?? null,
      holder_name: b?.holder_name ? String(b.holder_name).slice(0, 80) : null,
      holder_phone: b?.holder_phone ? String(b.holder_phone).slice(0, 30) : null,
    });
    return ok(c, { ...t, estado: estadoDeTarjeta(prog as Programa, t) }, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── GET /tarjetas/codigo/:codigo — la busca la caja ───────────────────────
puntos.get('/tarjetas/codigo/:codigo', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const codigo = normalizarCodigo(c.req.param('codigo'));
    if (!codigoPosible(codigo)) {
      return fail(c, `«${codigo}» no es un código de tarjeta. Revisalo: los códigos no llevan O, I, S, B ni los números 0, 1 y 5.`, 404);
    }
    const { data, error } = await db.from('loyalty_cards')
      .select('*').eq('tenant_id', tenantId).eq('code', codigo).maybeSingle();
    if (error && !sinTabla(error.message)) throw new Error(error.message);
    if (!data) return fail(c, `No hay ninguna tarjeta con el código ${codigo}.`, 404);
    const prog = await programaDe(tenantId);
    /* Se escaneó: es el contador que dice si el programa se está usando. */
    if (c.req.query('scan') === '1') void sumarContador('loyalty_cards', (data as any).id, 'scans');
    return ok(c, { ...(data as any), estado: prog ? estadoDeTarjeta(prog as Programa, data as any) : null });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── GET /tarjetas/:id/movimientos ─────────────────────────────────────────
puntos.get('/tarjetas/:id/movimientos', async (c) => {
  try {
    const { data, error } = await db.from('loyalty_movements')
      .select('*').eq('card_id', c.req.param('id')).eq('tenant_id', c.get('tenantId'))
      .order('created_at', { ascending: false }).limit(100);
    if (error) {
      if (sinTabla(error.message)) return ok(c, []);
      throw new Error(error.message);
    }
    return ok(c, data ?? []);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/** Escribe un movimiento y deja el saldo al día. */
async function mover(tenantId: string, card: any, prog: any, m: {
  kind: 'gana' | 'canje' | 'ajuste'; amount: number;
  invoice_id?: string | null; invoice_total?: number | null;
  note?: string | null; created_by?: string | null;
  reward_type?: string | null; reward_detail?: unknown;
}) {
  const campo = prog.mode === 'sellos' ? 'stamps' : 'points';
  const saldoAntes = Number(card[campo]) || 0;
  const { error } = await db.from('loyalty_movements').insert({
    tenant_id: tenantId, card_id: card.id,
    kind: m.kind, amount: m.amount,
    balance_after: Math.max(0, saldoAntes + m.amount),
    invoice_id: m.invoice_id ?? null,
    invoice_total: m.invoice_total ?? null,
    note: m.note ?? null, created_by: m.created_by ?? null,
    ...(m.reward_type ? { reward_type: m.reward_type, reward_detail: m.reward_detail ?? null } : {}),
  });
  if (error) {
    /* Sin la migración 159 esas dos columnas no existen todavía: el canje vale
       más que el detalle, así que se reintenta sin ellas. */
    if (/reward_type|reward_detail/.test(error.message ?? '')) {
      const { error: e2 } = await db.from('loyalty_movements').insert({
        tenant_id: tenantId, card_id: card.id, kind: m.kind, amount: m.amount,
        balance_after: Math.max(0, saldoAntes + m.amount),
        invoice_id: m.invoice_id ?? null, invoice_total: m.invoice_total ?? null,
        note: m.note ?? null, created_by: m.created_by ?? null,
      });
      if (!e2) return { repetido: false, saldo: await recalcular(card.id, prog.mode) };
    }
    /* El índice único de «una venta suma una sola vez». No es un error: es la
       protección haciendo su trabajo, y quien llamó tiene que poder saberlo. */
    if (/loyalty_movements_una_por_venta|duplicate|unique/i.test(error.message ?? '')) {
      return { repetido: true, saldo: saldoAntes };
    }
    throw new Error(error.message);
  }
  return { repetido: false, saldo: await recalcular(card.id, prog.mode) };
}

// ── POST /tarjetas/:id/sumar — a mano, sin pasar por una venta ────────────
puntos.post('/tarjetas/:id/sumar', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const prog = await programaDe(tenantId);
    if (!prog) return fail(c, 'No hay un programa activo.', 409);
    const { data: card } = await db.from('loyalty_cards')
      .select('*').eq('id', c.req.param('id')).eq('tenant_id', tenantId).maybeSingle();
    if (!card) return fail(c, 'Tarjeta no encontrada', 404);

    const b = await c.req.json().catch(() => ({} as any));
    /**
     * Sin monto, un sello (o un punto). Con monto, lo que manda el programa:
     * así la misma pantalla sirve para el negocio que solo compró los puntos y
     * teclea «le vendí ₡6.500», y para el que solo quiere sellar.
     */
    const monto = Number(b?.amount_sold);
    const cuanto = Number.isFinite(monto) && monto > 0
      ? ganaPorCompra(prog as Programa, monto)
      : Math.max(1, Math.min(100, Math.round(Number(b?.amount) || 1)));
    if (cuanto <= 0) {
      const min = Number(prog.min_purchase) || 0;
      return fail(c, prog.mode === 'sellos'
        ? `Esa compra no llega al mínimo de ₡${min.toLocaleString('es-CR')} para ganarse un sello.`
        : `Esa compra no alcanza para un punto (se necesita ₡${Number(prog.colones_per_point).toLocaleString('es-CR')} por punto).`, 422);
    }

    const r = await mover(tenantId, card, prog, {
      kind: 'gana', amount: cuanto,
      invoice_total: Number.isFinite(monto) && monto > 0 ? monto : null,
      note: b?.note ? String(b.note).slice(0, 200) : null,
      created_by: c.get('userId'),
    });
    const fresca = { ...(card as any), [prog.mode === 'sellos' ? 'stamps' : 'points']: r.saldo };
    return ok(c, {
      sumado: cuanto, saldo: r.saldo,
      estado: estadoDeTarjeta(prog as Programa, fresca),
      mensaje: `+${cuanto} ${unidadDe(prog as Programa, cuanto)}`,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/** El premio del programa, resuelto: texto, producto del catálogo o descuento. */
export interface Recompensa {
  tipo: 'texto' | 'producto' | 'descuento';
  texto: string;
  product_id?: string | null;
  product_name?: string | null;
  /** Precio de lista del producto: es lo que el premio le CUESTA al negocio. */
  product_price?: number | null;
  descuento_pct?: number | null;
  descuento_monto?: number | null;
}

/**
 * QUÉ SE ENTREGA AL CANJEAR.
 *
 * Con un producto se trae su nombre y su precio del catálogo: el nombre para
 * que el tiquete del canje diga qué se entregó, y el precio porque es lo que
 * el premio le cuesta al negocio —sin eso, el programa de lealtad es un gasto
 * que no aparece en ningún lado—.
 *
 * Si el producto se borró del catálogo, el premio NO desaparece: se cae al
 * texto configurado. Un cliente que juntó diez sellos no se puede quedar sin
 * premio porque alguien depuró el inventario.
 */
async function premioDelPrograma(tenantId: string, prog: any): Promise<Recompensa> {
  const texto = String(prog.reward_text ?? 'Premio');
  const tipo = String(prog.reward_type ?? 'texto');

  if (tipo === 'producto' && prog.reward_product_id) {
    try {
      const { data } = await db.from('products')
        .select('id, name, unit_price').eq('id', prog.reward_product_id)
        .eq('tenant_id', tenantId).maybeSingle();
      if (data) {
        return {
          tipo: 'producto', texto: String((data as any).name ?? texto),
          product_id: String((data as any).id),
          product_name: String((data as any).name ?? ''),
          product_price: Number((data as any).unit_price) || 0,
        };
      }
    } catch { /* se cae al texto */ }
    return { tipo: 'texto', texto };
  }

  if (tipo === 'descuento') {
    const pct = Number(prog.reward_discount_pct);
    const monto = Number(prog.reward_discount_amount);
    if (Number.isFinite(pct) && pct > 0) {
      return { tipo: 'descuento', texto: `${pct}% de descuento`, descuento_pct: pct };
    }
    if (Number.isFinite(monto) && monto > 0) {
      return {
        tipo: 'descuento',
        texto: `₡${Math.round(monto).toLocaleString('es-CR')} de descuento`,
        descuento_monto: monto,
      };
    }
    /* Configurado como descuento pero sin número: se entrega el texto, que es
       mejor que entregar un descuento de cero y que el cliente lo vea. */
    return { tipo: 'texto', texto };
  }

  return { tipo: 'texto', texto };
}

// ── POST /tarjetas/:id/canjear ────────────────────────────────────────────
puntos.post('/tarjetas/:id/canjear', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const prog = await programaDe(tenantId);
    if (!prog) return fail(c, 'No hay un programa activo.', 409);
    const { data: card } = await db.from('loyalty_cards')
      .select('*').eq('id', c.req.param('id')).eq('tenant_id', tenantId).maybeSingle();
    if (!card) return fail(c, 'Tarjeta no encontrada', 404);

    if (!puedeCanjear(prog as Programa, card as any)) {
      const e = estadoDeTarjeta(prog as Programa, card as any);
      return fail(c, `Todavía no llega al premio: ${e.texto.toLowerCase()}.`, 422);
    }
    const costo = costoDelCanje(prog as Programa);
    const premio = await premioDelPrograma(tenantId, prog);
    const r = await mover(tenantId, card, prog, {
      kind: 'canje', amount: -costo,
      note: premio.texto,
      /* Lo que se entregó HOY, copiado: el programa puede cambiar de premio
         mañana y el historial tiene que seguir diciendo lo de ayer. */
      reward_type: premio.tipo, reward_detail: premio,
      created_by: c.get('userId'),
    });
    const fresca = { ...(card as any), [prog.mode === 'sellos' ? 'stamps' : 'points']: r.saldo };
    return ok(c, {
      canjeado: costo, saldo: r.saldo,
      premio: premio.texto,
      /* El premio completo: con esto la caja puede meter el producto al
         carrito en ₡0 o aplicar el descuento, en vez de que el cajero tenga
         que acordarse. */
      recompensa: premio,
      tarjeta: { codigo: (card as any).code, nombre: (card as any).holder_name ?? null },
      estado: estadoDeTarjeta(prog as Programa, fresca),
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ══════════════════════════════════════════════════════════════════════════
// GOOGLE WALLET — la tarjeta dentro de la billetera del teléfono.
// ══════════════════════════════════════════════════════════════════════════

/**
 * GET /wallet/estado — ¿está configurado, y si no, qué falta?
 *
 * Con el nombre exacto de cada variable: quien lee esto está parado frente a
 * un `.env` y necesita saber qué línea escribir, no «falta configuración».
 */
puntos.get('/wallet/estado', async (c) => {
  try {
    const { estadoWallet } = await import('../services/walletGoogle.js');
    const e = estadoWallet();
    const prog = await programaDe(c.get('tenantId'));
    return ok(c, {
      ...e,
      clase: (prog as any)?.wallet_google_class_id ?? null,
      sincronizado: (prog as any)?.wallet_google_synced_at ?? null,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /wallet/clase — crea (o actualiza) la plantilla del programa en Google.
 *
 * Se hace a mano y no al guardar el programa a propósito: mientras la cuenta
 * de emisor esté en revisión, cada llamada puede fallar por motivos que no
 * tienen nada que ver con lo que el negocio acaba de cambiar, y un botón que
 * falla cuando uno cambia un color enseña a desconfiar de la pantalla.
 */
puntos.post('/wallet/clase', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { estadoWallet, asegurarClase } = await import('../services/walletGoogle.js');
    const e = estadoWallet();
    if (!e.configurado) {
      return fail(c, `Google Wallet no está configurado en el servidor. Falta: ${e.falta.join(', ')}.`, 409);
    }
    const prog = await programaDe(tenantId);
    if (!prog) return fail(c, 'No hay un programa activo.', 409);
    const { data: t } = await db.from('tenants').select('name').eq('id', tenantId).maybeSingle();

    const claseId = await asegurarClase(prog as any, String((t as any)?.name ?? ''));
    await db.from('loyalty_programs').update({
      wallet_google_class_id: claseId,
      wallet_google_synced_at: new Date().toISOString(),
    }).eq('id', (prog as any).id).then(() => {}, () => {});

    return ok(c, { clase: claseId });
  } catch (err: any) { return fail(c, err.message, 502); }
});

// ══════════════════════════════════════════════════════════════════════════
// SELLOS PEDIDOS DESDE EL TAG — los aprueba la caja.
// ══════════════════════════════════════════════════════════════════════════

/** Un pendiente con la tarjeta a la que pertenece, listo para la pantalla. */
const conTarjeta = (p: any, card: any, prog: any) => ({
  id: p.id, source: p.source, created_at: p.created_at,
  card_id: p.card_id,
  code: card?.code ?? '—',
  nombre: card?.holder_name ?? null,
  estado: card && prog ? estadoDeTarjeta(prog as Programa, card) : null,
});

// GET /pendientes — lo que está esperando aprobación.
puntos.get('/pendientes', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data, error } = await db.from('loyalty_pending_stamps')
      .select('*').eq('tenant_id', tenantId).eq('status', 'pendiente')
      .order('created_at', { ascending: false }).limit(50);
    if (error) {
      /* Sin la migración 160 no hay sellado por tag: no es un error, es que la
         función todavía no existe. La caja no tiene que enterarse. */
      if (/loyalty_pending_stamps|stamp_token/.test(error.message ?? '')) return ok(c, []);
      throw new Error(error.message);
    }
    const filas = (data ?? []) as any[];
    if (filas.length === 0) return ok(c, []);

    const prog = await programaDe(tenantId);
    const { data: cards } = await db.from('loyalty_cards')
      .select('*').in('id', filas.map(f => f.card_id));
    const porId = new Map((cards ?? []).map((x: any) => [x.id, x]));
    return ok(c, filas.map(f => conTarjeta(f, porId.get(f.card_id), prog)));
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /pendientes/:id — { aprobar: boolean }
 *
 * Aprobar suma el sello de verdad; rechazar lo descarta. Las dos cosas cierran
 * el pendiente, porque un pendiente que queda abierto vuelve a aparecer en la
 * pantalla del próximo cajero y nadie sabe si ya se atendió.
 */
puntos.post('/pendientes/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { aprobar } = await c.req.json().catch(() => ({ aprobar: true } as any));
    const { data: p } = await db.from('loyalty_pending_stamps')
      .select('*').eq('id', c.req.param('id')).eq('tenant_id', tenantId).maybeSingle();
    if (!p) return fail(c, 'Ese sello ya no está pendiente.', 404);
    if ((p as any).status !== 'pendiente') {
      return fail(c, `Ese sello ya estaba ${(p as any).status}.`, 409);
    }

    if (aprobar === false) {
      await db.from('loyalty_pending_stamps').update({
        status: 'rechazado', approved_by: c.get('userId'), approved_at: new Date().toISOString(),
      }).eq('id', (p as any).id);
      return ok(c, { rechazado: true });
    }

    const prog = await programaDe(tenantId);
    if (!prog) return fail(c, 'No hay un programa activo.', 409);
    const { data: card } = await db.from('loyalty_cards')
      .select('*').eq('id', (p as any).card_id).maybeSingle();
    if (!card) return fail(c, 'La tarjeta ya no existe.', 404);

    const r = await mover(tenantId, card, prog, {
      kind: 'gana', amount: 1,
      note: (p as any).source === 'nfc' ? 'Sello pedido desde el tag' : 'Sello pedido desde el QR',
      created_by: c.get('userId'),
    });
    await db.from('loyalty_pending_stamps').update({
      status: 'aprobado', approved_by: c.get('userId'), approved_at: new Date().toISOString(),
    }).eq('id', (p as any).id);

    const fresca = { ...(card as any), [prog.mode === 'sellos' ? 'stamps' : 'points']: r.saldo };
    return ok(c, {
      aprobado: true, saldo: r.saldo,
      code: (card as any).code,
      estado: estadoDeTarjeta(prog as Programa, fresca),
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── GET /resumen — cómo va el programa ────────────────────────────────────
puntos.get('/resumen', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const prog = await programaDe(tenantId);
    if (!prog) return ok(c, { programa: null });

    const { data: cards } = await db.from('loyalty_cards')
      .select('id, views, scans, rewards_given, total_earned, last_activity, is_active')
      .eq('tenant_id', tenantId).limit(10000);
    const filas = (cards ?? []) as any[];
    const hace30 = Date.now() - 30 * 86_400_000;
    const activas = filas.filter(t => t.last_activity && new Date(t.last_activity).getTime() > hace30);

    return ok(c, {
      programa: prog,
      tarjetas: filas.length,
      /* «Activa» = se usó en los últimos 30 días. Una tarjeta que se dio y
         nunca se volvió a usar no es un cliente fiel, es una impresión. */
      activas: activas.length,
      sin_usar: filas.filter(t => !t.last_activity).length,
      premios: filas.reduce((s, t) => s + (Number(t.rewards_given) || 0), 0),
      ganado: filas.reduce((s, t) => s + (Number(t.total_earned) || 0), 0),
      vistas: filas.reduce((s, t) => s + (Number(t.views) || 0), 0),
      escaneos: filas.reduce((s, t) => s + (Number(t.scans) || 0), 0),
      alta_vistas: Number(prog.signup_views) || 0,
      altas: Number(prog.signups) || 0,
      meta: metaDe(prog as Programa),
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /reporte — EL USO DEL PROGRAMA EN EL TIEMPO.
 *
 * El resumen contesta «cómo va hoy». Esto contesta la pregunta que de verdad
 * decide si el programa sigue: **¿está funcionando o se está apagando?** Un
 * programa de lealtad no muere de golpe, se apaga: se dan menos tarjetas, se
 * sella menos, y el día que alguien mira ya nadie lo usa hace tres meses.
 *
 * Por eso va por semana y no por mes: con meses, para ver una tendencia hay
 * que esperar un trimestre.
 */
puntos.get('/reporte', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const prog = await programaDe(tenantId);
    if (!prog) return ok(c, { programa: null });

    const dias = Math.min(365, Math.max(7, Number(c.req.query('dias')) || 90));
    const desde = new Date(Date.now() - dias * 86_400_000).toISOString();

    const { data: movs } = await db.from('loyalty_movements')
      .select('kind, amount, card_id, invoice_total, created_at')
      .eq('tenant_id', tenantId).gte('created_at', desde)
      .order('created_at', { ascending: true }).limit(20000);
    const filas = (movs ?? []) as any[];

    /** Lunes de la semana de esa fecha, en hora de Costa Rica. */
    const semanaDe = (iso: string) => {
      const d = new Date(new Date(iso).toLocaleString('en-US', { timeZone: 'America/Costa_Rica' }));
      const lunes = new Date(d);
      lunes.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      return lunes.toISOString().slice(0, 10);
    };

    const porSemana = new Map<string, { sellos: number; canjes: number; clientes: Set<string>; vendido: number }>();
    for (const m of filas) {
      const k = semanaDe(m.created_at);
      const w = porSemana.get(k) ?? { sellos: 0, canjes: 0, clientes: new Set<string>(), vendido: 0 };
      if (m.kind === 'gana') { w.sellos += Number(m.amount) || 0; w.vendido += Number(m.invoice_total) || 0; }
      if (m.kind === 'canje') w.canjes += 1;
      w.clientes.add(String(m.card_id));
      porSemana.set(k, w);
    }

    /* Las tarjetas que más se usan, con su nombre. */
    const porTarjeta = new Map<string, { gana: number; canjes: number }>();
    for (const m of filas) {
      const t = porTarjeta.get(String(m.card_id)) ?? { gana: 0, canjes: 0 };
      if (m.kind === 'gana') t.gana += Number(m.amount) || 0;
      if (m.kind === 'canje') t.canjes += 1;
      porTarjeta.set(String(m.card_id), t);
    }
    const topIds = [...porTarjeta.entries()].sort((a, b) => b[1].gana - a[1].gana).slice(0, 10).map(x => x[0]);
    const nombres = new Map<string, any>();
    if (topIds.length) {
      const { data } = await db.from('loyalty_cards')
        .select('id, code, holder_name, stamps, points, rewards_given').in('id', topIds);
      for (const t of (data ?? []) as any[]) nombres.set(t.id, t);
    }

    /**
     * LO QUE EL PROGRAMA MOVIÓ EN PLATA.
     *
     * Es la única cifra con la que se puede decidir si vale la pena: cuánto se
     * vendió en ventas que llevaron sello. No dice que esas ventas pasaron POR
     * el programa —habría que comparar contra quien no tiene tarjeta—, y la
     * pantalla lo aclara en vez de presentarlo como un retorno.
     */
    const vendido = filas.reduce((s, m) => s + (Number(m.invoice_total) || 0), 0);

    return ok(c, {
      programa: { mode: prog.mode, meta: metaDe(prog as Programa), reward_text: prog.reward_text },
      dias,
      semanas: [...porSemana.entries()].sort().map(([semana, w]) => ({
        semana, sellos: w.sellos, canjes: w.canjes, clientes: w.clientes.size,
        vendido: Math.round(w.vendido),
      })),
      total_sellos: filas.filter(m => m.kind === 'gana').reduce((s, m) => s + (Number(m.amount) || 0), 0),
      total_canjes: filas.filter(m => m.kind === 'canje').length,
      clientes_distintos: new Set(filas.map(m => String(m.card_id))).size,
      vendido: Math.round(vendido),
      top: topIds.map(id => {
        const t = nombres.get(id) ?? {};
        return {
          code: t.code ?? '—', nombre: t.holder_name ?? null,
          gana: porTarjeta.get(id)?.gana ?? 0,
          canjes: porTarjeta.get(id)?.canjes ?? 0,
          saldo: prog.mode === 'sellos' ? (t.stamps ?? 0) : (t.points ?? 0),
        };
      }),
    });
  } catch (err: any) {
    if (sinTabla(err?.message)) return ok(c, { programa: null });
    return fail(c, err.message, 500);
  }
});

// ══════════════════════════════════════════════════════════════════════════
// PÚBLICO — sin token. Lo que ve el CLIENTE.
// ══════════════════════════════════════════════════════════════════════════

export const puntosPublico = new Hono();

/** Lo que se le muestra a un cliente: nada de ids internos ni del negocio. */
const paraElCliente = (prog: any, card: any, negocio: string) => ({
  negocio,
  programa: {
    nombre: prog.name, modo: prog.mode, premio: prog.reward_text,
    diseno: prog.design ?? {},
  },
  tarjeta: {
    codigo: card.code,
    nombre: card.holder_name,
    estado: estadoDeTarjeta(prog as Programa, card),
  },
});

// GET /tarjeta/:codigo — el cliente mira su tarjeta.
puntosPublico.get('/:codigo', async (c) => {
  try {
    const codigo = normalizarCodigo(c.req.param('codigo'));
    if (!codigoPosible(codigo)) return fail(c, 'Ese código de tarjeta no existe.', 404);
    const { data: card, error } = await db.from('loyalty_cards')
      .select('*').eq('code', codigo).eq('is_active', true).maybeSingle();
    if (error && !sinTabla(error.message)) throw new Error(error.message);
    if (!card) return fail(c, 'Ese código de tarjeta no existe.', 404);

    const { data: prog } = await db.from('loyalty_programs')
      .select('*').eq('id', (card as any).program_id).maybeSingle();
    if (!prog) return fail(c, 'Esta tarjeta ya no tiene programa.', 404);
    const { data: t } = await db.from('tenants')
      .select('name').eq('id', (card as any).tenant_id).maybeSingle();

    void sumarContador('loyalty_cards', (card as any).id, 'views');
    return ok(c, paraElCliente(prog, card, String((t as any)?.name ?? '')));
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /tarjeta/alta/:slug — la página del QR de la caja.
puntosPublico.get('/alta/:slug', async (c) => {
  try {
    const { data: prog, error } = await db.from('loyalty_programs')
      .select('*').eq('public_slug', c.req.param('slug')).eq('is_active', true).maybeSingle();
    if (error && !sinTabla(error.message)) throw new Error(error.message);
    if (!prog) return fail(c, 'Este programa no existe o ya no está activo.', 404);
    const { data: t } = await db.from('tenants')
      .select('name').eq('id', (prog as any).tenant_id).maybeSingle();
    void sumarContador('loyalty_programs', (prog as any).id, 'signup_views');
    return ok(c, {
      negocio: String((t as any)?.name ?? ''),
      nombre: (prog as any).name,
      modo: (prog as any).mode,
      meta: metaDe(prog as Programa),
      premio: (prog as any).reward_text,
      diseno: (prog as any).design ?? {},
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /tarjeta/alta/:slug — el cliente se da de alta solo.
puntosPublico.post('/alta/:slug', async (c) => {
  try {
    const { data: prog } = await db.from('loyalty_programs')
      .select('*').eq('public_slug', c.req.param('slug')).eq('is_active', true).maybeSingle();
    if (!prog) return fail(c, 'Este programa no existe o ya no está activo.', 404);
    const b = await c.req.json().catch(() => ({} as any));

    /**
     * Si ya tiene tarjeta con ese correo (o ese teléfono), se le devuelve la SUYA.
     *
     * Quien escanea el QR dos veces no quiere dos tarjetas: quiere ver la que
     * tiene. Darle una nueva le borra los sellos a la vista, que es la peor
     * forma de recibir a alguien que volvió.
     */
    const tel = String(b?.holder_phone ?? '').replace(/\D/g, '').slice(0, 20);
    const nombre = String(b?.holder_name ?? '').trim().slice(0, 80);
    const correo = String(b?.holder_email ?? '').trim().toLowerCase().slice(0, 160);
    const cumple = String(b?.holder_birthdate ?? '').trim().slice(0, 10);

    /**
     * Nombre, correo y cumpleaños: sin eso no hay a quién escribirle.
     *
     * La tarjeta se añade a la Wallet y el cliente no vuelve a ver un código,
     * así que el único modo de avisarle que le faltan dos sellos, o de
     * felicitarlo el día del cumpleaños, es este formulario. Por eso los tres
     * son obligatorios aquí aunque la columna los acepte nulos.
     */
    if (!nombre) return fail(c, 'Hace falta el nombre.', 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(correo)) return fail(c, 'Hace falta un correo válido.', 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cumple)) return fail(c, 'Hace falta la fecha de nacimiento.', 400);
    const d = new Date(`${cumple}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1900 || d.getTime() > Date.now()) {
      return fail(c, 'Esa fecha de nacimiento no es válida.', 400);
    }

    const suyaPor = async (campo: 'holder_phone' | 'holder_email', valor: string) => {
      const q = db.from('loyalty_cards').select('*').eq('program_id', (prog as any).id);
      const { data, error } = campo === 'holder_email'
        ? await q.ilike('holder_email', valor).maybeSingle()
        : await q.eq('holder_phone', valor).maybeSingle();
      /* Si la columna del correo no existe todavía (migración 169), no hay
         nada que buscar: no es un error, es que aún no se guarda. */
      if (error && /holder_email/.test(error.message ?? '')) return null;
      return data ?? null;
    };

    for (const [campo, valor] of [['holder_email', correo], ['holder_phone', tel]] as const) {
      if (!valor) continue;
      const suya = await suyaPor(campo, valor);
      if (suya) {
        const { data: t } = await db.from('tenants')
          .select('name').eq('id', (prog as any).tenant_id).maybeSingle();
        return ok(c, { ...paraElCliente(prog, suya, String((t as any)?.name ?? '')), ya_tenia: true });
      }
    }

    const card = await crearTarjeta((prog as any).tenant_id, (prog as any).id, {
      holder_name: nombre,
      holder_phone: tel || null,
      holder_email: correo,
      holder_birthdate: cumple,
    });
    void sumarContador('loyalty_programs', (prog as any).id, 'signups');
    const { data: t } = await db.from('tenants')
      .select('name').eq('id', (prog as any).tenant_id).maybeSingle();
    return ok(c, paraElCliente(prog, card, String((t as any)?.name ?? '')), 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /tarjeta/alta/:slug/buscar — «ya tengo tarjeta».
 *
 * Con la tarjeta en la billetera, el cliente nunca vuelve a ver su código: si
 * cambia de teléfono, o la borra sin querer, no tiene con qué recuperarla. El
 * correo es lo único que sí recuerda, y es justo lo que ya le pedimos al
 * darle de alta.
 *
 * NO crea nada. Si el correo no tiene tarjeta, lo dice y el cliente vuelve al
 * formulario de siempre: darle una tarjeta nueva acá sería borrarle los
 * sellos a quien vino a buscarlos.
 */
puntosPublico.post('/alta/:slug/buscar', async (c) => {
  try {
    const { data: prog } = await db.from('loyalty_programs')
      .select('*').eq('public_slug', c.req.param('slug')).eq('is_active', true).maybeSingle();
    if (!prog) return fail(c, 'Este programa no existe o ya no está activo.', 404);

    const b = await c.req.json().catch(() => ({} as any));
    const correo = String(b?.holder_email ?? '').trim().toLowerCase().slice(0, 160);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(correo)) return fail(c, 'Escribí tu correo.', 400);

    const { data: card, error } = await db.from('loyalty_cards')
      .select('*').eq('program_id', (prog as any).id).eq('is_active', true)
      .ilike('holder_email', correo).maybeSingle();
    /* Sin la columna del correo (migración 169) no hay por dónde buscar, y
       decirlo es más honesto que un «no existe» que manda al cliente a sacar
       una tarjeta repetida. */
    if (error && /holder_email/.test(error.message ?? '')) {
      return fail(c, 'Todavía no se puede buscar por correo. Pedile tu código en la caja.', 409);
    }
    if (!card) return fail(c, 'No hay ninguna tarjeta con ese correo.', 404);

    const { data: t } = await db.from('tenants')
      .select('name').eq('id', (prog as any).tenant_id).maybeSingle();
    return ok(c, { ...paraElCliente(prog, card, String((t as any)?.name ?? '')), ya_tenia: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── EL TAG DEL MOSTRADOR ──────────────────────────────────────────────────

/**
 * GET /tarjeta/sellar/:token — lo que abre la calcomanía NFC.
 *
 * El tag lleva esta dirección adentro y nada más. El iPhone (del XS en
 * adelante) y Android la abren solos, sin instalar nada: por eso un NTAG215 de
 * treinta centavos alcanza, y por eso NO se usa Web NFC —que existe solo en
 * Chrome de Android y dejaría fuera a todos los iPhone—.
 */
puntosPublico.get('/sellar/:token', async (c) => {
  try {
    const { data: prog, error } = await db.from('loyalty_programs')
      .select('*').eq('stamp_token', c.req.param('token')).eq('is_active', true).maybeSingle();
    if (error && /stamp_token/.test(error.message ?? '')) {
      return fail(c, 'El sellado por tag todavía no está habilitado en este sistema.', 409);
    }
    if (!prog) return fail(c, 'Esta calcomanía no corresponde a ningún programa activo.', 404);
    const { data: t } = await db.from('tenants')
      .select('name').eq('id', (prog as any).tenant_id).maybeSingle();
    return ok(c, {
      negocio: String((t as any)?.name ?? ''),
      nombre: (prog as any).name,
      modo: (prog as any).mode,
      meta: metaDe(prog as Programa),
      premio: (prog as any).reward_text,
      diseno: (prog as any).design ?? {},
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /tarjeta/sellar/:token — { codigo }
 *
 * NO suma el sello: lo deja PENDIENTE para que el cajero lo apruebe.
 *
 * Un NTAG215 es estático —manda siempre la misma dirección—, así que nada
 * impide tocarlo diez veces en la fila ni copiarlo. El tag ahorra el tecleo
 * del código, que es lo lento; la persona sigue siendo la que decide, que es
 * lo que no se puede delegar en una calcomanía de treinta centavos.
 */
puntosPublico.post('/sellar/:token', async (c) => {
  try {
    const { data: prog } = await db.from('loyalty_programs')
      .select('*').eq('stamp_token', c.req.param('token')).eq('is_active', true).maybeSingle();
    if (!prog) return fail(c, 'Esta calcomanía no corresponde a ningún programa activo.', 404);

    const b = await c.req.json().catch(() => ({} as any));
    const codigo = normalizarCodigo(b?.codigo);
    if (!codigoPosible(codigo)) {
      return fail(c, 'Ese código de tarjeta no existe. Revisalo: los códigos no llevan O, I, S, B ni los números 0, 1 y 5.', 404);
    }
    const { data: card } = await db.from('loyalty_cards')
      .select('*').eq('program_id', (prog as any).id).eq('code', codigo)
      .eq('is_active', true).maybeSingle();
    if (!card) return fail(c, `No hay ninguna tarjeta con el código ${codigo} en este negocio.`, 404);

    /**
     * EL FRENO ENTRE TOQUES.
     *
     * Sin esto, alguien toca el tag, el cajero aprueba, y vuelve a tocar: dos
     * sellos por una compra. Los minutos los decide el negocio; por omisión
     * tres, que es más de lo que tarda una fila y menos de lo que tarda una
     * visita de verdad.
     */
    const minutos = Math.max(0, Number((prog as any).stamp_cooldown_min ?? 3));
    if (minutos > 0) {
      const desde = new Date(Date.now() - minutos * 60_000).toISOString();
      const { data: reciente } = await db.from('loyalty_movements')
        .select('created_at').eq('card_id', (card as any).id).eq('kind', 'gana')
        .gte('created_at', desde).limit(1);
      if ((reciente ?? []).length > 0) {
        return fail(c, `Esta tarjeta ya se selló hace menos de ${minutos} minuto(s). `
          + 'Si de verdad es otra compra, pedile al cajero que te lo ponga a mano.', 429);
      }
    }

    const { data: pedido, error } = await db.from('loyalty_pending_stamps').insert({
      tenant_id: (prog as any).tenant_id, program_id: (prog as any).id,
      card_id: (card as any).id,
      source: String(b?.source ?? 'nfc') === 'qr' ? 'qr' : 'nfc',
    }).select('id').single();

    if (error) {
      /* El índice único de «un pendiente por tarjeta»: ya pidió uno y está
         esperando. No es un error — es la respuesta correcta. */
      if (/loyalty_pending_uno_por_tarjeta|duplicate|unique/i.test(error.message ?? '')) {
        return ok(c, {
          ya_pedido: true,
          codigo: (card as any).code,
          estado: estadoDeTarjeta(prog as Programa, card as any),
          mensaje: 'Ya pediste tu sello: mostrale esta pantalla al cajero.',
        });
      }
      if (/loyalty_pending_stamps/.test(error.message ?? '')) {
        return fail(c, 'El sellado por tag todavía no está habilitado en este sistema.', 409);
      }
      throw new Error(error.message);
    }

    return ok(c, {
      pedido_id: (pedido as any).id,
      codigo: (card as any).code,
      nombre: (card as any).holder_name ?? null,
      estado: estadoDeTarjeta(prog as Programa, card as any),
      mensaje: 'Listo: mostrale esta pantalla al cajero para que te lo apruebe.',
    }, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /tarjeta/:codigo/google — el enlace «Guardar en Google Wallet».
 *
 * Lo pide la página de la tarjeta, que es pública: el cliente está mirando su
 * tarjeta en el teléfono y el botón tiene que estar ahí, no en una pantalla
 * del negocio a la que nunca va a entrar.
 *
 * Si no está configurado devuelve `disponible: false` en vez de un error: para
 * el cliente no es un fallo, es que esa función no existe todavía, y la página
 * simplemente no muestra el botón.
 */
puntosPublico.get('/:codigo/google', async (c) => {
  try {
    const { estadoWallet, asegurarObjeto, enlaceGuardar, objetoTarjeta } =
      await import('../services/walletGoogle.js');
    if (!estadoWallet().configurado) return ok(c, { disponible: false });

    const codigo = normalizarCodigo(c.req.param('codigo'));
    if (!codigoPosible(codigo)) return fail(c, 'Ese código de tarjeta no existe.', 404);
    const { data: card } = await db.from('loyalty_cards')
      .select('*').eq('code', codigo).eq('is_active', true).maybeSingle();
    if (!card) return fail(c, 'Ese código de tarjeta no existe.', 404);
    const { data: prog } = await db.from('loyalty_programs')
      .select('*').eq('id', (card as any).program_id).maybeSingle();
    if (!prog) return fail(c, 'Esta tarjeta ya no tiene programa.', 404);

    /* La dirección pública de la app: la primera de `FRONTEND_URL`, que es la
       variable que ya existe y que usa CORS. Inventar otra sería una más que
       alguien tiene que acordarse de poner. */
    const base = String(process.env.FRONTEND_URL ?? '').split(',')[0].trim().replace(/\/+$/, '');
    const enlaceTarjeta = `${base}/tarjeta/${(card as any).code}`;

    /**
     * El objeto se crea en Google ANTES de dar el enlace.
     *
     * El enlace también lo crearía solo al abrirse, pero entonces el saldo que
     * entra a la billetera es el que iba en el JWT, no el de ahora. Creándolo
     * acá, la tarjeta nace con el saldo de verdad y las actualizaciones
     * posteriores tienen a qué pegarse.
     *
     * Si Google falla, se devuelve el enlace igual: una billetera caída no
     * puede dejar a un cliente sin poder guardar su tarjeta, y el objeto se
     * crea solo cuando la abre.
     */
    let aviso: string | null = null;
    try {
      const id = await asegurarObjeto(card as any, prog as any, enlaceTarjeta);
      await db.from('loyalty_cards').update({ wallet_google_id: id })
        .eq('id', (card as any).id).then(() => {}, () => {});
    } catch (e: any) {
      aviso = e?.message ?? 'Google no respondió';
      console.warn('[wallet] no se pudo crear el objeto:', aviso);
    }

    return ok(c, {
      disponible: true,
      enlace: enlaceGuardar(objetoTarjeta(card as any, prog as any, enlaceTarjeta)),
      aviso,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/** GET /tarjeta/pedido/:id — el cliente mira si ya se lo aprobaron. */
puntosPublico.get('/pedido/:id', async (c) => {
  try {
    const { data: p } = await db.from('loyalty_pending_stamps')
      .select('status, card_id').eq('id', c.req.param('id')).maybeSingle();
    if (!p) return fail(c, 'Ese pedido ya no existe.', 404);
    const { data: card } = await db.from('loyalty_cards')
      .select('*').eq('id', (p as any).card_id).maybeSingle();
    const { data: prog } = await db.from('loyalty_programs')
      .select('*').eq('id', (card as any)?.program_id ?? '').maybeSingle();
    return ok(c, {
      estado_pedido: (p as any).status,
      estado: card && prog ? estadoDeTarjeta(prog as Programa, card as any) : null,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * ACUMULAR POR UNA VENTA. Lo llama el cobro.
 *
 * No tumba la venta pase lo que pase: el cliente ya pagó y la mercadería ya
 * salió. Si algo falla, queda en el registro del servidor y el sello se puede
 * sumar a mano desde la pantalla del programa.
 */
export async function acumularPorVenta(
  tenantId: string,
  venta: { id: string; total: number; customer_id?: string | null },
): Promise<{ sumado: number; saldo: number } | null> {
  try {
    const prog = await programaDe(tenantId);
    if (!prog || !venta.customer_id) return null;
    const { data: card } = await db.from('loyalty_cards')
      .select('*').eq('program_id', prog.id).eq('customer_id', venta.customer_id)
      .eq('is_active', true).maybeSingle();
    if (!card) return null;

    const cuanto = ganaPorCompra(prog as Programa, Number(venta.total) || 0);
    if (cuanto <= 0) return null;
    const r = await mover(tenantId, card, prog, {
      kind: 'gana', amount: cuanto,
      invoice_id: venta.id, invoice_total: Number(venta.total) || 0,
    });
    return r.repetido ? null : { sumado: cuanto, saldo: r.saldo };
  } catch (e: any) {
    console.warn('[puntos] no se pudo acumular por la venta:', e?.message);
    return null;
  }
}

export default puntos;
