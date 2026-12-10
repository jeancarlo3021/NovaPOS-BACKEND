import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';
import { requirePermission } from '../middleware/permissions.js';

const products = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

const ProductSchema = z.object({
  name:            z.string().min(1),
  sku:             z.string().optional().default(''),
  sku2:            z.string().optional().nullable(),   // segundo código (alterno/barras)
  description:     z.string().optional().nullable(),
  unit_price:      z.number().nonnegative().optional().nullable(),
  delivery_price:  z.number().nonnegative().optional().nullable(),   // precio para delivery
  /**
   * PRECIO POR PLATAFORMA: {"Uber": 5500, "Didi": 5300}.
   *
   * Cada plataforma cobra una comisión distinta, así que con un solo precio
   * delivery el negocio pierde margen en la más cara o le cobra de más al
   * cliente en la más barata. Lo que no esté puesto cae al `delivery_price`
   * general y, si tampoco hay, al precio normal.
   *
   * Se acepta cualquier nombre de plataforma —entra una nueva y no hay que
   * tocar el servidor—, pero el valor tiene que ser un número: un precio en
   * texto es un precio que después no suma.
   */
  delivery_prices: z.record(z.string(), z.number().nonnegative().nullable()).optional().nullable(),
  cost_price:      z.number().nonnegative().optional().nullable(),
  // Sin `.int()`: hay productos que se venden por PESO y su existencia son 2.5 kg,
  // no 2. Con la validación de enteros el guardado se rechazaba (o se truncaba) y
  // el inventario de la carnicería/verdulería nunca cuadraba.
  stock_quantity:  z.number().nonnegative().optional().default(0),
  min_stock_level: z.number().nonnegative().optional().default(0),
  max_stock_level: z.number().nonnegative().optional().default(100),
  category_id:     z.string().uuid().optional().nullable(),
  unit_type_id:    z.string().uuid().optional().nullable(),
  supplier_id:     z.string().uuid().optional().nullable(),
  /** Unidad en que está expresado `cost_price` (para costear recetas). */
  recipe_unit_code: z.string().optional().nullable(),
  /**
   * Cuánto mide/pesa UNA unidad de este producto, y en qué unidad.
   *
   * Es lo que permite convertir entre peso y conteo —de kilos a unidades— para
   * este producto y solo para este: un pollo pesa 1,8 kg, una tajada 25 g.
   */
  equiv_qty: z.number().positive().optional().nullable(),
  equiv_unit_code: z.string().optional().nullable(),
  is_favorite:     z.boolean().optional(),
  image_url:       z.string().url().optional().nullable(),
  tracks_stock:    z.boolean().optional(),
  /** Meses de garantía del producto (0 = sin garantía). */
  warranty_months: z.number().int().nonnegative().optional(),
  cabys_code:      z.string().optional().nullable(),
  iva_rate:        z.number().nonnegative().max(100).optional().nullable(),
  exclude_from_fe: z.boolean().optional(),   // no enviar a Hacienda (productos sin precio)
});

