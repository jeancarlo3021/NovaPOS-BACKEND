import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';

/**
 * RESERVACIONES DE MESA: un lugar y una hora.
 *
 * No confundir con `/reservations`, que son los APARTADOS de mercadería —un
 * abono sobre un producto que se guarda—. Comparten la palabra en español y
 * nada más: esto no mueve plata ni inventario.
 *
 * La reserva NO abre la cuenta. Cuando el cliente llega, el encargado la marca
 * «sentada» y abre la cuenta de esa mesa como cualquier otra: ligar las dos
 * cosas obligaría a decidir en la reserva cosas que solo se saben en la mesa
 * (si se juntaron dos mesas, si al final vinieron seis y no cuatro).
 */
const tableReservations = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

const ESTADOS = ['pendiente', 'sentada', 'no_llego', 'cancelada'] as const;

const ReservaSchema = z.object({
  customer_name:  z.string().min(2, 'Falta el nombre'),
  customer_phone: z.string().optional().nullable(),
  people:         z.number().int().positive().max(200).optional().default(2),
  /** ISO con zona. El cliente la manda; el servidor no adivina la hora local. */
  reserved_at:    z.string().min(10),
  table_id:       z.string().optional().nullable(),
  table_label:    z.string().optional().nullable(),
  notes:          z.string().optional().nullable(),
  status:         z.enum(ESTADOS).optional(),
});

/**
 * GET / — las reservas de un día (o de un rango).
 *
 * Por omisión HOY, que es lo que mira el encargado veinte veces por turno.
 * `desde`/`hasta` en ISO para la agenda de la semana.
 */
tableReservations.get('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    if (!tenantId) return fail(c, 'Sin tenant', 400);

    const desde = c.req.query('desde');
    const hasta = c.req.query('hasta');

    let q = db.from('table_reservations')
      .select('*')
      .eq('tenant_id', tenantId)
      .order('reserved_at', { ascending: true });

    if (desde) q = q.gte('reserved_at', desde);
    if (hasta) q = q.lte('reserved_at', hasta);
    /**
     * Sin rango: desde hace seis horas.
     *
     * Y no «desde ahora»: la reserva de las 7 sigue importando a las 7:40
     * —el cliente llega tarde— y la que no llegó tiene que seguir a la vista
     * para poder marcarla. Cortar en «ahora» hacía desaparecer justo las que
     * hay que atender.
     */
    if (!desde && !hasta) {
      const seisHoras = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
      q = q.gte('reserved_at', seisHoras);
    }

    const { data, error } = await q.limit(300);
    if (error) throw new Error(error.message);
    return ok(c, data ?? []);
  } catch (err: any) { return fail(c, err.message, 500); }
});

tableReservations.post('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId = c.get('userId');
    if (!tenantId) return fail(c, 'Sin tenant', 400);
    const parsed = ReservaSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
    const r = parsed.data;

    const cuando = new Date(r.reserved_at);
    if (Number.isNaN(cuando.getTime())) return fail(c, 'La fecha de la reserva no es válida', 422);

    const { data, error } = await db.from('table_reservations')
      .insert({
        tenant_id: tenantId,
        customer_name: r.customer_name.trim(),
        customer_phone: r.customer_phone?.trim() || null,
        people: r.people ?? 2,
        reserved_at: cuando.toISOString(),
        table_id: r.table_id || null,
        table_label: r.table_label || null,
        notes: r.notes?.trim() || null,
        status: r.status ?? 'pendiente',
        created_by: userId ?? null,
      })
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

tableReservations.put('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const id = c.req.param('id');
    const parsed = ReservaSchema.partial().safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, parsed.error.issues[0]?.message ?? 'Datos inválidos', 422);
    const r = parsed.data;

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (r.customer_name !== undefined) patch.customer_name = r.customer_name.trim();
    if (r.customer_phone !== undefined) patch.customer_phone = r.customer_phone?.trim() || null;
    if (r.people !== undefined) patch.people = r.people;
    if (r.reserved_at !== undefined) {
      const cuando = new Date(r.reserved_at);
      if (Number.isNaN(cuando.getTime())) return fail(c, 'La fecha de la reserva no es válida', 422);
      patch.reserved_at = cuando.toISOString();
    }
    if (r.table_id !== undefined) patch.table_id = r.table_id || null;
    if (r.table_label !== undefined) patch.table_label = r.table_label || null;
    if (r.notes !== undefined) patch.notes = r.notes?.trim() || null;
    if (r.status !== undefined) patch.status = r.status;

    const { data, error } = await db.from('table_reservations')
      .update(patch)
      .eq('id', id).eq('tenant_id', tenantId)
      .select('*')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return fail(c, 'La reserva no existe', 404);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * DELETE — borra de verdad.
 *
 * Para la reserva tecleada mal («Jaun», el teléfono de otro). Una reserva que
 * NO vino no se borra: se marca `no_llego`, que es el dato que dice a quién no
 * conviene reservarle un sábado.
 */
tableReservations.delete('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { error } = await db.from('table_reservations')
      .delete().eq('id', c.req.param('id')).eq('tenant_id', tenantId);
    if (error) throw new Error(error.message);
    return ok(c, { ok: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

export default tableReservations;
