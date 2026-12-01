import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';
import { primeraFecha, siguienteFecha, FRECUENCIAS, type Frecuencia } from '../services/facturasProgramadas.js';
import { correrUna, correrProgramadas, diaCR, ELECTRONICOS } from '../services/correrProgramadas.js';

/**
 * FACTURAS PROGRAMADAS. Ver migración 157.
 *
 * Lo que se cobra todos los meses igual: el alquiler, el mantenimiento, la
 * cuota de un servicio. Las reglas de cuándo están en
 * `services/facturasProgramadas.ts`; lo que hace la vuelta, en
 * `services/correrProgramadas.ts`. Acá solo está la puerta.
 */
export const facturasProgramadas = new Hono<{
  Variables: { userId: string; tenantId: string; role: string };
}>();

const LineaSchema = z.object({
  product_id: z.string().optional().nullable(),
  name: z.string().min(1),
  quantity: z.number().positive(),
  unit_price: z.number().nonnegative(),
  iva_rate: z.number().min(0).max(100).optional().default(13),
  cabys_code: z.string().optional().nullable(),
  unit: z.string().optional().nullable(),
  discount_percent: z.number().min(0).max(100).optional().nullable(),
});

const ProgramacionSchema = z.object({
  name: z.string().min(1).max(120),
  customer_id: z.string().optional().nullable(),
  customer_name: z.string().optional().nullable(),
  items: z.array(LineaSchema).min(1),
  /**
   * Qué comprobante sale.
   *
   * `ticket` es el tiquete CORRIENTE: una venta normal, que no va a Hacienda.
   * Es el que usa el 98% de las ventas del sistema, y el único que sirve para
   * un negocio sin facturación electrónica. Por eso es el valor por omisión:
   * lo que no se dice es lo que casi todos necesitan.
   */
  document_type: z.enum(['ticket', 'factura_electronica', 'tiquete_electronico'])
    .optional().default('ticket'),
  payment_method: z.string().optional().default('credit'),
  notes: z.string().max(500).optional().nullable(),
  frequency: z.enum(['semanal', 'quincenal', 'mensual', 'bimensual', 'trimestral', 'anual']).optional().default('mensual'),
  /** 0 = el último día del mes. */
  day_of_month: z.number().int().min(0).max(31).optional().nullable(),
  /** Cuándo sale la primera. Sin esto se calcula del día del mes. */
  next_run: z.string().optional().nullable(),
  end_on: z.string().optional().nullable(),
  max_runs: z.number().int().min(1).max(999).optional().nullable(),
  auto_emit: z.boolean().optional().default(false),
  discount_stock: z.boolean().optional().default(false),
});

const sinTabla = (m?: string) => /recurring_invoice/.test(m ?? '');
const AVISO_MIGRACION = 'Las facturas programadas necesitan la migración 157, '
  + 'que todavía no se corrió en la base.';

/** El catálogo, para que la pantalla no repita las frecuencias a mano. */
facturasProgramadas.get('/frecuencias', c => ok(c, FRECUENCIAS));

