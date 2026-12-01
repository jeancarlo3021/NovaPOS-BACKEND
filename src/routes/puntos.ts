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
  reward_product_id: z.string().uuid().nullable().optional(),
  design: z.record(z.any()).optional(),
  expires_days: z.number().int().min(1).max(3650).nullable().optional(),
  is_active: z.boolean().optional(),
});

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
    return ok(c, { programa: (data ?? [])[0] ?? null });
  } catch (err: any) { return fail(c, err.message, 500); }
});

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
      return ok(c, data);
    }

    const { data: t } = await db.from('tenants').select('name').eq('id', tenantId).maybeSingle();
    const { data, error } = await db.from('loyalty_programs').insert({
      tenant_id: tenantId,
      public_slug: slugDe((t as any)?.name ?? 'tarjeta'),
      ...parsed.data,
    }).select().single();
    if (error) {
      if (sinTabla(error.message)) return fail(c, SIN_TABLA, 409);
      throw new Error(error.message);
    }
    return ok(c, data, 201);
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
}) {
  for (let intento = 0; intento < 8; intento++) {
    const { data, error } = await db.from('loyalty_cards').insert({
      tenant_id: tenantId, program_id: programId,
      customer_id: datos.customer_id ?? null,
      holder_name: datos.holder_name ?? null,
      holder_phone: datos.holder_phone ?? null,
      code: nuevoCodigo(),
    }).select().single();
    if (!error) return data as any;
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
  });
  if (error) {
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
    const r = await mover(tenantId, card, prog, {
      kind: 'canje', amount: -costo,
      note: String(prog.reward_text ?? 'Premio'),
      created_by: c.get('userId'),
    });
    const fresca = { ...(card as any), [prog.mode === 'sellos' ? 'stamps' : 'points']: r.saldo };
    return ok(c, {
      canjeado: costo, premio: prog.reward_text, saldo: r.saldo,
      reward_product_id: prog.reward_product_id ?? null,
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
     * Si ya tiene tarjeta con ese teléfono, se le devuelve la SUYA.
     *
     * Quien escanea el QR dos veces no quiere dos tarjetas: quiere ver la que
     * tiene. Darle una nueva le borra los sellos a la vista, que es la peor
     * forma de recibir a alguien que volvió.
     */
    const tel = String(b?.holder_phone ?? '').replace(/\D/g, '').slice(0, 20);
    if (tel) {
      const { data: suya } = await db.from('loyalty_cards')
        .select('*').eq('program_id', (prog as any).id).eq('holder_phone', tel).maybeSingle();
      if (suya) {
        const { data: t } = await db.from('tenants')
          .select('name').eq('id', (prog as any).tenant_id).maybeSingle();
        return ok(c, { ...paraElCliente(prog, suya, String((t as any)?.name ?? '')), ya_tenia: true });
      }
    }

    const card = await crearTarjeta((prog as any).tenant_id, (prog as any).id, {
      holder_name: b?.holder_name ? String(b.holder_name).slice(0, 80) : null,
      holder_phone: tel || null,
    });
    void sumarContador('loyalty_programs', (prog as any).id, 'signups');
    const { data: t } = await db.from('tenants')
      .select('name').eq('id', (prog as any).tenant_id).maybeSingle();
    return ok(c, paraElCliente(prog, card, String((t as any)?.name ?? '')), 201);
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
