import { Hono } from 'hono';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';

const proformas = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

// Consecutivo PRO-000001 por tenant.
async function nextNumber(tenantId: string): Promise<string> {
  const { count } = await db.from('proformas').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId);
  return `PRO-${String((count ?? 0) + 1).padStart(6, '0')}`;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Totales de la cotización, con descuentos.
 *
 * Dos niveles, como se negocia de verdad:
 *  · POR LÍNEA — `discount_percent` o `discount_amount` en el ítem ("te dejo la
 *    varilla al 10%").
 *  · GENERAL — sobre el documento entero ("te hago 5% en todo").
 *
 * El IVA se calcula SOBRE LA BASE YA DESCONTADA, que es como corresponde: si se
 * cobrara sobre el precio de lista, el cliente pagaría impuesto por plata que no
 * está pagando.
 */
function computeTotals(items: any[], generalPct = 0, generalAmt = 0): {
  subtotal: number; discount: number; tax: number; total: number;
} {
  let bruto = 0;
  const bases: Array<{ base: number; rate: number }> = [];

  for (const it of items ?? []) {
    const qty = Number(it.quantity) || 0;
    const price = Number(it.unit_price) || 0;
    const line = qty * price;
    bruto += line;

    // Descuento de la línea: porcentaje o monto, nunca más que la línea.
    const pct = Math.min(100, Math.max(0, Number(it.discount_percent ?? 0)));
    const amt = Math.max(0, Number(it.discount_amount ?? 0));
    const desc = Math.min(line, pct > 0 ? line * (pct / 100) : amt);
    bases.push({ base: line - desc, rate: Number(it.iva_rate ?? 0) });
  }

  const netoLineas = bases.reduce((s, b) => s + b.base, 0);

  // Descuento general: porcentaje sobre lo que quedó, o monto fijo.
  const gPct = Math.min(100, Math.max(0, Number(generalPct) || 0));
  const gAmt = Math.max(0, Number(generalAmt) || 0);
  const descGeneral = Math.min(netoLineas, gPct > 0 ? netoLineas * (gPct / 100) : gAmt);
  // Se reparte proporcionalmente para que cada tarifa de IVA reciba su parte.
  const factor = netoLineas > 0 ? (netoLineas - descGeneral) / netoLineas : 1;

  let base = 0, tax = 0;
  for (const b of bases) {
    const conDescuento = b.base * factor;
    base += conDescuento;
    tax += conDescuento * (b.rate / 100);
  }

  return {
    subtotal: r2(base),                       // base ya descontada (sin IVA)
    discount: r2(bruto - base),               // lo que se rebajó en total
    tax: r2(tax),
    total: r2(base + tax),
  };
}

// GET /proformas?status=open|converted|cancelled|all
proformas.get('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const status = c.req.query('status') || 'open';
    let q = db.from('proformas').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(1000);
    if (status && status !== 'all') q = q.eq('status', status);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return ok(c, data ?? []);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /payments?session=<id> — los adelantos que entraron por esa caja.
 *
 * Es lo que lee el CIERRE: un adelanto es plata que entró al cajón sin
 * factura, así que si el arqueo no lo conoce marca un sobrante que nadie
 * explica. Va antes que `/:id/payments` a propósito: Hono resuelve en orden y
 * `/:id` se tragaría la palabra «payments» como si fuera un id.
 *
 * Los ANULADOS nunca salen: esa plata se devolvió.
 */
proformas.get('/payments', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const session = c.req.query('session');
    /* Sin caja no se devuelve nada. Filtrar por una caja que no está en la
       tabla devolvería TODOS los adelantos del negocio como si fueran de este
       turno, y el cierre sumaría plata de otros días. */
    if (!session) return fail(c, 'Falta la caja', 422);
    const { data, error } = await db.from('proforma_payments')
      .select('id, proforma_id, amount, method, notes, created_at, proforma:proformas(number, customer_name)')
      .eq('tenant_id', tenantId).eq('cash_session_id', session)
      .is('voided_at', null).order('created_at', { ascending: true });
    if (error) throw new Error(error.message);
    return ok(c, (data ?? []).map((p: any) => ({
      id: p.id, proforma_id: p.proforma_id,
      numero: p.proforma?.number ?? null,
      cliente: p.proforma?.customer_name ?? null,
      amount: Number(p.amount ?? 0), method: p.method ?? 'cash',
      notes: p.notes ?? null, created_at: p.created_at,
    })));
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /proformas/:id
proformas.get('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data, error } = await db.from('proformas').select('*').eq('tenant_id', tenantId).eq('id', c.req.param('id')).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return fail(c, 'Proforma no encontrada', 404);
    /* Los adelantos van con la proforma: la pantalla que la abre tiene que
       poder mostrar «abonado tanto, falta tanto» sin una segunda llamada, y el
       comprobante que se le imprime al cliente lista cada abono. Los anulados
       NO salen: esa plata se devolvió. */
    const { data: pagos } = await db.from('proforma_payments')
      .select('id, amount, method, notes, created_at, cash_session_id')
      .eq('tenant_id', tenantId).eq('proforma_id', c.req.param('id'))
      .is('voided_at', null).order('created_at', { ascending: true });
    return ok(c, { ...(data as any), payments: pagos ?? [] });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /proformas
proformas.post('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId = c.get('userId');
    const b = await c.req.json().catch(() => ({}));
    const items = Array.isArray(b.items) ? b.items : [];
    if (items.length === 0) return fail(c, 'Agregá al menos un producto', 400);
    const { subtotal, tax, total, discount } = computeTotals(
      items, b.discount_percent, b.discount_amount);
    const row = {
      tenant_id: tenantId,
      number: await nextNumber(tenantId),
      customer_id: b.customer_id ?? null,
      customer_name: b.customer_name ?? null,
      customer_identification: b.customer_identification ?? null,
      items, subtotal, tax, total,
      discount_percent: Number(b.discount_percent ?? 0) || 0,
      discount_amount: discount,
      notes: b.notes ?? null,
      valid_until: b.valid_until || null,
      status: 'open',
      created_by: userId ?? null,
    };
    const { data, error } = await db.from('proformas').insert(row).select('*').single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PUT /proformas/:id — editar (items/cliente/notas/vigencia). No permite editar convertidas.
proformas.put('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const id = c.req.param('id');
    const b = await c.req.json().catch(() => ({}));
    const patch: any = { updated_at: new Date().toISOString() };
    if (b.customer_id !== undefined) patch.customer_id = b.customer_id ?? null;
    if (b.customer_name !== undefined) patch.customer_name = b.customer_name ?? null;
    if (b.customer_identification !== undefined) patch.customer_identification = b.customer_identification ?? null;
    if (b.notes !== undefined) patch.notes = b.notes ?? null;
    if (b.valid_until !== undefined) patch.valid_until = b.valid_until || null;
    if (Array.isArray(b.items) || b.discount_percent !== undefined || b.discount_amount !== undefined) {
      // Se recalcula con lo que venga y, para lo que no venga, con lo que la
      // proforma ya tenía: cambiar solo el descuento no puede borrar las líneas.
      const { data: prev } = await db.from('proformas')
        .select('items, discount_percent').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
      const items = Array.isArray(b.items) ? b.items : ((prev as any)?.items ?? []);
      const pct = b.discount_percent !== undefined
        ? Number(b.discount_percent) || 0
        : Number((prev as any)?.discount_percent ?? 0);
      const amt = b.discount_amount !== undefined ? Number(b.discount_amount) || 0 : 0;

      if (Array.isArray(b.items)) patch.items = b.items;
      const t = computeTotals(items, pct, amt);
      patch.subtotal = t.subtotal;
      patch.tax = t.tax;
      patch.total = t.total;
      patch.discount_percent = pct;
      patch.discount_amount = t.discount;
    }
    const { data, error } = await db.from('proformas').update(patch)
      .eq('tenant_id', tenantId).eq('id', id).neq('status', 'converted').select('*').single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /proformas/:id/convert — marcarla como convertida a venta (guarda el n° de factura).
proformas.post('/:id/convert', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const b = await c.req.json().catch(() => ({}));
    const { data, error } = await db.from('proformas')
      .update({ status: 'converted', converted_invoice: b.invoice ?? null, updated_at: new Date().toISOString() })
      .eq('tenant_id', tenantId).eq('id', c.req.param('id')).select('*').single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /proformas/:id/cancel — anular una proforma.
proformas.post('/:id/cancel', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data, error } = await db.from('proformas')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('tenant_id', tenantId).eq('id', c.req.param('id')).select('*').single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// DELETE /proformas/:id
proformas.delete('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { error } = await db.from('proformas').delete().eq('tenant_id', tenantId).eq('id', c.req.param('id'));
    if (error) throw new Error(error.message);
    return ok(c, { deleted: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});


/** Medios con los que puede entrar un adelanto. Los mismos del POS. */
const MEDIOS = ['cash', 'card', 'sinpe', 'transfer', 'check', 'digital', 'third_party', 'other'];
const r2b = (n: number) => Math.round(Number(n) * 100) / 100;

/**
 * POST /:id/payments — anotar un adelanto sobre la cotización.
 *
 * Es plata que ENTRA y no es una venta: la factura se hace después, cuando la
 * proforma se pasa a venta, y ahí el adelanto se descuenta de lo que queda por
 * cobrar. Por eso se guarda con su medio de pago y su caja: sin eso, el cierre
 * del turno encuentra efectivo de más que no sabe explicar.
 */
proformas.post('/:id/payments', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const id = c.req.param('id');
    const b = await c.req.json().catch(() => ({} as any));
    const amount = r2b(Number(b?.amount ?? 0));
    if (!(amount > 0)) return fail(c, 'El adelanto tiene que ser mayor que cero', 422);

    const metodo = String(b?.method ?? 'cash').trim();
    if (!MEDIOS.includes(metodo)) return fail(c, `Medio de pago inválido: ${metodo}`, 422);

    const { data: p } = await db.from('proformas')
      .select('id, status, total, paid').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!p) return fail(c, 'Proforma no encontrada', 404);
    /* Una cotización ya pasada a venta o anulada no recibe adelantos: en la
       convertida la plata va contra la factura (es un abono de crédito), y en
       la anulada no hay nada que adelantar. Dejarlo pasar crearía plata en la
       caja sin documento al que aplicarla. */
    if ((p as any).status !== 'open') {
      return fail(c, (p as any).status === 'converted'
        ? 'Esta cotización ya se pasó a venta: el abono va sobre la factura, en Cuentas por Cobrar'
        : 'Esta cotización está anulada', 409);
    }

    /**
     * NO SE PUEDE ADELANTAR MÁS QUE EL TOTAL.
     *
     * Un adelanto mayor que la cotización deja un saldo a favor que este
     * documento no sabe devolver, y en el cierre aparece como plata de más.
     * Si el cliente paga todo, el adelanto es exactamente el total y la
     * proforma queda saldada a la espera de pasarla a venta.
     */
    const yaAbonado = r2b(Number((p as any).paid ?? 0));
    const total = r2b(Number((p as any).total ?? 0));
    const falta = r2b(total - yaAbonado);
    if (amount > falta + 0.005) {
      return fail(c, `El adelanto (${amount}) pasa lo que falta por pagar (${falta})`, 422);
    }

    const { data, error } = await db.from('proforma_payments').insert({
      tenant_id: tenantId, proforma_id: id, amount, method: metodo,
      notes: String(b?.notes ?? '').trim() || null,
      cash_session_id: b?.cash_session_id || null,
      created_by: c.get('userId'),
    }).select('*').single();
    if (error) throw new Error(error.message);

    /* El `paid` lo recalcula el disparador de la migración 171, así que se
       vuelve a leer en vez de calcularlo acá: dos cuentas del mismo número se
       separan tarde o temprano. */
    const { data: fresca } = await db.from('proformas')
      .select('total, paid').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    const pagado = r2b(Number((fresca as any)?.paid ?? yaAbonado + amount));
    return ok(c, {
      payment: data,
      total: r2b(Number((fresca as any)?.total ?? total)),
      paid: pagado,
      saldo: Math.max(0, r2b(Number((fresca as any)?.total ?? total) - pagado)),
    }, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /payments/:pagoId/void — anular un adelanto, CON MOTIVO.
 *
 * No se borra: el saldo del cliente cambió y al mes siguiente hay que poder
 * decir por qué —un error de digitación, un cheque devuelto, una plata que se
 * devolvió—. Misma regla que los abonos de crédito (migración 151).
 *
 * Y si la caja por la que entró YA se cerró, se avisa: ese arqueo quedó con
 * plata de más y hay que corregirlo aparte.
 */
proformas.post('/payments/:pagoId/void', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const pagoId = c.req.param('pagoId');
    const b = await c.req.json().catch(() => ({} as any));
    const motivo = String(b?.reason ?? '').trim();
    if (motivo.length < 3) return fail(c, 'Poné el motivo de la anulación', 422);

    const { data: pago } = await db.from('proforma_payments')
      .select('*').eq('id', pagoId).eq('tenant_id', tenantId).maybeSingle();
    if (!pago) return fail(c, 'Adelanto no encontrado', 404);
    if ((pago as any).voided_at) return fail(c, 'Este adelanto ya estaba anulado', 409);

    const { error } = await db.from('proforma_payments').update({
      voided_at: new Date().toISOString(), voided_by: c.get('userId'), void_reason: motivo,
    }).eq('id', pagoId).eq('tenant_id', tenantId);
    if (error) throw new Error(error.message);

    let aviso: string | undefined;
    if ((pago as any).cash_session_id) {
      const { data: caja } = await db.from('cash_sessions')
        .select('status').eq('id', (pago as any).cash_session_id).maybeSingle();
      if ((caja as any)?.status === 'closed') {
        aviso = 'La caja por la que entró este adelanto ya está cerrada: ese arqueo quedó con plata de más.';
      }
    }
    const { data: fresca } = await db.from('proformas')
      .select('total, paid').eq('id', (pago as any).proforma_id).maybeSingle();
    return ok(c, {
      voided: true, aviso,
      paid: r2b(Number((fresca as any)?.paid ?? 0)),
      saldo: Math.max(0, r2b(Number((fresca as any)?.total ?? 0) - Number((fresca as any)?.paid ?? 0))),
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

export default proformas;
