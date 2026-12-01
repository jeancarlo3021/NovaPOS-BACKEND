import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';
import { getUserZone } from '../utils/userZone.js';

const customers = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

const CustomerSchema = z.object({
  identification_type: z.string().optional().nullable(),
  identification:      z.string().optional().nullable(),
  name:                z.string().min(1),
  commercial_name:     z.string().optional().nullable(),
  email:               z.string().email().optional().nullable().or(z.literal('')),
  phone:               z.string().optional().nullable(),
  province_code:       z.string().optional().nullable(),
  canton_code:         z.string().optional().nullable(),
  district_code:       z.string().optional().nullable(),
  address:             z.string().optional().nullable(),
  economic_activity_code: z.string().optional().nullable(),
  zone:                z.string().optional().nullable(),
  lat:                 z.number().optional().nullable(),
  lng:                 z.number().optional().nullable(),
  notes:               z.string().optional().nullable(),
  is_active:           z.boolean().optional(),
  credit_enabled:      z.boolean().optional(),
  credit_limit:        z.number().nonnegative().optional(),
  exclude_from_cash_close: z.boolean().optional(),
  /**
   * EXONERACIÓN DEL IVA (migración 155).
   *
   * Lo que el cliente trae autorizado, para que el comprobante lo pueda
   * declarar. Es el dato que decide cuánto impuesto se cobra, así que se guarda
   * en el cliente y la emisión lo lee de acá: no se acepta en el cuerpo de la
   * emisión, donde cualquiera podría exonerarse una venta.
   */
  exoneration_type:        z.string().optional().nullable(),
  exoneration_number:      z.string().optional().nullable(),
  exoneration_institution: z.string().optional().nullable(),
  exoneration_institution_other: z.string().optional().nullable(),
  exoneration_date:        z.string().optional().nullable().or(z.literal('')),
  exoneration_percent:     z.number().min(0).max(100).optional().nullable(),
  exoneration_article:     z.string().optional().nullable(),
  exoneration_expires_on:  z.string().optional().nullable().or(z.literal('')),
  /** Días de plazo de sus ventas a crédito (antes iban 30 para todos). */
  credit_days:             z.number().int().min(1).max(365).optional().nullable(),
});

/**
 * Las columnas de la migración 155, por si todavía no corrió.
 *
 * Guardar un cliente no puede fallar porque falte una columna de una función
 * que ese negocio no está usando: si la base se queja de una de estas, se
 * reintenta sin ellas y queda dicho en el registro.
 */
const COLS_155 = [
  'exoneration_type', 'exoneration_number', 'exoneration_institution',
  'exoneration_institution_other', 'exoneration_date', 'exoneration_percent',
  'exoneration_article', 'exoneration_expires_on', 'credit_days',
] as const;

/** Saca las columnas de la 155 y avisa. Las fechas vacías van como null. */
function sinColumnas155<T extends Record<string, any>>(row: T): T {
  const copia: Record<string, any> = { ...row };
  for (const k of COLS_155) delete copia[k];
  console.warn('[customers] sin la migración 155: el cliente se guarda sin exoneración ni plazo');
  return copia as T;
}

/** Una fecha vacía es null, no cadena vacía: la columna es DATE. */
function fechasLimpias<T extends Record<string, any>>(row: T): T {
  const copia: Record<string, any> = { ...row };
  for (const k of ['exoneration_date', 'exoneration_expires_on']) {
    if (copia[k] === '') copia[k] = null;
  }
  return copia as T;
}

// ── Zonas (lista administrable) ──────────────────────────────────────────────
customers.get('/zones', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data, error } = await db.from('customer_zones')
      .select('*').eq('tenant_id', tenantId).order('name');
    if (error) throw new Error(error.message);
    return ok(c, data ?? []);
  } catch (err: any) { return fail(c, err.message, 500); }
});

