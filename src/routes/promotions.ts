import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';

const promotions = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

const PromotionSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional().nullable(),
  type: z.enum(['percentage', 'fixed', 'bogo', 'bundle', '2x1', 'combo', 'qty_bundle', 'second_half', 'gift', 'balde'])
    .optional().default('percentage'),
  value: z.number().nonnegative(),
  /** Promo por cantidad: cuántas unidades/kg forman el paquete (`value` = su precio). */
  bundle_qty: z.number().positive().optional().nullable(),
  // Combo/bundle: 'price' = precio fijo del combo · 'percent' = % de descuento sobre el combo.
  combo_mode: z.enum(['price', 'percent']).optional().nullable(),
  /** Segunda unidad: a cuál del par se le descuenta ('barato' = al más barato). */
  second_rule: z.enum(['barato', 'caro']).optional().nullable(),
  /**
   * REGALÍA: qué se regala al comprar lo de `product_ids`.
   *
   * El regalo es un producto del catálogo —no un texto— para que salga en la
   * factura con su línea y su CAByS, descuente inventario y se pueda contar
   * después cuántos se regalaron.
   */
  gift_product_id: z.string().uuid().optional().nullable(),
  gift_qty: z.number().positive().optional().nullable(),
  min_purchase: z.number().nonnegative().optional().nullable(),
  applies_to: z.enum(['all', 'category', 'products']).optional().default('all'),
  category_id: z.string().uuid().optional().nullable(),
  product_ids: z.array(z.string().uuid()).optional().nullable(),
  starts_at: z.string().optional(),
  ends_at: z.string().optional().nullable(),
  is_active: z.boolean().optional().default(true),
});

// GET / — list all promotions
promotions.get('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data, error } = await db
      .from('promotions')
      .select('*')
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: false });

    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) {
    return fail(c, err.message, 500);
  }
});

// GET /active — active promotions for today
promotions.get('/active', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    // Fecha de HOY en hora de Costa Rica (evita corrimiento por UTC en la noche).
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Costa_Rica' });

    let query = db
      .from('promotions')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('is_active', true)
      .order('name');

    const { data, error } = await query;
    if (error) throw new Error(error.message);

    const active = (data ?? []).filter(p =>
      (!p.starts_at || p.starts_at <= today) &&
      (!p.ends_at || p.ends_at >= today)
    );

    return ok(c, active);
  } catch (err: any) {
    return fail(c, err.message, 500);
  }
});

// POST / — create promotion
promotions.post('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const body = await c.req.json();
    const parsed = PromotionSchema.safeParse(body);
    if (!parsed.success) return fail(c, parsed.error.message, 422);
    if (parsed.data.type === 'qty_bundle' && !(Number(parsed.data.bundle_qty) > 0)) {
      return fail(c, 'La promoción por cantidad necesita cuántas unidades forman el paquete.', 422);
    }
    /**
     * EL BALDE: sin estas tres cosas no se puede ofrecer en el salón.
     *
     * Un balde a medio configurar aparecería en el menú del mesero y reventaría
     * con el cliente al frente —o peor, cobraría ₡0—. Se revisa acá y no solo en
     * la pantalla porque el precio del balde es el precio de la venta.
     */
    if (parsed.data.type === 'balde') {
      if (!(Number(parsed.data.bundle_qty) > 0)) {
        return fail(c, 'El balde necesita cuántas cervezas lleva.', 422);
      }
      if (!(Number(parsed.data.value) > 0)) {
        return fail(c, 'El balde necesita su precio.', 422);
      }
      if (!parsed.data.product_ids || parsed.data.product_ids.length === 0) {
        return fail(c, 'Elegí cuáles cervezas se pueden meter en el balde.', 422);
      }
    }

    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Costa_Rica' });
    const payload = {
      tenant_id: tenantId,
      name: parsed.data.name,
      description: parsed.data.description || null,
      type: parsed.data.type || 'percentage',
      value: parsed.data.value,
      bundle_qty: parsed.data.bundle_qty ?? null,
      combo_mode: parsed.data.combo_mode ?? null,
      /* La promo de segunda unidad guarda a cuál del par se le descuenta. Por
         defecto al más barato, que es lo que el cliente espera ver. */
      second_rule: parsed.data.type === 'second_half'
        ? (parsed.data.second_rule ?? 'barato') : null,
      min_purchase: parsed.data.min_purchase || null,
      applies_to: parsed.data.applies_to || 'all',
      category_id: parsed.data.category_id || null,
      product_ids: parsed.data.product_ids || null,
      starts_at: parsed.data.starts_at || today,
      // Sin fecha de fin = promoción PERMANENTE. La columna acepta NULL desde la
      // migración 82; antes esto reventaba con un not-null violation.
      ends_at: parsed.data.ends_at || null,
      is_active: parsed.data.is_active !== undefined ? parsed.data.is_active : true,
    };

    console.log('[PROMOTION] Creating:', payload);
    let { data, error } = await db
      .from('promotions')
      .insert(payload)
      .select()
      .single();

    /**
     * Si `second_rule` todavía no existe en la base (migración 126 sin correr),
     * se guarda la promo SIN esa columna en vez de perder lo que el usuario
     * acabó de escribir. Queda con la regla por defecto —al más barato— y se
     * puede corregir cuando la columna exista.
     */
    if (error && /second_rule/.test(error.message ?? '')) {
      console.warn('[PROMOTION] sin columna second_rule: guardando sin ella');
      const { second_rule, ...sinRegla } = payload as any;
      ({ data, error } = await db.from('promotions').insert(sinRegla).select().single());
    }

    if (error) {
      console.error('[PROMOTION] Insert error:', error);
      throw new Error(error.message);
    }
    console.log('[PROMOTION] Created successfully:', data?.id);
    return ok(c, data, 201);
  } catch (err: any) {
    console.error('[PROMOTION] Catch error:', err.message);
    return fail(c, err.message, 500);
  }
});