products.get('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const search   = c.req.query('search');
    const category = c.req.query('category');
    /**
     * Solo lo que cambió desde esta fecha.
     *
     * El POS ya tiene el catálogo guardado; volver a bajar 3.000 productos en
     * cada arranque es tráfico y espera para no enterarse de nada nuevo. Con
     * `since` la respuesta habitual son cero filas o un puñado.
     *
     * Los BORRADOS también viajan (con su `deleted_at`), porque si no, un
     * producto eliminado se quedaría para siempre en el catálogo del aparato:
     * el cajero lo seguiría vendiendo.
     */
    const since = c.req.query('since');

    /**
     * UN LOTE, cuando quien pregunta no necesita el catálogo entero.
     *
     * Sin esto la única forma de pedir productos era bajarlos TODOS: el
     * formulario de órdenes de compra se traía 5.000 filas completas para
     * llenar un desplegable, y la ventana tardaba en abrir mientras el
     * navegador armaba cinco mil opciones que nadie va a leer.
     *
     * Con `limit` (y `offset`) se pide de a poco —típicamente 50, filtrados por
     * `search`—. Sin `limit` se mantiene el comportamiento de siempre, que es
     * lo que necesita el caché del POS para funcionar sin internet.
     */
    const limite = Math.max(0, Math.min(1000, Number(c.req.query('limit') ?? 0) || 0));
    const salto  = Math.max(0, Number(c.req.query('offset') ?? 0) || 0);

    // Paginamos para traer TODOS los productos: Supabase corta en 1000 filas por
    // defecto, así que un catálogo grande (importado por Excel) no aparecía completo.
    const PAGE = 1000;
    // Trae todo paginado; `filterDeleted` oculta los soft-deleted (deleted_at).
    const fetchAll = async (filterDeleted: boolean): Promise<{ data?: any[]; error?: any }> => {
      const all: any[] = [];
      // Con `limit` se trae UN tramo y se corta: un solo viaje a la base.
      const inicio = limite > 0 ? salto : 0;
      const paso   = limite > 0 ? limite : PAGE;
      for (let from = inicio; ; from += paso) {
        let query = db.from('products').select('*').eq('tenant_id', tenantId).order('name')
          .range(from, from + paso - 1);
        // Con `since` se piden los cambios, borrados incluidos. `gte` y no `gt`:
        // repetir una fila que ya se tenía no molesta —se pisa con la misma—,
        // pero perderse una guardada en el mismo milisegundo sí.
        if (since) query = query.gte('updated_at', since);
        else if (filterDeleted) query = query.is('deleted_at', null);
        if (search)   query = query.or(`name.ilike.%${search}%,sku.ilike.%${search}%,sku2.ilike.%${search}%`);
        if (category) query = query.eq('category_id', category);
        const { data, error } = await query;
        if (error) return { error };
        const chunk = data ?? [];
        all.push(...chunk);
        if (limite > 0) break;            // se pidió un lote: no se sigue paginando
        if (chunk.length < PAGE) break;   // última página
      }
      return { data: all };
    };
    // Si la columna deleted_at no existe aún (migración 58 sin correr), reintenta sin filtro.
    let res = await fetchAll(true);
    if (res.error && /deleted_at/.test(res.error.message ?? '')) res = await fetchAll(false);
    if (res.error) throw new Error(res.error.message);

    // Unidad de medida de cada producto. Se resuelve con UNA consulta a una tabla
    // chica en vez de un embed de PostgREST: así el listado no depende del nombre
    // de la FK, y si algo falla el catálogo igual se muestra (sin la unidad).
    const rows = res.data ?? [];
    try {
      const unitIds = Array.from(new Set(rows.map(r => r.unit_type_id).filter(Boolean)));
      if (unitIds.length) {
        const { data: units } = await db.from('unit_types')
          .select('id, name, abbreviation, requires_weight')
          .eq('tenant_id', tenantId).in('id', unitIds);
        const byId = new Map((units ?? []).map((u: any) => [u.id, u]));
        for (const r of rows) r.unit_type = r.unit_type_id ? byId.get(r.unit_type_id) ?? null : null;
      }
    } catch (e: any) { console.warn('[products] unit_types lookup:', e?.message); }

    // Proveedor de cada producto, con el mismo criterio: una consulta aparte a una
    // tabla chica. Sin esto el listado solo traía `supplier_id` —un UUID—, así que
    // ni se podía filtrar por proveedor ni la columna «supplier» del Excel salía
    // con algo adentro.
    try {
      const supIds = Array.from(new Set(rows.map(r => r.supplier_id).filter(Boolean)));
      if (supIds.length) {
        const { data: sups } = await db.from('suppliers')
          .select('id, name')
          .eq('tenant_id', tenantId).in('id', supIds);
        const byId = new Map((sups ?? []).map((s: any) => [s.id, s]));
        for (const r of rows) r.supplier = r.supplier_id ? byId.get(r.supplier_id) ?? null : null;
      }
    } catch (e: any) { console.warn('[products] suppliers lookup:', e?.message); }

    return ok(c, rows);
  } catch (err: any) { return fail(c, err.message, 500); }
});

