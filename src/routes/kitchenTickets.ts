import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';

/**
 * PANTALLA DE COCINA: la misma comanda, en una pantalla.
 *
 * Estas filas las crea el MISMO camino que imprime el papel
 * (`printComandas` en el punto de venta), así que la pantalla y el papel
 * siempre dicen lo mismo. Un restaurante puede usar los dos, solo papel, o
 * solo pantalla.
 *
 * Lo que la cocina hace con esto es muy poco y muy repetido: ver qué entró,
 * tomar una, marcarla lista. Por eso casi todo es un PATCH de estado.
 */
const kitchenTickets = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

/** El día del NEGOCIO. Costa Rica es UTC−6 todo el año. */
function crToday(): string {
  return new Date(Date.now() - 6 * 3600 * 1000).toISOString().slice(0, 10);
}

const ESTADOS = ['pendiente', 'preparando', 'listo', 'entregado'] as const;

const ItemSchema = z.object({
  name: z.string().min(1),
  quantity: z.number().positive(),
  /** Detalles ya clasificados por el POS: término, acompañamientos, sin X. */
  detalles: z.array(z.object({
    clase: z.enum(['termino', 'acompanamiento', 'sin']),
    texto: z.string(),
  })).optional().default([]),
});

const CreateSchema = z.object({
  ref: z.string().max(40).optional().nullable(),
  station: z.string().max(60).optional().nullable(),
  table_info: z.string().max(60).optional().nullable(),
  order_number: z.union([z.string(), z.number()]).optional().nullable(),
  bipper: z.string().max(20).optional().nullable(),
  waiter: z.string().max(80).optional().nullable(),
  round: z.number().int().positive().optional().nullable(),
  /* `delivery` aparte de `llevar`: en la cocina es otro trabajo —lo que sale
     en moto se empaca para que aguante el viaje— y la pantalla lo muestra
     distinto. Sin esto la comanda de un delivery se rechazaba con un 422. */
  service_mode: z.enum(['aca', 'llevar', 'mesa', 'delivery']).optional().nullable(),
  items: z.array(ItemSchema).min(1, 'Una comanda sin platos no es una comanda'),
  source: z.string().max(20).optional().nullable(),
});

/**
 * GET / — la fila de hoy.
 *
 * Lo entregado NO sale por omisión: la pantalla de la cocina es para lo que
 * falta, y una lista que crece todo el día deja de servir a la hora de almuerzo.
 * `?todas=1` lo trae todo, para revisar qué pasó.
 */
kitchenTickets.get('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    if (!tenantId) return fail(c, 'Sin tenant', 400);
    const station = c.req.query('station');
    const todas = ['1', 'true', 'si'].includes(String(c.req.query('todas') ?? '').toLowerCase());

    let q = db.from('kitchen_tickets')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('day', crToday())
      /* Lo más viejo primero: el que lleva más esperando se cocina antes, y en
         una cola eso no es una preferencia, es el orden correcto. */
      .order('created_at', { ascending: true })
      .limit(300);
    if (!todas) q = q.neq('status', 'entregado');
    if (station) q = q.eq('station', station);

    const { data, error } = await q;
    /* Sin la migración 163 la pantalla no puede operar, pero el resto del
       sistema sí: se responde vacío y con aviso en vez de un error que rompa
       la pantalla y arrastre al punto de venta que la llama. */
    if (error) return ok(c, { rows: [], available: false, message: error.message });
    return ok(c, { rows: data ?? [], available: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST / — una comanda entra a la pantalla.
 *
 * La llama el mismo código que imprime. Si esto falla, el papel igual sale: el
 * POS lo trata como accesorio y nunca deja la caja trabada por la pantalla.
 */
kitchenTickets.post('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    if (!tenantId) return fail(c, 'Sin tenant', 400);
    const parsed = CreateSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
    const t = parsed.data;

    const { data, error } = await db.from('kitchen_tickets')
      .insert({
        tenant_id: tenantId,
        day: crToday(),
        ref: t.ref || null,
        station: t.station || null,
        table_info: t.table_info || null,
        order_number: t.order_number != null ? String(t.order_number) : null,
        bipper: t.bipper || null,
        waiter: t.waiter || null,
        round: t.round ?? null,
        service_mode: t.service_mode || null,
        items: t.items,
        source: t.source || null,
      })
      .select('id')
      .single();
    if (error) return ok(c, { ok: false, available: false, message: error.message });
    return ok(c, { ok: true, id: data?.id });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * PATCH /:id — cambiar el estado.
 *
 * Los instantes se ponen acá y no los manda la pantalla: dos tablets con la
 * hora desajustada dejarían tiempos de preparación imposibles, y de esos
 * tiempos es de lo único que se puede sacar «¿cuánto tarda un casado?».
 */
kitchenTickets.patch('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const id = c.req.param('id');
    const { status } = await c.req.json().catch(() => ({}));
    if (!ESTADOS.includes(status)) return fail(c, 'Estado inválido', 422);

    const patch: Record<string, unknown> = { status };
    const ahora = new Date().toISOString();
    if (status === 'preparando') patch.started_at = ahora;
    if (status === 'listo') patch.ready_at = ahora;

    const { data, error } = await db.from('kitchen_tickets')
      .update(patch)
      .eq('id', id).eq('tenant_id', tenantId)
      .select('*')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return fail(c, 'La comanda no existe', 404);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * DELETE /:id — sacarla de la pantalla.
 *
 * Para la comanda duplicada o la que entró por error. Lo normal es marcarla
 * «entregada», que la saca de la fila y deja el rastro; borrar es para lo que
 * no debió existir.
 */
kitchenTickets.delete('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { error } = await db.from('kitchen_tickets')
      .delete().eq('id', c.req.param('id')).eq('tenant_id', tenantId);
    if (error) throw new Error(error.message);
    return ok(c, { ok: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * DELETE / — limpiar la pantalla.
 *
 * `?que=entregadas` (lo normal) borra lo ya entregado de hoy. `?que=todas`
 * vacía la pantalla del día: es el botón de «empezar de nuevo» para cuando la
 * fila quedó llena de pruebas o de comandas de un turno que ya cerró.
 */
kitchenTickets.delete('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const que = String(c.req.query('que') ?? 'entregadas').toLowerCase();
    let q = db.from('kitchen_tickets')
      .delete().eq('tenant_id', tenantId).eq('day', crToday());
    /* «Todas» tiene que pedirse con nombre: el valor por omisión no puede
       borrar comandas que la cocina todavía no preparó. */
    if (que !== 'todas') q = q.eq('status', 'entregado');
    const { error } = await q;
    if (error) throw new Error(error.message);
    return ok(c, { ok: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

export default kitchenTickets;