customers.post('/zones', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { name } = await c.req.json() as { name?: string };
    if (!name?.trim()) return fail(c, 'Nombre requerido', 422);
    const { data, error } = await db.from('customer_zones')
      .insert({ tenant_id: tenantId, name: name.trim() }).select().single();
    if (error) {
      if ((error as any).code === '23505') return fail(c, 'La zona ya existe', 409);
      throw new Error(error.message);
    }
    return ok(c, data, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

customers.delete('/zones/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const { error } = await db.from('customer_zones').delete().eq('id', id).eq('tenant_id', tenantId);
    if (error) throw new Error(error.message);
    return ok(c, { deleted: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET / — list customers (?q=search)
customers.get('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    if (!tenantId) return ok(c, []);
    const q = c.req.query('q')?.trim();
    const userZone = await getUserZone(c.get('userId'));

    // Paginado en vez de `limit(500)`.
    //
    // Con el tope fijo, un negocio con más de 500 clientes solo recibía los
    // primeros por orden alfabético: del resto no había rastro en el selector de
    // cuentas por cobrar, ni en el buscador del POS, ni en ningún lado. Y no
    // avisaba — simplemente no estaban.
    const PAGE = 1000;
    const all: any[] = [];
    for (let from = 0; ; from += PAGE) {
      let query = db.from('customers')
        .select('*').eq('tenant_id', tenantId).order('name')
        .range(from, from + PAGE - 1);
      // Restricción por zona: si el usuario tiene zona asignada, solo ve esa zona.
      if (userZone) query = query.eq('zone', userZone);
      if (q) {
        // ilike sobre name + identification + email
        query = query.or(`name.ilike.%${q}%,identification.ilike.%${q}%,email.ilike.%${q}%,commercial_name.ilike.%${q}%`);
      }
      const { data, error } = await query;
      if (error) throw new Error(error.message);
      const chunk = data ?? [];
      all.push(...chunk);
      if (chunk.length < PAGE) break;   // última página
    }
    return ok(c, all);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /:id
customers.get('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const { data, error } = await db.from('customers')
      .select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return fail(c, 'Cliente no encontrado', 404);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /
customers.post('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    if (!tenantId) return fail(c, 'Tenant requerido', 400);
    const body = await c.req.json();
    const parsed = CustomerSchema.safeParse(body);
    if (!parsed.success) return fail(c, parsed.error.message, 422);
    const row = fechasLimpias({ ...parsed.data, tenant_id: tenantId, email: parsed.data.email || null });
    let { data, error } = await db.from('customers').insert(row).select().single();
    if (error && /exoneration_|credit_days/.test(error.message ?? '')) {
      ({ data, error } = await db.from('customers').insert(sinColumnas155(row)).select().single());
    }
    if (error) throw new Error(error.message);
    return ok(c, data, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PUT /:id
customers.put('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const body = await c.req.json();
    const parsed = CustomerSchema.partial().safeParse(body);
    if (!parsed.success) return fail(c, parsed.error.message, 422);
    const cambios = fechasLimpias({ ...parsed.data, updated_at: new Date().toISOString() });
    let { data, error } = await db.from('customers')
      .update(cambios).eq('id', id).eq('tenant_id', tenantId).select().single();
    if (error && /exoneration_|credit_days/.test(error.message ?? '')) {
      ({ data, error } = await db.from('customers')
        .update(sinColumnas155(cambios)).eq('id', id).eq('tenant_id', tenantId).select().single());
    }
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// DELETE /:id (soft delete)
customers.delete('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const hard = c.req.query('hard') === 'true';
    if (hard) {
      // Eliminación real (borra el registro y sus precios especiales por cascade).
      const { error } = await db.from('customers')
        .delete().eq('id', id).eq('tenant_id', tenantId);
      if (error) throw new Error(error.message);
      return ok(c, { deleted: true, hard: true });
    }
    // Por defecto: desactivar (soft delete).
    const { error } = await db.from('customers')
      .update({ is_active: false }).eq('id', id).eq('tenant_id', tenantId);
    if (error) throw new Error(error.message);
    return ok(c, { deleted: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

export default customers;