products.get('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const { data, error } = await db.from('products').select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return fail(c, 'Producto no encontrado', 404);
    if ((data as any).unit_type_id) {
      const { data: u } = await db.from('unit_types')
        .select('id, name, abbreviation, requires_weight')
        .eq('id', (data as any).unit_type_id).maybeSingle();
      (data as any).unit_type = u ?? null;
    }
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

products.post('/', requirePermission('inventory', 'create'), async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const parsed = ProductSchema.safeParse(await c.req.json());
    if (!parsed.success) return fail(c, parsed.error.message, 422);

    const fila = {
      ...parsed.data,
      // Default solo al CREAR: si no se especifica, rastrea stock.
      tracks_stock: parsed.data.tracks_stock ?? true,
      tenant_id: tenantId,
    };
    let { data, error } = await db.from('products').insert(fila).select().single();
    /* Sin la migración 143 no existe `delivery_prices`: el producto se crea
       igual, sin los precios por plataforma. Un catálogo que no se puede
       cargar porque falta una columna de precios opcionales es peor que un
       precio de delivery de menos. */
    if (error && /delivery_prices/.test(error.message)) {
      const { delivery_prices: _dp, ...sinPlataformas } = fila as any;
      ({ data, error } = await db.from('products').insert(sinPlataformas).select().single());
      if (!error) console.warn('[products] sin la migración 143: el producto se creó sin precios por plataforma');
    }
    if (error) throw new Error(error.message);
    return ok(c, data, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /products/bulk — un lote de productos en UNA petición.
 *
 * Importar un catálogo era una petición por producto. Cada una paga el
 * autenticado, el estado del negocio y el permiso —cuatro o cinco consultas
 * antes de llegar al insert—, así que un catálogo de 2000 productos eran unas
 * diez mil consultas contra una base chica. Sostenido unos minutos, eso agota
 * las conexiones: las primeras filas entran con 201 y de un momento a otro
 * todo empieza a responder 500, que es exactamente lo que pasó.
 *
 * Por lotes, esas mismas 2000 filas son 40 peticiones. El trabajo del insert
 * es el mismo; lo que desaparece son los nueve mil novecientos sesenta viajes
 * de ida y vuelta que no insertaban nada.
 *
 * Devuelve fila por fila qué entró y qué no: un catálogo donde tres filas
 * tienen un dato malo tiene que cargar las otras 1997, y el que importa tiene
 * que saber cuáles revisar.
 */
products.post('/bulk', requirePermission('inventory', 'create'), async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const cuerpo = await c.req.json().catch(() => ({} as any));
    const items = Array.isArray(cuerpo?.items) ? cuerpo.items : null;
    if (!items) return fail(c, 'Se esperaba { items: [...] }.', 422);
    if (!items.length) return ok(c, { creados: [], fallos: [] });
    /* El tope es lo que cabe cómodo en los 30 segundos de la función, no un
       número redondo: pasado eso el lote muere entero y el que importa no
       sabe cuáles entraron. */
    if (items.length > 200) return fail(c, 'Máximo 200 productos por lote.', 422);

    const validas: any[] = [];
    const fallos: Array<{ indice: number; error: string }> = [];
    items.forEach((it: unknown, i: number) => {
      const r = ProductSchema.safeParse(it);
      if (r.success) validas.push({ ...r.data, tracks_stock: r.data.tracks_stock ?? true, tenant_id: tenantId });
      else fallos.push({ indice: i, error: r.error.message });
    });
    if (!validas.length) return ok(c, { creados: [], fallos });

    const insertar = async (filas: any[]) =>
      db.from('products').insert(filas).select();

    let { data, error } = await insertar(validas);
    /* Igual que al crear de a una: sin la migración 143 no existe
       `delivery_prices`, y el catálogo vale más que unos precios opcionales. */
    if (error && /delivery_prices/.test(error.message)) {
      ({ data, error } = await insertar(validas.map(({ delivery_prices: _dp, ...resto }) => resto)));
      if (!error) console.warn('[products] sin la migración 143: el lote se creó sin precios por plataforma');
    }

    /**
     * Si el lote entero falla, se reintenta fila por fila.
     *
     * Un insert de muchas filas es todo o nada: basta un SKU repetido para que
     * se caigan las 199 filas buenas que iban con él. Reintentar de a una
     * cuesta más, pero solo se paga cuando algo salió mal, y así el que
     * importa recibe las buenas y la lista exacta de las malas.
     */
    if (error) {
      const creados: any[] = [];
      for (let i = 0; i < validas.length; i++) {
        const { data: uno, error: e1 } = await db.from('products').insert(validas[i]).select().single();
        if (e1) fallos.push({ indice: i, error: e1.message });
        else creados.push(uno);
      }
      return ok(c, { creados, fallos }, 201);
    }

    return ok(c, { creados: data ?? [], fallos }, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

products.put('/:id', requirePermission('inventory', 'edit'), async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const raw = await c.req.json().catch(() => ({} as any));
    const parsed = ProductSchema.partial().safeParse(raw);
    if (!parsed.success) return fail(c, parsed.error.message, 422);

    const patch: any = { ...parsed.data };

    /**
     * ── EL STOCK NO SE EDITA DESDE EL PRODUCTO ─────────────────────────────
     *
     * Cambiar la existencia acá deja la cantidad nueva y NINGÚN rastro de por
     * qué cambió: ni quién, ni cuándo, ni si fue una merma, una devolución o
     * un error de conteo. Medido en esta base: `stock_movements` tiene 14
     * filas contra 16.084 facturas, o sea que el historial prácticamente no
     * existe — y sin historial no hay costo de ventas ni inventario valuado
     * que se sostenga.
     *
     * Todos los caminos legítimos escriben el stock DIRECTO desde su propia
     * ruta, y cada uno deja su registro: ajustes (`stockAdjustments`),
     * devoluciones (`returns`), traslados (`transfers`) y recepción de
     * compras (`purchases`). Esta ruta era la única puerta sin registro.
     *
     * No se rechaza la petición entera: el formulario de producto manda el
     * objeto completo, y fallar por un campo que el usuario ni tocó sería
     * impedirle corregir un nombre. Se ignora el stock y se avisa.
     */
    let stockIgnorado = false;
    if ('stock_quantity' in patch) {
      const { data: actual } = await db.from('products')
        .select('stock_quantity').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
      const antes = Number((actual as any)?.stock_quantity ?? 0);
      if (Number(patch.stock_quantity) !== antes) stockIgnorado = true;
      delete patch.stock_quantity;
    }

    // ── El CABYS no se borra por accidente ──────────────────────────────────
    // Un producto que YA tiene CABYS no puede perderlo porque una pantalla
    // mandó el campo vacío (formulario a medio cargar, importación sin esa
    // columna, edición rápida que reenvía todo el producto). Sin CABYS el
    // producto deja de poder facturarse electrónicamente y nadie se entera
    // hasta que Hacienda rechaza la venta.
    //
    // Para borrarlo de verdad hay que pedirlo explícito: { clear_cabys: true }.
    const body: any = parsed.data;
    if ('cabys_code' in body && !String(body.cabys_code ?? '').trim()) {
      if (raw?.clear_cabys !== true) {
        const { data: prev } = await db.from('products')
          .select('cabys_code').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
        if (String((prev as any)?.cabys_code ?? '').trim()) {
          console.warn(`[products] se ignoró el borrado del CABYS de ${id} `
            + `(campos enviados: ${Object.keys(body).join(', ')})`);
          delete patch.cabys_code;
        }
      }
    }

    const conFecha = { ...patch, updated_at: new Date().toISOString() };
    let { data, error } = await db.from('products')
      .update(conFecha).eq('id', id).eq('tenant_id', tenantId).select().single();
    if (error && /delivery_prices/.test(error.message)) {
      const { delivery_prices: _dp, ...sinPlataformas } = conFecha as any;
      ({ data, error } = await db.from('products')
        .update(sinPlataformas).eq('id', id).eq('tenant_id', tenantId).select().single());
      if (!error) console.warn('[products] sin la migración 143: se guardó sin precios por plataforma');
    }
    if (error) throw new Error(error.message);
    if (!data) return fail(c, 'Producto no encontrado', 404);
    // Se avisa que el stock no se tocó, para que la pantalla pueda decirlo.
    // Guardar «sin avisar» haría creer que el cambio se aplicó.
    return ok(c, stockIgnorado
      ? { ...data, stock_no_modificado: true,
          aviso: 'El resto se guardó, pero la existencia no se cambia desde acá: se cambia en '
            + 'Inventario → Stock, para que quede registrado el motivo y el movimiento.' }
      : data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

products.delete('/:id', requirePermission('inventory', 'delete'), async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    // Intento de borrado real.
    const { error } = await db.from('products').delete().eq('id', id).eq('tenant_id', tenantId);
    if (!error) return ok(c, { deleted: true });

    // Si el producto tiene compras/ventas asociadas (FK), NO se puede borrar sin
    // perder el historial → SOFT-DELETE: se OCULTA marcando deleted_at.
    const fk = /foreign key|violates|purchase_items|invoice_items|_fkey|23503/i.test(error.message ?? '');
    if (fk) {
      // Se LIBERA el código (sku) al ocultar, para que se pueda volver a usar en un
      // producto nuevo sin chocar con el constraint único. El original queda con un
      // sufijo para conservar la referencia en el historial.
      const { data: prod } = await db.from('products').select('sku, sku2').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
      const suffix = `#x${Date.now().toString(36)}`;
      const freedSku = prod?.sku ? String(prod.sku).slice(0, 40) + suffix : `del${suffix}`;
      const soft = await db.from('products')
        .update({ deleted_at: new Date().toISOString(), sku: freedSku, sku2: null })
        .eq('id', id).eq('tenant_id', tenantId);
      if (soft.error) {
        // La columna deleted_at no existe (migración 58 sin correr).
        if (/deleted_at/.test(soft.error.message)) {
          return fail(c, 'El producto tiene compras o ventas asociadas y no se puede eliminar. (Corré la migración 58 para poder ocultarlo.)', 409);
        }
        throw new Error(soft.error.message);
      }
      return ok(c, { deleted: true, soft: true });
    }
    throw new Error(error.message);
  } catch (err: any) { return fail(c, err.message, 500); }
});

export default products;