// GET / — las programaciones del negocio, con su última vuelta.
facturasProgramadas.get('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data, error } = await db.from('recurring_invoices')
      .select('*').eq('tenant_id', tenantId)
      .order('status', { ascending: true }).order('next_run', { ascending: true });
    if (error) {
      if (sinTabla(error.message)) return ok(c, { items: [], aviso: AVISO_MIGRACION });
      throw new Error(error.message);
    }
    return ok(c, { items: data ?? [], hoy: diaCR() });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /:id/historial — por qué no salió la de marzo.
facturasProgramadas.get('/:id/historial', async (c) => {
  try {
    const { data, error } = await db.from('recurring_invoice_runs')
      .select('*').eq('recurring_id', c.req.param('id'))
      .eq('tenant_id', c.get('tenantId'))
      .order('created_at', { ascending: false }).limit(60);
    if (error) {
      if (sinTabla(error.message)) return ok(c, []);
      throw new Error(error.message);
    }
    return ok(c, data ?? []);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST / — crear.
facturasProgramadas.post('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const parsed = ProgramacionSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, parsed.error.message, 422);
    const p = parsed.data;

    /**
     * La primera fecha se calcula si no la dieron.
     *
     * Y nunca sale en el pasado: una programación nueva no puede nacer debiendo
     * facturas de meses que ya pasaron.
     */
    const hoy = diaCR();
    const pedida = String(p.next_run ?? '').slice(0, 10);
    const next = pedida && pedida >= hoy
      ? pedida
      : primeraFecha(p.frequency as Frecuencia, hoy, p.day_of_month);

    /**
     * «Mandarla a Hacienda sola» no significa nada en una venta corriente, y
     * dejarlo encendido haría que la pantalla prometa algo que no pasa. Se
     * apaga acá, en el servidor, no solo en la pantalla.
     */
    const electronico = ELECTRONICOS.has(p.document_type);
    const row = {
      tenant_id: tenantId, created_by: c.get('userId'),
      name: p.name, customer_id: p.customer_id ?? null, customer_name: p.customer_name ?? null,
      items: p.items, document_type: p.document_type, payment_method: p.payment_method,
      notes: p.notes ?? null, frequency: p.frequency, day_of_month: p.day_of_month ?? null,
      next_run: next, end_on: p.end_on || null, max_runs: p.max_runs ?? null,
      auto_emit: electronico && p.auto_emit, discount_stock: p.discount_stock, status: 'active',
    };
    const { data, error } = await db.from('recurring_invoices').insert(row).select().single();
    if (error) {
      if (sinTabla(error.message)) return fail(c, AVISO_MIGRACION, 409);
      throw new Error(error.message);
    }
    return ok(c, data, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PUT /:id — editar. Cambiar la frecuencia o el día recalcula la próxima.
facturasProgramadas.put('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const id = c.req.param('id');
    const parsed = ProgramacionSchema.partial().safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, parsed.error.message, 422);
    const p = parsed.data;

    const { data: antes } = await db.from('recurring_invoices')
      .select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!antes) return fail(c, 'Programación no encontrada', 404);

    const cambios: Record<string, any> = { updated_at: new Date().toISOString() };
    for (const k of ['name', 'customer_id', 'customer_name', 'items', 'document_type',
      'payment_method', 'notes', 'max_runs', 'auto_emit', 'discount_stock'] as const) {
      if (p[k] !== undefined) cambios[k] = p[k];
    }
    if (p.end_on !== undefined) cambios.end_on = p.end_on || null;
    /* Si el comprobante pasa a corriente, «mandarla sola» deja de aplicar. */
    const tipoFinal = String(p.document_type ?? (antes as any).document_type);
    if (!ELECTRONICOS.has(tipoFinal)) cambios.auto_emit = false;

    /**
     * Si cambió el ritmo, la próxima se recalcula desde HOY.
     *
     * Dejar la fecha vieja con la frecuencia nueva es cómo se consigue que una
     * programación que pasó de mensual a anual siga saliendo cada mes.
     */
    const freq = (p.frequency ?? (antes as any).frequency) as Frecuencia;
    const dia = p.day_of_month !== undefined ? p.day_of_month : (antes as any).day_of_month;
    if (p.frequency !== undefined || p.day_of_month !== undefined) {
      cambios.frequency = freq;
      cambios.day_of_month = dia ?? null;
      cambios.next_run = primeraFecha(freq, diaCR(), dia);
    }
    /* Una fecha puesta a mano manda sobre lo calculado, pero no hacia atrás. */
    if (p.next_run) {
      const pedida = String(p.next_run).slice(0, 10);
      if (pedida < diaCR()) {
        return fail(c, 'La próxima factura no puede quedar en el pasado: '
          + 'si querés sacar la que faltó, usá «Correr ahora».', 422);
      }
      cambios.next_run = pedida;
    }

    const { data, error } = await db.from('recurring_invoices')
      .update(cambios).eq('id', id).eq('tenant_id', tenantId).select().single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /:id/estado — { status: 'active' | 'paused' }
facturasProgramadas.post('/:id/estado', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { status } = await c.req.json().catch(() => ({} as any));
    if (!['active', 'paused'].includes(String(status))) {
      return fail(c, 'El estado tiene que ser «active» o «paused»', 422);
    }
    const { data: antes } = await db.from('recurring_invoices')
      .select('frequency, day_of_month, next_run').eq('id', c.req.param('id'))
      .eq('tenant_id', tenantId).maybeSingle();
    if (!antes) return fail(c, 'Programación no encontrada', 404);

    const cambios: Record<string, any> = { status, updated_at: new Date().toISOString() };
    /**
     * Al REACTIVAR, la próxima se corre a la siguiente que venga.
     *
     * Una programación pausada tres meses tiene su fecha en el pasado. Si se
     * reactiva tal cual, lo primero que hace es sacar las tres que no salió —y
     * nadie que toca «activar» está pidiendo tres facturas—.
     */
    const hoy = diaCR();
    if (status === 'active' && String((antes as any).next_run).slice(0, 10) < hoy) {
      cambios.next_run = primeraFecha(
        (antes as any).frequency as Frecuencia, hoy, (antes as any).day_of_month);
      cambios.last_result = 'Reactivada: la próxima quedó para el '
        + `${cambios.next_run}. Las que no salieron mientras estuvo pausada no se emiten solas.`;
    }
    const { data, error } = await db.from('recurring_invoices')
      .update(cambios).eq('id', c.req.param('id')).eq('tenant_id', tenantId).select().single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// DELETE /:id
facturasProgramadas.delete('/:id', async (c) => {
  try {
    const { error } = await db.from('recurring_invoices')
      .delete().eq('id', c.req.param('id')).eq('tenant_id', c.get('tenantId'));
    if (error) throw new Error(error.message);
    return ok(c, { deleted: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /:id/correr — «Correr ahora».
 *
 * Salta la comprobación de fecha porque alguien está pidiendo esta factura a
 * propósito, pero NO salta la reserva: sigue siendo imposible sacar dos del
 * mismo día, ni desde acá ni compitiendo con el cron.
 */
facturasProgramadas.post('/:id/correr', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data: p } = await db.from('recurring_invoices')
      .select('*').eq('id', c.req.param('id')).eq('tenant_id', tenantId).maybeSingle();
    if (!p) return fail(c, 'Programación no encontrada', 404);
    const r = await correrUna(p, { forzar: true, usuario: c.get('userId') });
    return r.resultado === 'error' ? fail(c, r.detalle, 422) : ok(c, r);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /correr-pendientes — corre las que les toca de ESTE negocio.
 *
 * Es la salida de emergencia cuando el cron no corrió: un negocio no puede
 * quedarse esperando a que alguien toque el programador del servidor.
 */
facturasProgramadas.post('/correr-pendientes', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const hoy = diaCR();
    const { data, error } = await db.from('recurring_invoices')
      .select('*').eq('tenant_id', tenantId).eq('status', 'active')
      .lte('next_run', hoy).limit(50);
    if (error) {
      if (sinTabla(error.message)) return fail(c, AVISO_MIGRACION, 409);
      throw new Error(error.message);
    }
    const resultados = [];
    for (const p of (data ?? []) as any[]) {
      resultados.push(await correrUna(p, { hoy, usuario: c.get('userId') }));
    }
    return ok(c, { pendientes: (data ?? []).length, resultados });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/** El handler del cron, exportado para montarlo en `routes/cron.ts`. */
export async function correrProgramadasHandler(c: any) {
  try {
    const r = await correrProgramadas({});
    return ok(c, r);
  } catch (err: any) { return fail(c, err.message, 500); }
}

export default facturasProgramadas;