// PUT /:id — update promotion
promotions.put('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const body = await c.req.json();
    const parsed = PromotionSchema.partial().safeParse(body);
    if (!parsed.success) return fail(c, parsed.error.message, 422);
    if (parsed.data.type === 'qty_bundle' && parsed.data.bundle_qty !== undefined
        && !(Number(parsed.data.bundle_qty) > 0)) {
      return fail(c, 'La promoción por cantidad necesita cuántas unidades forman el paquete.', 422);
    }
    /* El balde, igual que al crear: solo se revisa lo que viene en el parche,
       porque un PUT parcial puede traer el precio y no las cervezas. */
    if (parsed.data.type === 'balde') {
      if (parsed.data.bundle_qty !== undefined && !(Number(parsed.data.bundle_qty) > 0)) {
        return fail(c, 'El balde necesita cuántas cervezas lleva.', 422);
      }
      if (parsed.data.value !== undefined && !(Number(parsed.data.value) > 0)) {
        return fail(c, 'El balde necesita su precio.', 422);
      }
      if (parsed.data.product_ids !== undefined
          && (!parsed.data.product_ids || parsed.data.product_ids.length === 0)) {
        return fail(c, 'Elegí cuáles cervezas se pueden meter en el balde.', 422);
      }
    }

    // Una fecha de fin vacía significa "permanente", no "sin cambios": hay que
    // mandar NULL o la promo se quedaría con el vencimiento anterior.
    const patch: Record<string, any> = { ...parsed.data };
    if ('ends_at' in patch && !patch.ends_at) patch.ends_at = null;

    let { data, error } = await db
      .from('promotions')
      .update(patch)
      .eq('id', id)
      .eq('tenant_id', tenantId)
      .select()
      .single();

    // Igual que al crear: sin la columna 126, se guarda el resto.
    if (error && /second_rule/.test(error.message ?? '')) {
      const { second_rule, ...sinRegla } = patch;
      ({ data, error } = await db.from('promotions').update(sinRegla)
        .eq('id', id).eq('tenant_id', tenantId).select().single());
    }

    if (error) throw new Error(error.message);
    if (!data) return fail(c, 'Promoción no encontrada', 404);
    return ok(c, data);
  } catch (err: any) {
    return fail(c, err.message, 500);
  }
});

// DELETE /:id — delete promotion
promotions.delete('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();

    const { error } = await db
      .from('promotions')
      .delete()
      .eq('id', id)
      .eq('tenant_id', tenantId);

    if (error) throw new Error(error.message);
    return ok(c, { deleted: true });
  } catch (err: any) {
    return fail(c, err.message, 500);
  }
});

// PATCH /:id/toggle — toggle is_active
promotions.patch('/:id/toggle', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();

    // Fetch current state
    const { data: current, error: fetchError } = await db
      .from('promotions')
      .select('is_active')
      .eq('id', id)
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (fetchError) throw new Error(fetchError.message);
    if (!current) return fail(c, 'Promoción no encontrada', 404);

    const { data, error } = await db
      .from('promotions')
      .update({ is_active: !current.is_active })
      .eq('id', id)
      .eq('tenant_id', tenantId)
      .select()
      .single();

    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) {
    return fail(c, err.message, 500);
  }
});

export default promotions;
