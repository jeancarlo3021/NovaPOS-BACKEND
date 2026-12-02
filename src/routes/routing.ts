import { Hono } from 'hono';
import { db } from '../db/client.js';
import { insertarAjustes } from '../utils/stockAjustes.js';
import { ok, fail } from '../utils/response.js';
import { createReceivable } from './accountsReceivable.js';

// Módulo de Ruteo (reparto en camión). Ver migrations/18_routing.sql
/**
 * CÓMO SE REPARTIÓ EL COBRO de una factura de ruta.
 *
 * El reparto real está en `payments`. El repartidor escribe «mixed» en
 * `payment_method`, pero una venta mixta hecha desde el punto de venta queda
 * marcada con el medio DOMINANTE —el de mayor monto— y el reparto igual en
 * `payments`.
 *
 * Mirar solo `payment_method` tenía dos efectos en el cierre de ruta, y los dos
 * caen sobre la plata que el repartidor entrega en la mano:
 *
 *   · «mixed» no es ninguno de los cuatro medios de la ruta, así que caía en el
 *     `else` y se contaba TODO como efectivo. Al repartidor se le pedía en
 *     efectivo lo que había cobrado por SINPE.
 *   · Una mixta del punto de venta se le atribuía entera al medio dominante.
 *
 * De las 189 ventas mixtas de la base, 69 son de ruta.
 */
function repartoDeFactura(inv: any): Array<{ method: string; amount: number }> {
  const p = inv?.payments;
  if (Array.isArray(p) && p.length > 0) {
    return p.map((x: any) => ({ method: String(x?.method ?? 'cash'), amount: Number(x?.amount ?? 0) }));
  }
  return [{ method: String(inv?.payment_method ?? 'cash'), amount: Number(inv?.total ?? 0) }];
}

const routing = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

// GET /report?from=&to= — reporte de rutas y camiones con sus ventas.
routing.get('/report', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const from = c.req.query('from');
    const to   = c.req.query('to');

    let rq = db.from('routes')
      .select('id, route_date, status, modality, warehouse_id, driver_id, warehouse:warehouses!routes_warehouse_id_fkey(id, name)')
      .eq('tenant_id', tenantId).order('route_date', { ascending: false });
    if (from) rq = rq.gte('route_date', from);
    if (to)   rq = rq.lte('route_date', to);
    const { data: routes, error } = await rq;
    if (error) throw new Error(error.message);

    const routeIds = (routes ?? []).map((r: any) => r.id);
    // Ventas por ruta + desglose por método de pago.
    const salesByRoute: Record<string, { count: number; total: number; voids: number; cash: number; card: number; sinpe: number; credit: number }> = {};
    const totalsByMethod = { cash: 0, card: 0, sinpe: 0, credit: 0 };
    if (routeIds.length > 0) {
      const { data: invs } = await db.from('invoices')
        .select('route_id, total, status, payment_method, payments').eq('tenant_id', tenantId).in('route_id', routeIds);
      for (const i of (invs ?? []) as any[]) {
        const k = i.route_id;
        salesByRoute[k] ??= { count: 0, total: 0, voids: 0, cash: 0, card: 0, sinpe: 0, credit: 0 };
        if (i.status === 'cancelled') { salesByRoute[k].voids++; continue; }
        salesByRoute[k].count++;
        const t = Number(i.total ?? 0);
        salesByRoute[k].total += t;
        for (const p of repartoDeFactura(i)) {
          const m = p.method as 'cash' | 'card' | 'sinpe' | 'credit';
          if (m === 'card' || m === 'sinpe' || m === 'credit') { salesByRoute[k][m] += p.amount; totalsByMethod[m] += p.amount; }
          else { salesByRoute[k].cash += p.amount; totalsByMethod.cash += p.amount; }
        }
      }
    }
    // Nombres de repartidor.
    const driverIds = [...new Set((routes ?? []).map((r: any) => r.driver_id).filter(Boolean))] as string[];
    const driverName = new Map<string, string>();
    if (driverIds.length > 0) {
      const { data: us } = await db.from('users').select('id, full_name, email, ticket_alias').in('id', driverIds);
      for (const u of us ?? []) driverName.set((u as any).id, (u as any).ticket_alias || (u as any).full_name || (u as any).email);
    }

    const routeRows = (routes ?? []).map((r: any) => ({
      id: r.id, route_date: r.route_date, status: r.status, modality: r.modality,
      truck: r.warehouse?.name ?? '—', truck_id: r.warehouse_id,
      driver: r.driver_id ? (driverName.get(r.driver_id) ?? '—') : 'Sin asignar',
      sales_count: salesByRoute[r.id]?.count ?? 0,
      sales_total: salesByRoute[r.id]?.total ?? 0,
      voids_count: salesByRoute[r.id]?.voids ?? 0,
      cash: salesByRoute[r.id]?.cash ?? 0,
      card: salesByRoute[r.id]?.card ?? 0,
      sinpe: salesByRoute[r.id]?.sinpe ?? 0,
      credit: salesByRoute[r.id]?.credit ?? 0,
    }));

    // Agregado por camión.
    const byTruck: Record<string, { truck: string; routes: number; sales_count: number; sales_total: number }> = {};
    for (const r of routeRows) {
      byTruck[r.truck_id] ??= { truck: r.truck, routes: 0, sales_count: 0, sales_total: 0 };
      byTruck[r.truck_id].routes++;
      byTruck[r.truck_id].sales_count += r.sales_count;
      byTruck[r.truck_id].sales_total += r.sales_total;
    }

    return ok(c, { routes: routeRows, trucks: Object.values(byTruck), by_method: totalsByMethod });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── Camiones (bodegas tipo 'truck') ──────────────────────────────────────────
routing.get('/trucks', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data, error } = await db.from('warehouses')
      .select('id, name, code, type, driver_id, is_default')
      .eq('tenant_id', tenantId).eq('type', 'truck').order('name');
    if (error) throw new Error(error.message);
    return ok(c, data ?? []);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── Rastreo en tiempo real ──────────────────────────────────────────────────

// POST /ping-location — el repartidor reporta su posición (upsert).
// body: { lat, lng, speed?, heading?, accuracy?, battery?, route_id? }
// El truck_id se deriva de la ruta activa (warehouse tipo 'truck' de esa ruta).
routing.post('/ping-location', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const driverId = c.get('userId');
    const b = await c.req.json().catch(() => ({}));
    const lat = Number(b?.lat), lng = Number(b?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return fail(c, 'lat/lng inválidos', 422);

    // Ruta: la enviada, o la ruta abierta/en curso más reciente del repartidor hoy.
    let routeId: string | null = b?.route_id ?? null;
    let truckId: string | null = null;
    if (!routeId) {
      const today = new Date().toISOString().slice(0, 10);
      const { data: r } = await db.from('routes')
        .select('id, warehouse_id').eq('tenant_id', tenantId).eq('driver_id', driverId)
        .eq('route_date', today).in('status', ['open', 'in_progress', 'loaded'])
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      routeId = (r as any)?.id ?? null;
      truckId = (r as any)?.warehouse_id ?? null;
    } else {
      const { data: r } = await db.from('routes').select('warehouse_id')
        .eq('id', routeId).eq('tenant_id', tenantId).maybeSingle();
      truckId = (r as any)?.warehouse_id ?? null;
    }
    // Si no hay ruta/camión, usamos el driverId como truck_id (fallback estable).
    if (!truckId) truckId = driverId;

    const { error } = await db.from('truck_positions').upsert({
      tenant_id: tenantId, truck_id: truckId, route_id: routeId, driver_id: driverId,
      lat, lng,
      speed: Number.isFinite(Number(b?.speed)) ? Number(b.speed) : null,
      heading: Number.isFinite(Number(b?.heading)) ? Number(b.heading) : null,
      accuracy: Number.isFinite(Number(b?.accuracy)) ? Number(b.accuracy) : null,
      battery: Number.isFinite(Number(b?.battery)) ? Math.round(Number(b.battery)) : null,
      recorded_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,truck_id' });
    if (error) throw new Error(error.message);
    return ok(c, { saved: true, truck_id: truckId, route_id: routeId });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /live — camiones activos con su última posición, ruta, chofer y avance.
// ?minutes=30 → solo posiciones reportadas en los últimos N minutos (default 30).
routing.get('/live', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const minutes = Math.max(1, Math.min(1440, Number(c.req.query('minutes')) || 30));
    const since = new Date(Date.now() - minutes * 60_000).toISOString();

    const { data: pos, error } = await db.from('truck_positions')
      .select('truck_id, route_id, driver_id, lat, lng, speed, heading, accuracy, battery, recorded_at')
      .eq('tenant_id', tenantId).gte('recorded_at', since);
    if (error) throw new Error(error.message);
    const positions = (pos ?? []) as any[];
    if (positions.length === 0) return ok(c, { trucks: [], stops: [] });

    // Nombres de camión (warehouses) y chofer (users).
    const truckIds  = [...new Set(positions.map(p => p.truck_id).filter(Boolean))];
    const driverIds = [...new Set(positions.map(p => p.driver_id).filter(Boolean))];
    const routeIds  = [...new Set(positions.map(p => p.route_id).filter(Boolean))] as string[];

    const truckName = new Map<string, string>();
    if (truckIds.length) {
      const { data: ws } = await db.from('warehouses').select('id, name, code').in('id', truckIds as string[]);
      for (const w of ws ?? []) truckName.set((w as any).id, (w as any).name || (w as any).code || 'Camión');
    }
    const driverName = new Map<string, string>();
    const driverRole = new Map<string, string>();
    if (driverIds.length) {
      const { data: us } = await db.from('users')
        .select('id, full_name, email, ticket_alias, role').in('id', driverIds as string[]);
      for (const u of us ?? []) {
        driverName.set((u as any).id, (u as any).ticket_alias || (u as any).full_name || (u as any).email || 'Repartidor');
        driverRole.set((u as any).id, String((u as any).role ?? ''));
      }

      // Quién es AGENTE DE VENTA: el nombre del agente es el que reconoce la
      // oficina ("Marvin de la ruta sur"), no el del usuario del sistema. Sin
      // esto, en el mapa todos salían rotulados igual y no se distinguía al
      // agente del repartidor.
      const { data: agents } = await db.from('sales_agents')
        .select('user_id, name').eq('tenant_id', tenantId).in('user_id', driverIds as string[]);
      for (const a of (agents ?? []) as any[]) {
        if (a.user_id) {
          if (a.name) driverName.set(a.user_id, a.name);
          driverRole.set(a.user_id, 'agente');
        }
      }
    }

    // Avance de paradas + ventas por ruta.
    const stopCount = new Map<string, { total: number; done: number }>();
    let stopsRows: any[] = [];
    if (routeIds.length) {
      const { data: stops } = await db.from('route_stops')
        .select('route_id, customer_id, seq, lat, lng, status').in('route_id', routeIds);
      stopsRows = (stops ?? []) as any[];
      for (const s of stopsRows) {
        const k = s.route_id;
        stopCount.set(k, stopCount.get(k) ?? { total: 0, done: 0 });
        const cur = stopCount.get(k)!;
        cur.total++;
        if (s.status && s.status !== 'pending') cur.done++;
      }
    }
    const salesTotal = new Map<string, number>();
    if (routeIds.length) {
      const { data: sales } = await db.from('invoices')
        .select('route_id, total, status').eq('tenant_id', tenantId).in('route_id', routeIds);
      for (const s of (sales ?? []) as any[]) {
        if (s.status === 'cancelled') continue;
        salesTotal.set(s.route_id, (salesTotal.get(s.route_id) ?? 0) + Number(s.total ?? 0));
      }
    }

    const trucks = positions.map(p => ({
      truck_id: p.truck_id,
      // Sin camión (una persona compartiendo su ubicación en un carro), el
      // nombre útil es el de ella: rotularlo "Camión" confunde al que mira.
      truck_name: truckName.get(p.truck_id)
        ?? (p.driver_id ? (driverName.get(p.driver_id) ?? 'En ruta') : 'En ruta'),
      /** true = no hay camión detrás: es una persona/carro. */
      is_person: !truckName.has(p.truck_id),
      /** 'agente' | 'repartidor' | el rol del usuario: para rotular el pin. */
      person_role: p.driver_id
        ? (driverRole.get(p.driver_id) || 'repartidor')
        : 'repartidor',
      driver_id: p.driver_id,
      driver_name: p.driver_id ? (driverName.get(p.driver_id) ?? 'Repartidor') : 'Sin chofer',
      route_id: p.route_id,
      lat: p.lat, lng: p.lng,
      speed: p.speed, heading: p.heading, accuracy: p.accuracy, battery: p.battery,
      recorded_at: p.recorded_at,
      stops_total: p.route_id ? (stopCount.get(p.route_id)?.total ?? 0) : 0,
      stops_done:  p.route_id ? (stopCount.get(p.route_id)?.done ?? 0) : 0,
      sales_total: p.route_id ? (salesTotal.get(p.route_id) ?? 0) : 0,
    }));
    // Paradas con coordenadas (para pintar los pines de clientes).
    const stops = stopsRows
      .filter(s => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)))
      .map(s => ({ route_id: s.route_id, customer_id: s.customer_id, seq: s.seq, lat: s.lat, lng: s.lng, status: s.status }));

    return ok(c, { trucks, stops });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// Consecutivo único por tenant (mismo esquema que el POS: 000001, 000002, ...).
// IMPORTANTE: solo contamos números consecutivos SIMPLES (1-6 dígitos puros).
// Si tomáramos los dígitos finales de cualquier factura, una clave de FE o un
// número con fecha (ej. 20260627) haría saltar el consecutivo a algo tipo fecha.
async function nextInvoiceNumber(tenantId: string, attemptOffset = 0): Promise<string> {
  // Paginado: sin esto, con >1000 facturas el máximo salía bajo → número duplicado.
  const PAGE = 1000;
  let maxSeq = 0;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db.from('invoices').select('invoice_number')
      .eq('tenant_id', tenantId).order('id', { ascending: true }).range(from, from + PAGE - 1);
    if (error) break;
    const chunk = (data ?? []) as any[];
    for (const r of chunk) {
      const s = String(r.invoice_number ?? '').trim();
      if (/^\d{1,6}$/.test(s)) maxSeq = Math.max(maxSeq, parseInt(s, 10));
    }
    if (chunk.length < PAGE) break;
  }
  return String(maxSeq + 1 + attemptOffset).padStart(6, '0');
}

// ── Vista del repartidor: sus rutas y sus pedidos por entregar ──────────────
// GET /mine — rutas asignadas al usuario actual (repartidor).
routing.get('/mine', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId   = c.get('userId');
    const { data, error } = await db.from('routes')
      .select('*, warehouse:warehouses!routes_warehouse_id_fkey(id, name, code)')
      .eq('tenant_id', tenantId).eq('driver_id', userId)
      .order('route_date', { ascending: false });
    if (error) throw new Error(error.message);
    const ids = (data ?? []).map((r: any) => r.id);
    const counts: Record<string, { total: number; done: number }> = {};
    if (ids.length > 0) {
      const { data: stops } = await db.from('route_stops').select('route_id, status').in('route_id', ids);
      for (const s of (stops ?? []) as any[]) {
        counts[s.route_id] ??= { total: 0, done: 0 };
        counts[s.route_id].total++;
        if (s.status !== 'pending') counts[s.route_id].done++;
      }
    }
    return ok(c, (data ?? []).map((r: any) => ({ ...r, stops_total: counts[r.id]?.total ?? 0, stops_done: counts[r.id]?.done ?? 0 })));
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /my-orders — pedidos (preventa) pendientes de TODAS las rutas del repartidor.
routing.get('/my-orders', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId   = c.get('userId');
    const { data: routes } = await db.from('routes')
      .select('id, route_date, warehouse:warehouses!routes_warehouse_id_fkey(name)')
      .eq('tenant_id', tenantId).eq('driver_id', userId);
    const routeIds = (routes ?? []).map((r: any) => r.id);
    if (routeIds.length === 0) return ok(c, []);
    const routeInfo = new Map((routes ?? []).map((r: any) => [r.id, { date: r.route_date, truck: r.warehouse?.name }]));

    const { data: orders } = await db.from('route_orders')
      .select('*, customer:customers(id, name, address, phone), items:route_order_items(product_id, quantity, unit_price)')
      .in('route_id', routeIds).eq('status', 'pending').order('created_at', { ascending: true });

    const pids = [...new Set((orders ?? []).flatMap((o: any) => (o.items ?? []).map((it: any) => it.product_id)))];
    const nameMap = new Map<string, string>();
    if (pids.length > 0) {
      const { data: prods } = await db.from('products').select('id, name').in('id', pids as string[]);
      for (const p of prods ?? []) nameMap.set((p as any).id, (p as any).name);
    }
    const out = (orders ?? []).map((o: any) => ({
      ...o,
      route: routeInfo.get(o.route_id) ?? null,
      items: (o.items ?? []).map((it: any) => ({ ...it, product_name: nameMap.get(it.product_id) ?? 'Producto' })),
    }));
    return ok(c, out);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── Rutas ────────────────────────────────────────────────────────────────────
// GET /?date=&from=&to=&status=&driver_id=
routing.get('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const date   = c.req.query('date');
    const from   = c.req.query('from');
    const to     = c.req.query('to');
    const status = c.req.query('status');
    const driver = c.req.query('driver_id');
    let q = db.from('routes')
      .select('*, warehouse:warehouses!routes_warehouse_id_fkey(id, name, code)')
      .eq('tenant_id', tenantId)
      .order('route_date', { ascending: false });
    if (date)   q = q.eq('route_date', date);
    if (from)   q = q.gte('route_date', from);   // rango de fechas (inclusive)
    if (to)     q = q.lte('route_date', to);
    if (status) q = q.eq('status', status);
    if (driver) q = q.eq('driver_id', driver);
    const { data, error } = await q;
    if (error) throw new Error(error.message);

    // Conteo de paradas por ruta.
    const ids = (data ?? []).map((r: any) => r.id);
    const counts: Record<string, { total: number; done: number }> = {};
    if (ids.length > 0) {
      const { data: stops } = await db.from('route_stops').select('route_id, status').in('route_id', ids);
      for (const s of (stops ?? []) as any[]) {
        counts[s.route_id] ??= { total: 0, done: 0 };
        counts[s.route_id].total++;
        if (s.status !== 'pending') counts[s.route_id].done++;
      }
    }
    return ok(c, (data ?? []).map((r: any) => ({ ...r, stops_total: counts[r.id]?.total ?? 0, stops_done: counts[r.id]?.done ?? 0 })));
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /central-stock — stock del INVENTARIO DEL SISTEMA (products), para "Cargar".
// IMPORTANTE: debe ir ANTES de /:id, si no '/:id' captura 'central-stock'.
// Valor -1 = stock infinito (producto sin control de inventario).
/**
 * GET /load-from-orders?date=&zone= — QUÉ CARGAR SEGÚN LA PREVENTA.
 *
 * El distribuidor que trabaja con preventa vende hoy y entrega mañana: el
 * camión no tiene que salir con un promedio histórico, tiene que salir con lo
 * que YA SE VENDIÓ. Hasta ahora la única sugerencia era el promedio de los
 * últimos treinta días —útil para autoventa, inútil acá—, así que la carga de
 * la preventa se armaba sumando pedidos a mano, con el riesgo obvio: sale
 * corto y el cliente que ya compró se queda sin producto.
 *
 * Suma los pedidos PENDIENTES de esa fecha de entrega. Los ya cobrados no
 * entran: esos ya salieron del inventario.
 */
routing.get('/load-from-orders', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const fecha = (c.req.query('date') ?? '').trim();
    const zona = (c.req.query('zone') ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return fail(c, 'Indicá la fecha de entrega (AAAA-MM-DD)', 422);

    let q = db.from('agent_orders')
      .select('id, number, customer_name, customer_zone, total, status, assigned_name')
      .eq('tenant_id', tenantId)
      .eq('scheduled_date', fecha)
      .in('status', ['pending', 'taken', 'assigned']);
    if (zona) q = q.eq('customer_zone', zona);
    const { data: pedidos, error } = await q;
    if (error) {
      // Sin el módulo de preventa instalado no es un error: no hay nada que sumar.
      if (/agent_orders/i.test(error.message)) return ok(c, { date: fecha, orders: [], suggestion: {}, products: [] });
      throw new Error(error.message);
    }
    const ids = (pedidos ?? []).map((o: any) => o.id);
    if (!ids.length) return ok(c, { date: fecha, orders: [], suggestion: {}, products: [] });

    const { data: items } = await db.from('agent_order_items')
      .select('order_id, product_id, product_name, quantity').in('order_id', ids);

    /*
     * Se suma por producto. Las líneas SIN `product_id` —el producto rápido que
     * el agente escribió a mano— no se pueden cargar al camión, pero tampoco se
     * esconden: van aparte para que quien arma la carga sepa que ese pedido
     * lleva algo que tiene que resolver por su cuenta.
     */
    const porProducto: Record<string, number> = {};
    const sueltos: Array<{ name: string; quantity: number }> = [];
    for (const it of (items ?? []) as any[]) {
      if (it.product_id) porProducto[it.product_id] = (porProducto[it.product_id] ?? 0) + Number(it.quantity ?? 0);
      else sueltos.push({ name: it.product_name, quantity: Number(it.quantity ?? 0) });
    }

    // Nombre, existencias y si alcanza: cargar lo que no hay es la otra forma
    // de dejar al cliente sin producto, y conviene verlo ANTES de salir.
    const pids = Object.keys(porProducto);
    const { data: prods } = pids.length
      ? await db.from('products').select('id, name, sku, stock_quantity, tracks_stock')
          .eq('tenant_id', tenantId).in('id', pids)
      : { data: [] as any[] };

    const productos = (prods ?? []).map((p: any) => {
      const pedido = porProducto[String(p.id)] ?? 0;
      const hay = Number(p.stock_quantity ?? 0);
      return {
        product_id: p.id, name: p.name, sku: p.sku,
        quantity: pedido,
        stock_available: hay,
        tracks_stock: p.tracks_stock !== false,
        falta: p.tracks_stock !== false ? Math.max(0, pedido - hay) : 0,
      };
    }).sort((a, b) => b.falta - a.falta || a.name.localeCompare(b.name));

    return ok(c, {
      date: fecha,
      orders: (pedidos ?? []).map((o: any) => ({
        id: o.id, number: o.number, customer_name: o.customer_name,
        zone: o.customer_zone, total: Number(o.total ?? 0), status: o.status,
        assigned_name: o.assigned_name,
      })),
      suggestion: porProducto,
      products: productos,
      /** Líneas que no son del catálogo: hay que resolverlas aparte. */
      sin_producto: sueltos,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /load-suggestion?warehouse_id=&days=30 — sugerencia de carga por histórico:
// cantidad promedio vendida por producto en las rutas de ese camión/bodega en los
// últimos N días. Sirve para pre-llenar la carga y no salir corto ni sobrado.
routing.get('/load-suggestion', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const warehouseId = c.req.query('warehouse_id');
    const days = Math.max(1, Math.min(180, Number(c.req.query('days')) || 30));
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

    // 1. Rutas de esa bodega en el rango.
    let rq = db.from('routes').select('id').eq('tenant_id', tenantId).gte('route_date', since);
    if (warehouseId) rq = rq.eq('warehouse_id', warehouseId);
    const { data: routes } = await rq;
    const routeIds = (routes ?? []).map((r: any) => r.id);
    if (routeIds.length === 0) return ok(c, { suggestion: {}, routes: 0, days });

    // 2. Facturas de esas rutas (no anuladas).
    const { data: invs } = await db.from('invoices')
      .select('id, route_id, status').eq('tenant_id', tenantId).in('route_id', routeIds).neq('status', 'cancelled');
    const invIds = (invs ?? []).map((i: any) => i.id);
    if (invIds.length === 0) return ok(c, { suggestion: {}, routes: routeIds.length, days });

    // 3. Ítems → suma de cantidad por producto.
    const byProduct: Record<string, number> = {};
    const CH = 300;
    for (let i = 0; i < invIds.length; i += CH) {
      const { data: items } = await db.from('invoice_items')
        .select('product_id, quantity').in('invoice_id', invIds.slice(i, i + CH));
      for (const it of (items ?? []) as any[]) {
        if (!it.product_id) continue;
        byProduct[it.product_id] = (byProduct[it.product_id] ?? 0) + Number(it.quantity ?? 0);
      }
    }
    // 4. Promedio por ruta (redondeado hacia arriba).
    const nRoutes = routeIds.length;
    const suggestion: Record<string, number> = {};
    for (const [pid, total] of Object.entries(byProduct)) {
      const avg = Math.ceil(total / nRoutes);
      if (avg > 0) suggestion[pid] = avg;
    }
    return ok(c, { suggestion, routes: nRoutes, days });
  } catch (err: any) { return fail(c, err.message, 500); }
});

routing.get('/central-stock', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { data } = await db.from('products')
      .select('id, stock_quantity, tracks_stock').eq('tenant_id', tenantId);
    const map: Record<string, number> = {};
    for (const p of (data ?? []) as any[]) {
      map[p.id] = p.tracks_stock === false ? -1 : Number(p.stock_quantity ?? 0);
    }
    return ok(c, map);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /:id — ruta + paradas (con cliente)
routing.get('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const { data: route, error } = await db.from('routes')
      .select('*, warehouse:warehouses!routes_warehouse_id_fkey(id, name, code)')
      .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!route) return fail(c, 'Ruta no encontrada', 404);

    const { data: stops } = await db.from('route_stops')
      .select('*, customer:customers(id, name, phone, address, email)')
      .eq('route_id', id).order('seq', { ascending: true });
    return ok(c, { ...route, stops: stops ?? [] });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST / — crear ruta { warehouse_id, driver_id, modality, route_date, notes, stops:[{customer_id, seq, lat, lng}] }
// Rellena lat/lng de las paradas desde la ubicación del cliente (opción A).
async function fillStopCoords(tenantId: string, rows: any[]): Promise<any[]> {
  const need = [...new Set(rows.filter(r => r.lat == null || r.lng == null).map(r => r.customer_id).filter(Boolean))];
  if (need.length === 0) return rows;
  const { data: cs } = await db.from('customers').select('id, lat, lng').eq('tenant_id', tenantId).in('id', need as string[]);
  const m = new Map((cs ?? []).map((c: any) => [c.id, c]));
  for (const r of rows) {
    if (r.customer_id && (r.lat == null || r.lng == null)) {
      const c = m.get(r.customer_id);
      if (c) { r.lat = r.lat ?? c.lat; r.lng = r.lng ?? c.lng; }
    }
  }
  return rows;
}

routing.post('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId   = c.get('userId');
    const b = await c.req.json();
    if (!b.warehouse_id) return fail(c, 'Falta el camión (warehouse_id)', 422);

    // Un camión solo puede tener UNA ruta abierta a la vez. La carga se guarda
    // por camión (warehouse_stock), así que dos rutas abiertas con el mismo
    // camión compartirían el stock. Hay que cerrar la anterior primero.
    const { data: openRoute } = await db.from('routes')
      .select('id, route_date')
      .eq('tenant_id', tenantId).eq('warehouse_id', b.warehouse_id).eq('status', 'open')
      .maybeSingle();
    if (openRoute) {
      return fail(c, 'Ese camión ya tiene una ruta abierta. Cerrá esa ruta antes de crear otra con el mismo camión.', 409);
    }

    /**
     * UN CHOFER, UNA RUTA ABIERTA.
     *
     * Toda la liquidación se atribuye por CHOFER: los abonos de crédito y los
     * gastos se buscan por `user_id = driver_id`. Con el mismo chofer en dos
     * rutas abiertas, sus abonos y sus gastos se cuentan en las dos y el
     * dinero de los demás no aparece en ninguna.
     *
     * Pasó el 1-dic-2026: la ruta de Quepos se abrió con el chofer de Parrita.
     * El cierre de Quepos salió con los ₡3.500 de Parrita, los ₡221.660 que
     * cobró el de Quepos no entraron en ningún cierre, y los ₡3.500 se
     * contaron dos veces. Nada avisó.
     *
     * Se bloquea en vez de avisar porque el resultado no es «aproximado»: es
     * plata atribuida a quien no la recibió, y se descubre días después.
     */
    if (b.driver_id) {
      const { data: otraDelChofer } = await db.from('routes')
        .select('id, route_date, warehouse_id')
        .eq('tenant_id', tenantId).eq('driver_id', b.driver_id).eq('status', 'open')
        .maybeSingle();
      if (otraDelChofer) {
        let dondeDice = '';
        if ((otraDelChofer as any).warehouse_id) {
          const { data: wh } = await db.from('warehouses')
            .select('name').eq('id', (otraDelChofer as any).warehouse_id).maybeSingle();
          if ((wh as any)?.name) dondeDice = ` (${(wh as any).name})`;
        }
        return fail(c,
          `Ese chofer ya tiene una ruta abierta del ${(otraDelChofer as any).route_date}${dondeDice}. `
          + 'Cerrala primero, o asigná otro chofer: los abonos y los gastos se liquidan por chofer, '
          + 'así que con dos rutas abiertas se cuentan en las dos y la plata del otro no aparece en ninguna.',
          409);
      }
    }

    const { data: route, error } = await db.from('routes').insert({
      tenant_id: tenantId,
      warehouse_id: b.warehouse_id,
      driver_id: b.driver_id ?? null,
      modality: ['autoventa', 'preventa', 'ambas'].includes(b.modality) ? b.modality : 'ambas',
      route_date: b.route_date ?? new Date().toISOString().slice(0, 10),
      notes: b.notes ?? null,
      created_by: userId ?? null,
    }).select().single();
    if (error) throw new Error(error.message);

    const stops = Array.isArray(b.stops) ? b.stops : [];
    if (stops.length > 0) {
      const rows = await fillStopCoords(tenantId, stops.map((s: any, i: number) => ({
        tenant_id: tenantId, route_id: route.id, customer_id: s.customer_id,
        seq: s.seq ?? i, lat: s.lat ?? null, lng: s.lng ?? null,
      })));
      const { error: se } = await db.from('route_stops').insert(rows);
      if (se) console.warn('[routing] stops insert:', se.message);
    }
    return ok(c, route, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PUT /:id/stops — reemplaza las paradas de la ruta
routing.put('/:id/stops', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const b = await c.req.json();
    const stops = Array.isArray(b.stops) ? b.stops : [];
    await db.from('route_stops').delete().eq('route_id', id).eq('tenant_id', tenantId);
    if (stops.length > 0) {
      const rows = await fillStopCoords(tenantId, stops.map((s: any, i: number) => ({
        tenant_id: tenantId, route_id: id, customer_id: s.customer_id,
        seq: s.seq ?? i, lat: s.lat ?? null, lng: s.lng ?? null,
      })));
      const { error } = await db.from('route_stops').insert(rows);
      if (error) throw new Error(error.message);
    }
    return ok(c, { ok: true, count: stops.length });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PATCH /stops/:id — actualizar estado/orden de una parada
routing.patch('/stops/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const b = await c.req.json();
    const patch: any = {};
    if (b.status !== undefined) patch.status = b.status;   // 'pending' | 'visited' | 'no_sale'
    if (b.reason !== undefined) patch.reason = b.reason;
    if (b.seq !== undefined)    patch.seq = b.seq;
    const { data, error } = await db.from('route_stops')
      .update(patch).eq('id', id).eq('tenant_id', tenantId).select().single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /:id/load — asignar carga al camión: mueve stock central → camión.
// body: { items: [{ product_id, quantity }] }
routing.post('/:id/load', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId   = c.get('userId');
    const { id } = c.req.param();
    const b = await c.req.json();
    const items: Array<{ product_id: string; quantity: number }> = (b.items ?? [])
      .filter((it: any) => it.product_id && Number(it.quantity) > 0)
      .map((it: any) => ({ product_id: it.product_id, quantity: Number(it.quantity) }));
    if (items.length === 0) return fail(c, 'Sin productos para cargar', 422);

    const { data: route } = await db.from('routes')
      .select('id, warehouse_id, status').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!route) return fail(c, 'Ruta no encontrada', 404);
    if ((route as any).status === 'closed') return fail(c, 'La ruta está cerrada', 409);

    const truckId = (route as any).warehouse_id;

    // Mover stock: descuenta del INVENTARIO DEL SISTEMA (products.stock_quantity)
    // y suma al camión (warehouse_stock). Productos de stock infinito no se descuentan.
    for (const it of items) {
      const { data: prod } = await db.from('products')
        .select('stock_quantity, tracks_stock').eq('id', it.product_id).eq('tenant_id', tenantId).maybeSingle();
      if (prod && (prod as any).tracks_stock !== false) {
        await db.from('products').update({
          stock_quantity: Math.max(0, Number((prod as any).stock_quantity ?? 0) - it.quantity),
          updated_at: new Date().toISOString(),
        }).eq('id', it.product_id);
      }
      const { data: tRow } = await db.from('warehouse_stock')
        .select('quantity').eq('warehouse_id', truckId).eq('product_id', it.product_id).maybeSingle();
      await db.from('warehouse_stock').upsert(
        { warehouse_id: truckId, product_id: it.product_id, quantity: Number(tRow?.quantity ?? 0) + it.quantity },
        { onConflict: 'warehouse_id,product_id' });
    }

    // Acumular lo cargado en routes.loaded_summary (para reconstruir sobrante).
    try {
      const { data: r } = await db.from('routes').select('loaded_summary').eq('id', id).maybeSingle();
      const acc: Record<string, number> = { ...((r as any)?.loaded_summary ?? {}) };
      for (const it of items) acc[it.product_id] = Number(acc[it.product_id] ?? 0) + it.quantity;
      await db.from('routes').update({ loaded_summary: acc }).eq('id', id).eq('tenant_id', tenantId);
    } catch { /* columna loaded_summary no existe todavía */ }

    void userId;
    return ok(c, { ok: true, loaded: items.length });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /:id/clear-load — BORRAR la carga del camión (devuelve TODO al inventario del
// sistema) sin cerrar la ruta. Para corregir una carga hecha por error.
routing.post('/:id/clear-load', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();

    const { data: route } = await db.from('routes')
      .select('id, warehouse_id, status').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!route) return fail(c, 'Ruta no encontrada', 404);
    if ((route as any).status === 'closed') return fail(c, 'La ruta está cerrada', 409);

    // Si ya hubo ventas en esta ruta, no se puede borrar la carga (el stock no cuadra).
    const { count: salesCount } = await db.from('invoices')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', tenantId).eq('route_id', id).neq('status', 'cancelled');
    if ((salesCount ?? 0) > 0) {
      return fail(c, 'No se puede borrar la carga: la ruta ya tiene ventas. Anulá las ventas o cerrá la ruta.', 409);
    }

    const truckId = (route as any).warehouse_id;
    const { data: stock } = await db.from('warehouse_stock')
      .select('product_id, quantity').eq('warehouse_id', truckId);
    const rows = (stock ?? []).filter((s: any) => Number(s.quantity) > 0);

    for (const it of rows as any[]) {
      const { data: prod } = await db.from('products')
        .select('stock_quantity, tracks_stock').eq('id', it.product_id).eq('tenant_id', tenantId).maybeSingle();
      if (prod && (prod as any).tracks_stock !== false) {
        await db.from('products').update({
          stock_quantity: Number((prod as any).stock_quantity ?? 0) + Number(it.quantity),
          updated_at: new Date().toISOString(),
        }).eq('id', it.product_id);
      }
      await db.from('warehouse_stock').upsert(
        { warehouse_id: truckId, product_id: it.product_id, quantity: 0 },
        { onConflict: 'warehouse_id,product_id' });
    }

    // La carga se borró: reiniciar el acumulado de cargado.
    try { await db.from('routes').update({ loaded_summary: {} }).eq('id', id).eq('tenant_id', tenantId); } catch { /* sin columna */ }

    return ok(c, { ok: true, returned_items: rows.length });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /:id/unload-product — baja UN producto del camión y lo devuelve al inventario.
 *
 * «Borrar carga» devuelve todo y solo sirve si la ruta no vendió nada. Para un
 * producto que subió por error, o que el chofer devuelve a media ruta, había que
 * borrar la carga entera y volver a armarla.
 *
 * body: { product_id, quantity? }  — sin cantidad, devuelve TODO lo que queda de
 * ese producto en el camión. Nunca devuelve más de lo que hay arriba.
 *
 * También se descuenta de `loaded_summary` (con qué se cargó): si no, al cerrar
 * la ruta esa mercadería aparecería como vendida o faltante.
 */
routing.post('/:id/unload-product', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const b = await c.req.json().catch(() => ({} as any));
    const productId = String(b?.product_id ?? '').trim();
    if (!productId) return fail(c, 'Indicá el producto a bajar del camión.', 422);

    const { data: route } = await db.from('routes')
      .select('id, warehouse_id, status').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!route) return fail(c, 'Ruta no encontrada', 404);
    if ((route as any).status === 'closed') return fail(c, 'La ruta está cerrada', 409);

    const truckId = (route as any).warehouse_id;
    const { data: fila } = await db.from('warehouse_stock')
      .select('quantity').eq('warehouse_id', truckId).eq('product_id', productId).maybeSingle();
    const enCamion = Number((fila as any)?.quantity ?? 0);
    if (enCamion <= 0) return fail(c, 'Ese producto ya no está en el camión.', 409);

    const pedida = Number(b?.quantity);
    const cantidad = Number.isFinite(pedida) && pedida > 0 ? Math.min(pedida, enCamion) : enCamion;

    const { data: prod } = await db.from('products')
      .select('name, stock_quantity, tracks_stock').eq('id', productId).eq('tenant_id', tenantId).maybeSingle();
    if (!prod) return fail(c, 'Producto no encontrado', 404);

    // Primero al inventario y después se baja del camión: si algo falla en medio,
    // es preferible que la mercadería aparezca de más en el sistema y no que
    // desaparezca de los dos lados.
    if ((prod as any).tracks_stock !== false) {
      const { error } = await db.from('products').update({
        stock_quantity: Number((prod as any).stock_quantity ?? 0) + cantidad,
        updated_at: new Date().toISOString(),
      }).eq('id', productId).eq('tenant_id', tenantId);
      if (error) throw new Error(error.message);
    }
    const { error: wErr } = await db.from('warehouse_stock').upsert(
      { warehouse_id: truckId, product_id: productId, quantity: Math.max(0, enCamion - cantidad) },
      { onConflict: 'warehouse_id,product_id' });
    if (wErr) throw new Error(wErr.message);

    try {
      const { data: r } = await db.from('routes').select('loaded_summary').eq('id', id).maybeSingle();
      const acc: Record<string, number> = { ...((r as any)?.loaded_summary ?? {}) };
      if (acc[productId] != null) {
        const queda = Number(acc[productId]) - cantidad;
        if (queda > 0) acc[productId] = queda; else delete acc[productId];
        await db.from('routes').update({ loaded_summary: acc }).eq('id', id).eq('tenant_id', tenantId);
      }
    } catch { /* columna loaded_summary no existe todavía */ }

    return ok(c, {
      ok: true,
      product_id: productId,
      product_name: (prod as any).name ?? 'Producto',
      devuelto: cantidad,
      queda_en_camion: Math.max(0, enCamion - cantidad),
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /:id/truck-stock — stock actual del camión de la ruta
routing.get('/:id/truck-stock', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const { data: route } = await db.from('routes')
      .select('warehouse_id').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!route) return fail(c, 'Ruta no encontrada', 404);
    const { data } = await db.from('warehouse_stock')
      .select('product_id, quantity, product:products!warehouse_stock_product_id_fkey(id, name, sku, unit_price, category_id, unit_type:unit_types(name, abbreviation))')
      .eq('warehouse_id', (route as any).warehouse_id);
    return ok(c, (data ?? []).filter((s: any) => Number(s.quantity) !== 0));
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /:id/load-history — CON QUÉ se cargó el camión, no lo que queda.
 *
 * El stock del camión solo muestra el saldo del momento: a media ruta, un
 * producto agotado simplemente no aparece, y no hay forma de saber si salió con
 * veinte y se vendieron todos o si nunca se cargó. Al cerrar la ruta y cuadrar
 * con el chofer esa diferencia es justamente lo que hay que revisar.
 *
 * Devuelve, por producto: cuánto se cargó, cuánto queda y la diferencia (lo que
 * salió del camión: vendido, entregado o faltante).
 */
routing.get('/:id/load-history', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();

    const { data: route } = await db.from('routes')
      .select('id, warehouse_id, route_date, status, loaded_summary')
      .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!route) return fail(c, 'Ruta no encontrada', 404);

    const cargado: Record<string, number> = ((route as any).loaded_summary ?? {}) as any;
    const ids = Object.keys(cargado);
    if (ids.length === 0) {
      return ok(c, { route_id: id, route_date: (route as any).route_date, items: [], sin_registro: true });
    }

    // Lo que queda HOY en el camión, para calcular la diferencia.
    const { data: enCamion } = await db.from('warehouse_stock')
      .select('product_id, quantity').eq('warehouse_id', (route as any).warehouse_id);
    const queda = new Map<string, number>(
      (enCamion ?? []).map((r: any) => [String(r.product_id), Number(r.quantity ?? 0)]));

    // Nombres. Se piden por tandas: una ruta puede llevar cientos de productos.
    const nombres = new Map<string, any>();
    for (let i = 0; i < ids.length; i += 200) {
      const { data: prods } = await db.from('products')
        .select('id, name, sku, unit_price').in('id', ids.slice(i, i + 200));
      for (const p of (prods ?? []) as any[]) nombres.set(String(p.id), p);
    }

    const items = ids.map(pid => {
      const p = nombres.get(pid) ?? {};
      const cant = Number(cargado[pid] ?? 0);
      const resto = Number(queda.get(pid) ?? 0);
      return {
        product_id: pid,
        // El producto pudo borrarse después de la carga: sin este respaldo la
        // fila aparecería en blanco y no se sabría qué se cargó.
        name: p.name ?? '(producto eliminado)',
        sku: p.sku ?? null,
        unit_price: Number(p.unit_price ?? 0),
        loaded: cant,
        remaining: resto,
        moved: Math.max(0, cant - resto),   // vendido, entregado o faltante
      };
    }).sort((a, b) => a.name.localeCompare(b.name));

    return ok(c, {
      route_id: id,
      route_date: (route as any).route_date,
      status: (route as any).status,
      items,
      total_loaded: items.reduce((s, x) => s + x.loaded, 0),
      total_remaining: items.reduce((s, x) => s + x.remaining, 0),
      total_value: items.reduce((s, x) => s + x.loaded * x.unit_price, 0),
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /:id/sale — AUTOVENTA: factura que descuenta del stock del CAMIÓN.
// Valida que no se venda más de lo cargado (bloqueante). Sin caja chica.
routing.post('/:id/sale', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId   = c.get('userId');
    const { id } = c.req.param();
    const b = await c.req.json();
    const items: any[] = Array.isArray(b.items) ? b.items : [];
    if (items.length === 0) return fail(c, 'Sin productos', 422);

    const { data: route } = await db.from('routes')
      .select('id, warehouse_id, status').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!route) return fail(c, 'Ruta no encontrada', 404);
    if ((route as any).status === 'closed') return fail(c, 'La ruta está cerrada', 409);
    const truckId = (route as any).warehouse_id;

    // Validar stock del camión (bloqueante).
    const pids = [...new Set(items.map(i => i.product_id))];
    const { data: stockRows } = await db.from('warehouse_stock')
      .select('product_id, quantity').eq('warehouse_id', truckId).in('product_id', pids);
    const stockMap = new Map((stockRows ?? []).map((s: any) => [s.product_id, Number(s.quantity)]));
    const { data: prods } = await db.from('products').select('id, name').in('id', pids);
    const nameMap = new Map((prods ?? []).map((p: any) => [p.id, p.name]));
    for (const it of items) {
      const avail = stockMap.get(it.product_id) ?? 0;
      if (Number(it.quantity) > avail) {
        return fail(c, `Sin stock en el camión de "${nameMap.get(it.product_id) ?? 'producto'}": cargado ${avail}, pedido ${it.quantity}`, 409);
      }
    }

    /**
     * VENTA QUE YA SE SINCRONIZÓ: se devuelve la que existe.
     *
     * La cola offline reintenta, y un reintento después de un éxito parcial
     * —la factura entró y la respuesta se perdió— dejaba la venta DOS veces:
     * cobrada dos veces, el camión descontado dos veces y el cierre con plata
     * que nadie recibió. El punto de venta ya se protegía así; la ruta no.
     */
    let sinColumnaOffline = false;
    if (b.offline_id) {
      const { data: yaEsta, error: eBusca } = await db.from('invoices')
        .select('*, invoice_items(*)')
        .eq('tenant_id', tenantId).eq('offline_id', String(b.offline_id))
        .maybeSingle();
      /* Migración 103 sin correr: se vende igual —vender importa más— pero sin
         la protección, y queda dicho para que se note. */
      if (eBusca && /offline_id/i.test(eBusca.message ?? '')) {
        sinColumnaOffline = true;
        console.warn('[ruta] falta la migración 103: sin protección contra ventas duplicadas');
      } else if (yaEsta) {
        return ok(c, { invoice_number: (yaEsta as any).invoice_number, already_synced: true });
      }
    }

    // Crear factura (route_id, sin caja chica) con consecutivo único.
    let inv: any = null, invErr: any = null;
    let finalNumber = await nextInvoiceNumber(tenantId);
    /**
     * EL NÚMERO DEL PAPEL QUE SE LLEVÓ EL CLIENTE.
     *
     * Una venta de ruta sin conexión imprime su tiquete en el momento. Si al
     * sincronizar el servidor le pone otro número, ese papel no se corresponde
     * con nada: no se puede buscar la factura por el número que el cliente
     * tiene en la mano. Si el número que trae está libre, se conserva.
     *
     * Solo cuando viene de una venta offline (`offline_id`): en una venta en
     * línea el servidor manda, para que nadie elija el número de su factura
     * desde afuera.
     */
    const propuesto = String(b.invoice_number ?? '').replace(/\D/g, '');
    if (b.offline_id && propuesto) {
      const { data: tomado } = await db.from('invoices')
        .select('id').eq('tenant_id', tenantId).eq('invoice_number', propuesto).maybeSingle();
      if (!tomado) finalNumber = propuesto;
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const res = await db.from('invoices').insert({
        tenant_id: tenantId,
        cash_session_id: null,
        route_id: id,
        ...(b.offline_id && !sinColumnaOffline ? { offline_id: String(b.offline_id) } : {}),
        invoice_number: finalNumber,
        subtotal: b.subtotal ?? 0,
        discount_amount: b.discount_amount ?? 0,
        tax_amount: b.tax_amount ?? 0,
        total: b.total ?? 0,
        payment_method: b.payment_method ?? 'cash',
        payments: (b.payments && b.payments.length > 1) ? b.payments : null,
        customer_name: b.customer_name ?? null,
        /**
         * QUIÉN REGISTRÓ LA VENTA, siempre.
         *
         * Estaba en nulo en TODAS las facturas de ruta —el cliente no lo
         * mandaba y nadie lo ponía—, así que el sistema no sabía quién había
         * vendido. Es lo que hizo invisible la mezcla de rutas del 1-dic:
         * Mauricio vendió toda la ruta de Quepos y la ruta decía Misael, y no
         * había un solo dato que lo contradijera.
         *
         * Se toma del token y no solo del cuerpo: el cuerpo lo arma el cliente
         * y puede venir vacío, pero quien llama siempre está autenticado.
         */
        cashier_id: b.cashier_id ?? userId ?? null,
        cashier_name: b.cashier_name ?? null,
        document_type: b.document_type ?? 'ticket',
        issued_at: b.issued_at ?? new Date().toISOString(),
      }).select().single();
      if (!res.error) { inv = res.data; break; }
      invErr = res.error;
      const isDup = (res.error as any)?.code === '23505' || /duplicate key/i.test(res.error.message ?? '');
      if (!isDup) break;
      finalNumber = await nextInvoiceNumber(tenantId, attempt + 1);
    }
    if (!inv) throw new Error(invErr?.message ?? 'No se pudo crear la factura');

    /**
     * LAS LÍNEAS, con su error revisado.
     *
     * `supabase-js` no lanza: devuelve el error adentro. Sin revisarlo, una
     * factura podía quedar SIN líneas y nadie se enteraba —y una factura sin
     * líneas rompe el cierre, porque el sobrante se calcula con lo vendido—.
     */
    const { error: eLineas } = await db.from('invoice_items').insert(items.map((it: any) => ({
      invoice_id: inv.id, product_id: it.product_id, quantity: it.quantity,
      unit_price: it.unit_price, discount_percent: it.discount_percent ?? 0,
      discount_amount: it.discount_amount ?? 0, subtotal: it.subtotal,
    })));
    if (eLineas) {
      /* La factura ya existe, así que no se deshace nada: se borra la factura
         vacía, que es peor que no tenerla —aparece en los reportes con su
         total y sin decir qué se vendió—. */
      await db.from('invoices').delete().eq('id', inv.id).eq('tenant_id', tenantId);
      throw new Error(`No se pudieron guardar las líneas de la venta: ${eLineas.message}`);
    }

    /**
     * DESCONTAR DEL CAMIÓN (no del global: el global ya bajó al cargar).
     *
     * Cada baja se revisa. Antes el error se descartaba: ese producto se
     * quedaba en el camión como si no se hubiera vendido, el cierre lo
     * contaba como sobrante y lo devolvía al inventario del sistema —mercadería
     * que ya se había vendido volvía a aparecer como disponible—.
     */
    const noDescontados: string[] = [];
    for (const it of items) {
      const cur = stockMap.get(it.product_id) ?? 0;
      const { error } = await db.from('warehouse_stock').upsert(
        { warehouse_id: truckId, product_id: it.product_id, quantity: cur - Number(it.quantity) },
        { onConflict: 'warehouse_id,product_id' });
      if (error) noDescontados.push(`${nameMap.get(it.product_id) ?? it.product_id}: ${error.message}`);
    }
    const avisoStock = noDescontados.length > 0
      ? `La venta se registró, pero NO se descontó del camión: ${noDescontados.slice(0, 3).join(' · ')}. `
        + 'Ajustá la carga antes de cerrar la ruta.'
      : null;
    if (avisoStock) console.error('[ruta venta] STOCK NO DESCONTADO:', noDescontados.join(' · '));

    if (b.stop_id) await db.from('route_stops').update({ status: 'visited' }).eq('id', b.stop_id).eq('tenant_id', tenantId);

    // Venta a CRÉDITO en ruta → cuenta por cobrar.
    let avisoCxC: string | null = null;
    if (b.payment_method === 'credit') {
      try {
        const due = new Date(); due.setDate(due.getDate() + 30);
        await createReceivable(tenantId, {
          customer_id: b.customer_id ?? null, customer_name: b.customer_name ?? null,
          invoice_id: inv.id, invoice_number: inv.invoice_number,
          total_amount: Number(inv.total ?? 0), due_date: due.toISOString().slice(0, 10),
          source: 'distribution',
        });
      } catch (e: any) {
        /* La venta YA está hecha —la mercadería salió del camión— así que no
           se puede deshacer acá. Pero callarlo es lo que dejaba créditos sin
           cuenta por cobrar: nadie los veía y nadie los cobraba. Viaja con la
           respuesta para que la pantalla lo diga. */
        console.error('[routing sale] CxC NO creada:', e?.message);
        avisoCxC = `La venta quedó registrada, pero NO se pudo crear la cuenta por cobrar: ${e?.message ?? 'error'}. `
          + 'Anotá el crédito y arreglalo desde Cuentas por cobrar → «créditos sin cuenta».';
      }
    }

    return ok(c, (avisoCxC || avisoStock)
      ? {
          ...(inv as any),
          ...(avisoCxC ? { aviso_cxc: avisoCxC } : {}),
          ...(avisoStock ? { stock_warning: avisoStock } : {}),
        }
      : inv, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /:id/order — PREVENTA: guarda un pedido a entregar (no descuenta stock).
routing.post('/:id/order', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const b = await c.req.json();
    const items: any[] = Array.isArray(b.items) ? b.items : [];
    if (items.length === 0) return fail(c, 'Sin productos', 422);

    // Total del pedido: si no viene, se calcula desde los ítems (no guardar 0).
    const itemsTotal = items.reduce((s: number, it: any) => s + Number(it.unit_price ?? 0) * Number(it.quantity ?? 0), 0);
    const orderTotal = Number(b.total) > 0 ? Number(b.total) : itemsTotal;
    const { data: order, error } = await db.from('route_orders').insert({
      tenant_id: tenantId, route_id: id,
      customer_id: b.customer_id ?? null, customer_name: b.customer_name ?? null,
      total: orderTotal, notes: b.notes ?? null,
    }).select().single();
    if (error) throw new Error(error.message);

    await db.from('route_order_items').insert(items.map((it: any) => ({
      order_id: order.id, product_id: it.product_id, quantity: it.quantity, unit_price: it.unit_price ?? 0,
    })));

    if (b.stop_id) await db.from('route_stops').update({ status: 'visited' }).eq('id', b.stop_id).eq('tenant_id', tenantId);
    return ok(c, order, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /:id/sales — facturas (ventas) de la ruta, para poder anularlas.
routing.get('/:id/sales', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const { data: invs } = await db.from('invoices')
      .select('id, invoice_number, total, status, payment_method, customer_name, issued_at, fe_clave, fe_nc_clave, items:invoice_items(product_id, quantity, unit_price)')
      .eq('tenant_id', tenantId).eq('route_id', id).order('issued_at', { ascending: false });
    const pids = [...new Set((invs ?? []).flatMap((i: any) => (i.items ?? []).map((it: any) => it.product_id)))];
    const nameMap = new Map<string, string>();
    if (pids.length > 0) {
      const { data: prods } = await db.from('products').select('id, name').in('id', pids as string[]);
      for (const p of prods ?? []) nameMap.set((p as any).id, (p as any).name);
    }
    const out = (invs ?? []).map((i: any) => ({
      ...i, items: (i.items ?? []).map((it: any) => ({ ...it, product_name: nameMap.get(it.product_id) ?? 'Producto' })),
    }));
    return ok(c, out);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /void-sale/:invoiceId — anula una factura de ruta y DEVUELVE el stock al camión.
routing.post('/void-sale/:invoiceId', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { invoiceId } = c.req.param();

    const { data: inv } = await db.from('invoices')
      .select('id, status, route_id, payment_method').eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);
    if ((inv as any).status === 'cancelled') return fail(c, 'La factura ya está anulada', 409);

    /**
     * EL CAMIÓN, SOLO SI LA RUTA SIGUE ABIERTA.
     *
     * Devolver al camión una venta de una ruta YA CERRADA dejaba mercadería
     * arriba de un camión que debería estar vacío: nadie la cargó, no figura
     * en lo cargado de ninguna ruta, y al día siguiente el repartidor la
     * puede vender. Es el origen de «aparecen cosas que no cargué» y de que
     * una ruta venda más de lo que llevaba.
     *
     * Con la ruta cerrada, esa mercadería está de vuelta en la bodega: ahí es
     * donde tiene que volver el stock.
     */
    let truckId: string | null = null;
    if ((inv as any).route_id) {
      const { data: route } = await db.from('routes')
        .select('warehouse_id, status').eq('id', (inv as any).route_id).eq('tenant_id', tenantId).maybeSingle();
      if ((route as any)?.status !== 'closed') truckId = (route as any)?.warehouse_id ?? null;
    }

    // Devolver el stock al camión. Si la venta no quedó ligada a una ruta con
    // camión (venta suelta, ruta sin bodega asignada), el stock se devuelve al
    // inventario general: antes no se devolvía a NINGÚN lado y la mercadería
    // anulada simplemente desaparecía del sistema.
    const { data: items } = await db.from('invoice_items')
      .select('product_id, quantity').eq('invoice_id', invoiceId);
    let restocked = 0;
    for (const it of (items ?? []) as any[]) {
      if (!it.product_id) continue;
      if (truckId) {
        const { data: row } = await db.from('warehouse_stock')
          .select('quantity').eq('warehouse_id', truckId).eq('product_id', it.product_id).maybeSingle();
        const up = await db.from('warehouse_stock').upsert(
          { warehouse_id: truckId, product_id: it.product_id, quantity: Number(row?.quantity ?? 0) + Number(it.quantity) },
          { onConflict: 'warehouse_id,product_id' });
        if (!up.error) restocked++;
        else console.warn('[void-sale] camión:', up.error.message);
        continue;
      }
      const { data: p } = await db.from('products')
        .select('stock_quantity, tracks_stock').eq('id', it.product_id).eq('tenant_id', tenantId).maybeSingle();
      if (!p || (p as any).tracks_stock === false) continue;
      const upd = await db.from('products').update({
        stock_quantity: Number((p as any).stock_quantity ?? 0) + Number(it.quantity),
        updated_at: new Date().toISOString(),
      }).eq('id', it.product_id).eq('tenant_id', tenantId);
      if (!upd.error) restocked++;
      else console.warn('[void-sale] inventario:', upd.error.message);
    }

    // Marcar anulada.
    await db.from('invoices').update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', invoiceId).eq('tenant_id', tenantId);

    // Si era a crédito, anular la cuenta por cobrar ligada Y sus abonos (soft).
    if ((inv as any).payment_method === 'credit') {
      const { data: ars } = await db.from('accounts_receivable')
        .select('id').eq('invoice_id', invoiceId).eq('tenant_id', tenantId);
      const arIds = ((ars ?? []) as any[]).map(r => r.id);
      if (arIds.length) {
        const v = await db.from('accounts_receivable_payments')
          .update({ voided_at: new Date().toISOString() })
          .in('receivable_id', arIds).eq('tenant_id', tenantId).is('voided_at', null);
        if (v.error && !/voided_at|column/.test(v.error.message ?? '')) console.warn('[void-sale] abonos:', v.error.message);
        await db.from('accounts_receivable')
          .update({ status: 'cancelled', updated_at: new Date().toISOString() })
          .in('id', arIds).eq('tenant_id', tenantId);
      }
    }

    return ok(c, { ok: true, returned_items: restocked, restock_target: truckId ? 'truck' : 'inventory' });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /:id/orders — lista de pedidos por entregar (preventa).
routing.get('/:id/orders', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const { data: orders } = await db.from('route_orders')
      .select('*, customer:customers(id, name, address, phone), items:route_order_items(product_id, quantity, unit_price)')
      .eq('route_id', id).eq('tenant_id', tenantId).order('created_at', { ascending: true });
    // Nombres de producto
    const pids = [...new Set((orders ?? []).flatMap((o: any) => (o.items ?? []).map((it: any) => it.product_id)))];
    const nameMap = new Map<string, string>();
    if (pids.length > 0) {
      const { data: prods } = await db.from('products').select('id, name').in('id', pids as string[]);
      for (const p of prods ?? []) nameMap.set((p as any).id, (p as any).name);
    }
    const out = (orders ?? []).map((o: any) => ({
      ...o, items: (o.items ?? []).map((it: any) => ({ ...it, product_name: nameMap.get(it.product_id) ?? 'Producto' })),
    }));
    return ok(c, out);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /order/:orderId/deliver — entregar pedido: registra el método de pago,
// genera la factura (route_id, sin caja chica), descuenta el stock del camión y
// devuelve la factura para imprimirla.
// body: { payment_method?: 'cash'|'card'|'sinpe', issued_at? }
routing.post('/order/:orderId/deliver', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { orderId } = c.req.param();
    const b = await c.req.json().catch(() => ({}));
    const mixedPayments = Array.isArray(b.payments) && b.payments.length > 1 ? b.payments : null;
    const paymentMethod = mixedPayments ? 'mixed' : (b.payment_method ?? 'cash');

    // Cargar el pedido + items + datos de la ruta.
    const { data: order } = await db.from('route_orders')
      .select('*, items:route_order_items(product_id, quantity, unit_price)')
      .eq('id', orderId).eq('tenant_id', tenantId).maybeSingle();
    if (!order) return fail(c, 'Pedido no encontrado', 404);
    if ((order as any).status === 'delivered') return fail(c, 'El pedido ya fue entregado', 409);

    const routeId = (order as any).route_id;
    const { data: route } = await db.from('routes')
      .select('warehouse_id').eq('id', routeId).eq('tenant_id', tenantId).maybeSingle();
    const truckId = (route as any)?.warehouse_id ?? null;

    const items: any[] = (order as any).items ?? [];
    const subtotal = items.reduce((s, it) => s + Number(it.unit_price) * Number(it.quantity), 0);
    // Total del pedido; si viene en 0/vacío, se recalcula desde los ítems (evita
    // facturas en ₡0 cuando el pedido se guardó sin total).
    const orderTotal = Number((order as any).total ?? 0);
    const total = orderTotal > 0 ? orderTotal : subtotal;

    // Crear factura con consecutivo único.
    let inv: any = null, invErr: any = null;
    let finalNumber = await nextInvoiceNumber(tenantId);
    for (let attempt = 0; attempt < 8; attempt++) {
      const res = await db.from('invoices').insert({
        tenant_id: tenantId,
        cash_session_id: null,
        route_id: routeId,
        invoice_number: finalNumber,
        subtotal,
        discount_amount: 0,
        tax_amount: 0,
        total,
        payment_method: paymentMethod,
        payments: mixedPayments,
        customer_name: (order as any).customer_name ?? null,
        /* Quién la entregó. Mismo motivo que en la autoventa. */
        cashier_id: b.cashier_id ?? c.get('userId') ?? null,
        cashier_name: b.cashier_name ?? null,
        document_type: b.document_type ?? 'ticket',
        issued_at: b.issued_at ?? new Date().toISOString(),
      }).select().single();
      if (!res.error) { inv = res.data; break; }
      invErr = res.error;
      const isDup = (res.error as any)?.code === '23505' || /duplicate key/i.test(res.error.message ?? '');
      if (!isDup) break;
      finalNumber = await nextInvoiceNumber(tenantId, attempt + 1);
    }
    if (!inv) throw new Error(invErr?.message ?? 'No se pudo crear la factura');

    if (items.length > 0) {
      await db.from('invoice_items').insert(items.map((it: any) => ({
        invoice_id: inv.id, product_id: it.product_id, quantity: it.quantity,
        unit_price: it.unit_price, discount_percent: 0, discount_amount: 0,
        subtotal: Number(it.unit_price) * Number(it.quantity),
      })));
    }

    // Descontar del stock del camión (si la ruta tiene camión).
    if (truckId) {
      const pids = items.map((it: any) => it.product_id);
      const { data: stockRows } = await db.from('warehouse_stock')
        .select('product_id, quantity').eq('warehouse_id', truckId).in('product_id', pids);
      const stockMap = new Map((stockRows ?? []).map((s: any) => [s.product_id, Number(s.quantity)]));
      for (const it of items) {
        const cur = stockMap.get(it.product_id) ?? 0;
        await db.from('warehouse_stock').upsert(
          { warehouse_id: truckId, product_id: it.product_id, quantity: cur - Number(it.quantity) },
          { onConflict: 'warehouse_id,product_id' });
      }
    }

    // Marcar entregado + método de pago (resiliente si falta la columna).
    const upd = await db.from('route_orders')
      .update({ status: 'delivered', delivered_at: new Date().toISOString(), payment_method: paymentMethod })
      .eq('id', orderId).eq('tenant_id', tenantId);
    if (upd.error) {
      await db.from('route_orders')
        .update({ status: 'delivered', delivered_at: new Date().toISOString() })
        .eq('id', orderId).eq('tenant_id', tenantId);
    }

    // Entrega a CRÉDITO → cuenta por cobrar.
    let avisoCxC: string | null = null;
    if (paymentMethod === 'credit') {
      try {
        const due = new Date(); due.setDate(due.getDate() + 30);
        await createReceivable(tenantId, {
          customer_id: (order as any).customer_id ?? null,
          customer_name: (order as any).customer_name ?? null,
          invoice_id: inv.id, invoice_number: inv.invoice_number,
          total_amount: Number(inv.total ?? 0), due_date: due.toISOString().slice(0, 10),
          source: 'distribution',
        });
      } catch (e: any) {
        console.error('[routing deliver] CxC NO creada:', e?.message);
        avisoCxC = `La entrega quedó registrada, pero NO se pudo crear la cuenta por cobrar: ${e?.message ?? 'error'}. `
          + 'Anotá el crédito y arreglalo desde Cuentas por cobrar → «créditos sin cuenta».';
      }
    }

    return ok(c, avisoCxC ? { ...(inv as any), aviso_cxc: avisoCxC } : inv);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /:id/close — corte del día: devuelve el sobrante del camión a la central
// y genera el resumen (ventas, anulaciones). Sin caja chica.
/**
 * Deja escrito en el historial que una devolución de ruta entró al inventario.
 *
 * Nunca interrumpe el cierre: que falle el registro no puede impedir que la
 * mercadería vuelva, pero sin el registro nadie puede auditar después qué
 * volvió de cuál camión.
 */
async function anotarDevolucion(
  tenantId: string, userId: string | null | undefined, productId: string,
  cantidad: number, antes: number, camion?: string, reconstruido = false,
) {
  try {
    await insertarAjustes([{
      tenant_id: tenantId, product_id: productId, user_id: userId ?? null,
      type: 'increase', quantity: cantidad,
      stock_before: antes, stock_after: antes + cantidad,
      source: 'route',
      reason: `Sobrante de ruta${camion ? ` · ${camion}` : ''}`,
      notes: reconstruido
        ? 'Devolución calculada de lo cargado menos lo vendido: el camión figuraba vacío'
        : 'Devolución al cerrar la ruta',
    }]);
  } catch (e: any) { console.warn('[ruta] no se pudo anotar la devolución:', e?.message); }
}

/**
 * LO VENDIDO POR PRODUCTO en una ruta, leído por TANDAS.
 *
 * Una sola consulta con todos los ids de factura adentro se pasa del largo que
 * aguanta la URL: en una ruta de trescientas ventas la consulta falla, `sold`
 * queda vacío y el cierre concluye que NO se vendió nada. Como el sobrante se
 * reconstruye de «cargado − vendido», eso devuelve al inventario la carga
 * COMPLETA de un camión que vendió todo el día. Es inventario inventado, y es
 * el mismo síntoma que ya se había reportado.
 *
 * Por eso devuelve `completo: false` cuando alguna tanda falla: con datos a
 * medias no se reconstruye nada. Más vale un cierre que dice «no pude calcular
 * el sobrante» que uno que suma mercadería que se vendió.
 */
async function vendidoPorProducto(
  invoiceIds: string[],
): Promise<{ sold: Record<string, number>; completo: boolean }> {
  const sold: Record<string, number> = {};
  for (let i = 0; i < invoiceIds.length; i += 200) {
    const { data, error } = await db.from('invoice_items')
      .select('product_id, quantity').in('invoice_id', invoiceIds.slice(i, i + 200));
    if (error) {
      console.error('[ruta] no se pudo leer lo vendido:', error.message);
      return { sold, completo: false };
    }
    for (const l of ((data ?? []) as any[])) {
      sold[l.product_id] = Number(sold[l.product_id] ?? 0) + Number(l.quantity ?? 0);
    }
  }
  return { sold, completo: true };
}

routing.post('/:id/close', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId   = c.get('userId');
    const { id } = c.req.param();

    const { data: route } = await db.from('routes')
      .select('id, warehouse_id, status, route_date, driver_id').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!route) return fail(c, 'Ruta no encontrada', 404);
    if ((route as any).status === 'closed') return fail(c, 'La ruta ya está cerrada', 409);

    /**
     * ── SE CIERRA PRIMERO, SE DEVUELVE DESPUÉS ──────────────────────────────
     *
     * Antes el orden era al revés: se leía el estado, se devolvía el sobrante
     * al inventario, se armaba el resumen —ventas, abonos, gastos: varios
     * segundos— y recién al final se marcaba «cerrada».
     *
     * En esos segundos el guardado de arriba no protege nada: dos cierres a
     * la vez —el repartidor que toca dos veces porque la señal va lenta, o la
     * cola offline reintentando— pasaban LOS DOS, y los dos sumaban el
     * sobrante al inventario central. De ahí el inventario duplicado.
     *
     * Y peor: el segundo encontraba el camión ya vacío, así que reconstruía
     * el sobrante de «lo cargado menos lo vendido» e imprimía como devuelto
     * algo que ya había vuelto. De ahí las partes de la carga que aparecen y
     * no deberían.
     *
     * Ahora la ruta se marca cerrada ANTES de tocar nada, con la condición de
     * que siga abierta. La base decide quién gana: el que no actualiza
     * ninguna fila se va con un 409 sin haber movido un solo producto.
     */
    const { data: tomada } = await db.from('routes')
      .update({ status: 'closed', closed_at: new Date().toISOString() })
      .eq('id', id).eq('tenant_id', tenantId).eq('status', 'open')
      .select('id');
    if (!tomada || (tomada as any[]).length === 0) {
      return fail(c, 'La ruta ya está cerrada (o se está cerrando en este momento).', 409);
    }

    const truckId = (route as any).warehouse_id;
    // El nombre del camión, para que el resumen diga de qué ruta es.
    let nombreCamion: string | undefined;
    if (truckId) {
      const { data: wh } = await db.from('warehouses').select('name').eq('id', truckId).maybeSingle();
      nombreCamion = (wh as any)?.name ?? undefined;
    }

    // 1) Devolver el sobrante del camión al INVENTARIO DEL SISTEMA (products.stock_quantity).
    let returnedItems: Array<{ product_id: string; quantity: number }> = [];
    const returnedDetail: Array<{ name: string; quantity: number }> = [];
    /* Sin camión no hay sobrante que devolver. Preguntar por
       `warehouse_id = null` no devuelve «nada»: devuelve lo que tenga el
       almacén nulo, que no es de esta ruta. */
    if (truckId) {
      const { data: stock } = await db.from('warehouse_stock')
        .select('product_id, quantity').eq('warehouse_id', truckId);
      returnedItems = (stock ?? []).filter((s: any) => Number(s.quantity) > 0)
        .map((s: any) => ({ product_id: s.product_id, quantity: Number(s.quantity) }));

      for (const it of returnedItems) {
        const { data: prod } = await db.from('products')
          .select('name, stock_quantity, tracks_stock').eq('id', it.product_id).eq('tenant_id', tenantId).maybeSingle();
        if (prod && (prod as any).tracks_stock !== false) {
          const antes = Number((prod as any).stock_quantity ?? 0);
          await db.from('products').update({
            stock_quantity: antes + it.quantity,
            updated_at: new Date().toISOString(),
          }).eq('id', it.product_id);
          /* El rastro: sin esta línea nadie puede reconstruir después de dónde
             salió una existencia, ni probar que el sobrante volvió. Las
             compras ya lo hacían; el cierre de ruta no dejaba nada. */
          await anotarDevolucion(tenantId, userId, it.product_id, it.quantity, antes, nombreCamion, false);
        }
        returnedDetail.push({ name: (prod as any)?.name ?? 'Producto', quantity: it.quantity });
        await db.from('warehouse_stock').upsert(
          { warehouse_id: truckId, product_id: it.product_id, quantity: 0 },
          { onConflict: 'warehouse_id,product_id' });
      }
    }
    void userId;

    // 2) Resumen de ventas/anulaciones + desglose por método.
    const { data: invs } = await db.from('invoices')
      .select('total, status, payment_method, payments').eq('tenant_id', tenantId).eq('route_id', id);
    const sales = (invs ?? []).filter((i: any) => i.status !== 'cancelled');
    const voids = (invs ?? []).filter((i: any) => i.status === 'cancelled');
    const salesTotal = sales.reduce((s: number, i: any) => s + Number(i.total ?? 0), 0);
    const byMethod = { cash: 0, card: 0, sinpe: 0, credit: 0 };
    const addMethod = (m: string, amt: number) => {
      if (m === 'card' || m === 'sinpe' || m === 'credit') byMethod[m] += amt;
      else byMethod.cash += amt;
    };
    for (const i of sales) {
      // Se reparte SIEMPRE que haya reparto guardado: antes solo se miraba
      // cuando `payment_method` decía «mixed», y una mixta cobrada desde el
      // punto de venta viene marcada con el medio dominante.
      for (const p of repartoDeFactura(i)) addMethod(p.method, p.amount);
    }

    // El camión aparece VACÍO pero se había cargado: el stock del camión se
    // perdió (carga hecha por traslado, corrección manual, migración vieja). En
    // vez de imprimir "sin sobrante" —que es afirmar algo falso— se reconstruye
    // con lo cargado menos lo vendido y se avisa de dónde salió el dato.
    let returnedSource: 'truck' | 'reconstructed' | 'none' =
      returnedDetail.length > 0 ? 'truck' : 'none';
    /** Algo del sobrante no se pudo calcular: tiene que salir en el resumen. */
    let avisoSobrante: string | null = null;
    if (returnedDetail.length === 0) {
      const { data: rr } = await db.from('routes')
        .select('loaded_summary').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
      const loaded: Record<string, number> = ((rr as any)?.loaded_summary ?? {});
      if (Object.keys(loaded).length > 0) {
        const ids = sales.map((i: any) => i.id);
        const { sold, completo } = await vendidoPorProducto(ids);
        /* Sin saber qué se vendió, «cargado − vendido» es «cargado»: se
           devolvería al inventario la carga completa del día. Mejor decir que
           no se pudo calcular. */
        if (!completo) {
          console.error(`[ruta ${id}] sobrante NO reconstruido: no se pudo leer lo vendido.`);
          avisoSobrante = 'No se pudo calcular el sobrante (falló la lectura de lo vendido). '
            + 'La ruta quedó cerrada; revisá el camión y ajustá el inventario a mano si hacía falta.';
        }
        const pend = !completo ? [] : Object.keys(loaded)
          .map(pid => ({ pid, qty: Number(loaded[pid]) - Number(sold[pid] ?? 0) }))
          .filter(x => x.qty > 0.0001);
        if (pend.length > 0) {
          const { data: prods } = await db.from('products')
            .select('id, name, stock_quantity, tracks_stock').in('id', pend.map(x => x.pid));
          const names = new Map((prods ?? []).map((p: any) => [String(p.id), p.name]));
          const info = new Map((prods ?? []).map((p: any) => [String(p.id), p]));
          for (const x of pend) {
            const cant = Math.round(x.qty * 1000) / 1000;
            /**
             * Y SE DEVUELVE DE VERDAD, no solo en el papel.
             *
             * Esto antes se imprimía en el tiquete como devuelto y nunca se
             * sumaba al inventario: el cierre decía «volvieron 40» y el
             * inventario no recibía nada. Es la queja de «no está tirando el
             * inventario».
             *
             * Se puede hacer sin miedo a duplicar porque el cierre ahora lo
             * gana uno solo (ver arriba): si llegamos acá, esa mercadería no
             * volvió por ningún otro lado.
             */
            const p: any = info.get(x.pid);
            if (p && p.tracks_stock !== false) {
              const antes = Number(p.stock_quantity ?? 0);
              await db.from('products').update({
                stock_quantity: antes + cant, updated_at: new Date().toISOString(),
              }).eq('id', x.pid).eq('tenant_id', tenantId);
              await anotarDevolucion(tenantId, userId, x.pid, cant, antes, nombreCamion, true);
            }
            returnedDetail.push({ name: names.get(x.pid) ?? 'Producto', quantity: cant });
          }
          returnedSource = 'reconstructed';
          console.warn(`[ruta ${id}] el camión estaba vacío en warehouse_stock: `
            + `sobrante reconstruido de lo cargado (${pend.length} producto/s).`);
        }
      }
    }

    returnedDetail.sort((a, b) => a.name.localeCompare(b.name, 'es'));

    // 2b) Abonos de CxC cobrados por el repartidor ese día (efectivo/tarjeta/SINPE
    //     por aparte + detalle de quién abonó) y gastos del día del repartidor.
    const driverId = (route as any).driver_id ?? null;
    const routeDate = (route as any).route_date;
    // Ventana del cierre: desde la medianoche de Costa Rica (UTC-6) del día de la
    // ruta hasta AHORA (el momento del cierre). Antes usaba el día en UTC, así que
    // lo cobrado/gastado en la tarde-noche de CR (18:00–23:59 = 00:00–05:59 UTC del
    // día siguiente) quedaba FUERA de la ventana → faltaban abonos/gastos.
    const windowEnd   = new Date().toISOString();
    const windowStart = `${routeDate}T06:00:00.000Z`; // 00:00 CR = 06:00 UTC
    /* El detalle de los abonos sale de `abonosDeRuta`, que es la misma que usa
       la reimpresión: si cada una lo armara por su cuenta, el papel del cierre
       y el reimpreso terminarían diciendo cosas distintas del mismo día. */
    /* El id de la ruta: con él los abonos se buscan por SU RUTA y la ventana
       queda solo para los viejos. */
    const abonosRuta = await abonosDeRuta(tenantId, driverId, routeDate, windowEnd, id);
    const abonos = abonosRuta
      ? { ...abonosRuta.by_method, total: abonosRuta.total }
      : { cash: 0, card: 0, sinpe: 0, total: 0 };
    /**
     * ¿ESTE CHOFER TIENE OTRA RUTA EL MISMO DÍA?
     *
     * Si la tiene, sus abonos y sus gastos están repartidos entre las dos por
     * la ventana de tiempo, y es muy probable que una de las dos rutas la
     * manejara otra persona —el caso de Quepos el 1-dic—. El papel lo dice:
     * un cierre con ₡0 de gastos puede ser «no gastó» o «la plata está en la
     * otra ruta», y son dos cosas muy distintas para quien liquida.
     *
     * Las rutas nuevas ya no pueden quedar así (se bloquea al crearlas), pero
     * las que ya existen sí, y se siguen cerrando.
     */
    let avisoChoferRepetido: string | null = null;
    if (driverId) {
      const { data: otras } = await db.from('routes')
        .select('id, warehouse_id')
        .eq('tenant_id', tenantId).eq('driver_id', driverId).eq('route_date', routeDate)
        .neq('id', id);
      if ((otras ?? []).length > 0) {
        avisoChoferRepetido = `ATENCION: este chofer tiene ${(otras ?? []).length} ruta(s) mas del mismo dia. `
          + 'Los abonos y los gastos pueden estar en la otra. Revisa a quien se le asigno cada ruta.';
      }
    }

    /**
     * ¿LO VENDIÓ EL CHOFER ASIGNADO?
     *
     * Es la comprobación que faltaba, y la única que detecta una ruta mezclada
     * sin que nadie lo sospeche: se compara quién registró las facturas contra
     * el chofer al que está asignada la ruta. Si no coinciden, la liquidación
     * entera está mirando a la persona equivocada —sus abonos, sus gastos— y
     * hasta hoy nada lo decía.
     *
     * Solo sirve de hoy en adelante: las facturas viejas tienen el cajero en
     * nulo, porque nunca se guardó. Las que no lo traen no cuentan como
     * desacuerdo; «no sé quién vendió» no es «vendió otro».
     */
    let avisoOtroVendedor: string | null = null;
    if (driverId) {
      const { data: facturas } = await db.from('invoices')
        .select('cashier_id').eq('tenant_id', tenantId).eq('route_id', id);
      const ajenas = (facturas ?? [])
        .filter((i: any) => i.cashier_id && String(i.cashier_id) !== String(driverId));
      if (ajenas.length > 0) {
        const quienes = [...new Set(ajenas.map((i: any) => String(i.cashier_id)))];
        const { data: us } = await db.from('users')
          .select('id, full_name, email').in('id', quienes);
        const nombres = (us ?? []).map((u: any) => u.full_name || u.email).join(', ');
        avisoOtroVendedor = `ATENCION: ${ajenas.length} de ${(facturas ?? []).length} facturas las registro `
          + `${nombres || 'otro usuario'}, no el chofer asignado. `
          + 'Si esta ruta la hizo esa persona, los abonos y los gastos del cierre son de la persona equivocada.';
      }
    }

    /* Los gastos, con la misma función que usa la reimpresión. */
    const gastos = await gastosDeRuta(tenantId, driverId, routeDate, windowEnd, id)
      .catch((e) => {
        /* No se callan: un cierre que dice «gastos ₡0» cuando no se pudieron
           leer es un papel que miente, y es el que se firma. */
        console.error(`[ruta ${id}] no se pudieron leer los gastos:`, e);
        return null;
      });
    const gastosTotal = gastos?.total ?? 0;
    const gastosList = gastos?.list ?? [];

    /**
     * LO QUE EL CHOFER TRAE ≠ LO QUE VENDIÓ.
     *
     * Una venta a crédito no trae un cinco: la mercadería salió del camión y
     * el cliente paga después. El cierre mostraba «Total vendido» —crédito
     * incluido— y es contra ese número que se le cuadraba la plata al
     * chofer, así que el crédito le aparecía como un faltante que no existe
     * (o, si alguien lo contaba del otro lado, como un sobrante).
     *
     * Ahora van dos números distintos y con nombre propio:
     *  · `cobrado`: efectivo + tarjeta + SINPE. Es lo único que se le cuadra.
     *  · `credito`: lo que quedó por cobrar. Se muestra porque hay que saberlo
     *    —alguien tiene que ir a cobrarlo— pero NO entra en la suma del cierre.
     */
    const cobrado = Math.round((byMethod.cash + byMethod.card + byMethod.sinpe) * 100) / 100;

    const summary = {
      route_id: id,
      sales_count: sales.length,
      sales_total: salesTotal,
      /** Lo que de verdad se cobró en la ruta. El crédito NO está acá. */
      cobrado,
      /** Lo que quedó a crédito: queda como cuenta por cobrar, no como plata. */
      credito: Math.round(byMethod.credit * 100) / 100,
      voids_count: voids.length,
      returned_items: returnedDetail.length,
      returned: returnedDetail,
      // De dónde salió el sobrante: del camión, reconstruido, o de verdad no hubo.
      returned_source: returnedSource,
      by_method: byMethod,
      // Abonos de CxC del día (repartidor) y gastos del día.
      ar_payments: abonosRuta ?? {
        by_method: { cash: 0, card: 0, sinpe: 0 },
        total: 0, list: [], saldadas: [], saldadas_count: 0,
      },
      expenses: { total: gastosTotal, list: gastosList },
      /*
       * QUÉ RUTA ES ESTE CIERRE.
       *
       * El camión y la fecha iban vacíos en el resumen guardado: el nombre lo
       * ponía la pantalla al imprimir. Alcanzó para que, con tres rutas
       * abiertas el mismo día, se imprimiera un cierre sin decir de cuál era
       * —o peor, el de otra—. Yendo adentro del resumen, el tiquete, la
       * reimpresión y el correo lo dicen siempre, los arme quien los arme.
       */
      truck: nombreCamion,
      route_date: (route as any).route_date,
      /** Lo que no se pudo calcular, dicho. Null cuando todo salió bien. */
      aviso: [
        avisoSobrante,
        /* Y si los gastos no se pudieron leer, el papel lo dice en vez de
           imprimir «gastos ₡0», que es una afirmación distinta. */
        gastos === null ? 'No se pudieron leer los gastos del día: el cierre va SIN ellos.' : null,
        avisoChoferRepetido,
        avisoOtroVendedor,
        /**
         * Que el número salió de una DEDUCCIÓN, dicho.
         *
         * Con la ruta marcada en el abono y en el gasto, el cierre los
         * encuentra exactos. Lo que viene de la ventana por chofer y hora es
         * una deducción, y una deducción y un dato exacto no valen lo mismo
         * cuando se le cuadra la plata a una persona. Son las filas de antes
         * de la migración 164, así que esto se va apagando solo.
         */
        (abonosRuta?.porVentana || gastos?.porVentana)
          ? 'Parte de los abonos/gastos se encontro por hora y chofer (registros anteriores): revisalos.'
          : null,
      ].filter(Boolean).join(' · ') || null,
    };

    // 3) GUARDAR el resumen para poder reimprimirlo luego. La ruta ya quedó
    //    cerrada arriba, antes de mover inventario.
    /* Sin try/catch: supabase-js NO lanza, devuelve el error adentro. El
       `catch` vacío que había acá no se ejecutaba nunca —el resumen
       simplemente no se guardaba y nadie se enteraba—. */
    const guardado = await db.from('routes')
      .update({ close_summary: summary }).eq('id', id).eq('tenant_id', tenantId);
    if (guardado.error) {
      /* El cierre ya está hecho y la plata cuadrada: no se cae por esto, pero
         sin el resumen guardado la reimpresión tendrá que recalcular. */
      console.error('[ruta] no se pudo guardar el resumen del cierre:', guardado.error.message);
    }

    return ok(c, summary);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * LOS ABONOS DE UNA RUTA, con su factura y qué pasó con la cuenta.
 *
 * Vive acá y no dentro del cierre porque la REIMPRESIÓN también la necesita:
 * un cierre guardado hace semanas no tiene el detalle que el papel muestra
 * hoy, y si el recálculo lo hiciera por su cuenta los dos papeles terminarían
 * diciendo cosas distintas del mismo día.
 */
/**
 * LA VENTANA DE TIEMPO DE UNA RUTA.
 *
 * Qué abonos y qué gastos son «de esta ruta». Estaba escrita dos veces —una en
 * el cierre y otra en los abonos— como «desde la medianoche de Costa Rica hasta
 * AHORA», y eso dejaba dos agujeros que se veían en los datos de verdad:
 *
 *  1. **Lo registrado DESPUÉS de cerrar no aparecía nunca.** El chofer cierra
 *     la ruta, se acuerda del recibo de la gasolina y lo anota: la ventana ya
 *     había terminado en el instante del cierre, y la reimpresión usa el
 *     resumen guardado, así que ese gasto no sale en ningún papel. Pasó el
 *     30-nov: ₡26.200 de combustible anotados 52 minutos después del cierre,
 *     y el cierre de esa ruta dice «gastos ₡0».
 *  2. **Dos rutas del mismo chofer el mismo día se pisaban.** La ventana era
 *     del DÍA, así que al cerrar la segunda se volvían a contar los abonos y
 *     los gastos de la primera.
 *
 * La regla ahora:
 *  · **Desde** el cierre anterior de ese chofer, o la medianoche del día de la
 *    ruta si no hubo —lo que sea más tarde—. Eso separa dos rutas del día.
 *  · **Hasta** el final del día de la ruta, con seis horas de gracia para el
 *    chofer que anota de madrugada lo del día anterior. Acotado y no «ahora»,
 *    porque si no, reimprimir la liquidación de la semana pasada le metería
 *    los gastos de toda la semana.
 */
export async function ventanaDeRuta(
  tenantId: string, driverId: string | null | undefined, routeDate: string,
  /** Tope extra (el instante del cierre). Se respeta si es anterior al tope del día. */
  tope?: string,
  /**
   * La ruta de la que estamos calculando la ventana. HAY QUE PASARLA.
   *
   * El cierre marca la ruta como cerrada ANTES de calcular nada (para que dos
   * cierres simultáneos no se pisen), así que al buscar «el cierre anterior de
   * este chofer» la propia ruta ya aparece con su `closed_at` puesto. Sin
   * excluirla, la ventana arrancaba en el instante del cierre y terminaba en el
   * instante del cierre: ancho cero, y el cierre salía con ₡0 de abonos y ₡0
   * de gastos aunque el chofer hubiera cobrado toda la tarde.
   *
   * Pasó de verdad: la ruta de Parrita del 1-dic cerró con ₡0 cuando el chofer
   * había registrado ₡107.340 y un gasto de ₡11.000 dos minutos antes.
   */
  excluirRuta?: string,
): Promise<{ desde: string; hasta: string }> {
  /* 00:00 CR = 06:00 UTC. Costa Rica es UTC−6 todo el año, sin horario de
     verano, así que la conversión es una resta fija y no hace falta una
     biblioteca de zonas. */
  const medianoche = `${routeDate}T06:00:00.000Z`;
  const finDelDia = new Date(new Date(medianoche).getTime() + 30 * 60 * 60 * 1000).toISOString();

  let desde = medianoche;
  if (driverId) {
    /* El cierre anterior de ESTE chofer dentro del día. Lo que ya se liquidó en
       la ruta de la mañana no se vuelve a liquidar en la de la tarde. */
    let q = db.from('routes')
      .select('closed_at')
      .eq('tenant_id', tenantId).eq('driver_id', driverId)
      .not('closed_at', 'is', null)
      .gte('closed_at', medianoche).lte('closed_at', finDelDia);
    if (excluirRuta) q = q.neq('id', excluirRuta);
    const { data: previas } = await q
      .order('closed_at', { ascending: false }).limit(1);
    const ultimo = (previas ?? [])[0]?.closed_at;
    if (ultimo && new Date(ultimo).getTime() > new Date(desde).getTime()) {
      desde = new Date(ultimo).toISOString();
    }
  }

  const topes = [finDelDia, tope].filter(Boolean) as string[];
  const hasta = topes.reduce((min, t) =>
    new Date(t).getTime() < new Date(min).getTime() ? t : min, finDelDia);

  return { desde, hasta: new Date(hasta).toISOString() };
}

/**
 * LOS GASTOS DE UNA RUTA.
 *
 * Vive acá y no dentro del cierre por lo mismo que `abonosDeRuta`: el cierre y
 * la reimpresión tienen que decir lo mismo del mismo día, y si cada uno los
 * busca por su cuenta terminan diciendo cosas distintas. Era justo lo que
 * pasaba: el cierre los calculaba y la reimpresión los leía del resumen
 * guardado, así que un gasto anotado después de cerrar no salía nunca.
 */
export async function gastosDeRuta(
  tenantId: string, driverId: string | null | undefined, routeDate: string,
  tope?: string,
  /** La ruta de la que son los gastos. Es lo que de verdad los identifica. */
  routeId?: string,
): Promise<{
  total: number;
  list: Array<{ description: string; amount: number; payment_method?: string }>;
  /** `true` = alguno se encontró ADIVINANDO por chofer y hora, no por su ruta. */
  porVentana: boolean;
}> {
  /**
   * PRIMERO LOS QUE DICEN SU RUTA.
   *
   * Desde la migración 164 el gasto se marca con su ruta al registrarlo. Esos
   * son exactos: no importa a quién esté asignada la ruta, ni cuántas rutas
   * tenga el chofer ese día, ni si el gasto se anotó después de cerrar.
   */
  const list: Array<{ description: string; amount: number; payment_method?: string }> = [];
  const vistos = new Set<string>();
  let porVentana = false;
  let hayColumnaRuta = true;

  const mapear = (g: any) => ({
    description: g.description ?? 'Gasto',
    amount: Number(g.amount ?? 0),
    payment_method: g.payment_method ?? undefined,
  });

  if (routeId) {
    const { data, error } = await db.from('expenses')
      .select('id, amount, description, payment_method')
      .eq('tenant_id', tenantId).eq('route_id', routeId)
      .order('created_at', { ascending: true });
    if (error && /route_id/.test(error.message ?? '')) {
      /* Migración 164 sin correr: se cae a la ventana, como antes. */
      hayColumnaRuta = false;
    } else if (error) {
      throw new Error(`No se pudieron leer los gastos de la ruta: ${error.message}`);
    } else {
      for (const g of data ?? []) { vistos.add(String(g.id)); list.push(mapear(g)); }
    }
  }

  /**
   * DESPUÉS, LA VENTANA — pero solo para los que NO traen ruta.
   *
   * Son los gastos de antes de la migración, y los de un negocio que todavía
   * no la corrió. Se siguen trayendo para no perderlos, y se marca que el dato
   * salió de una deducción: el papel lo dice, porque un número deducido y uno
   * exacto no valen lo mismo cuando se le cuadra la plata a una persona.
   */
  if (driverId) {
    const { desde, hasta } = await ventanaDeRuta(tenantId, driverId, routeDate, tope, routeId);
    let q = db.from('expenses')
      .select('id, amount, description, payment_method')
      .eq('tenant_id', tenantId).eq('user_id', driverId)
      .gte('created_at', desde).lte('created_at', hasta);
    if (hayColumnaRuta) q = q.is('route_id', null);
    const { data, error } = await q.order('created_at', { ascending: true });
    /* Un error de lectura NO se convierte en «no hubo gastos»: devolver cero
       sería afirmar algo que no se sabe, y es la plata del chofer. */
    if (error) throw new Error(`No se pudieron leer los gastos: ${error.message}`);
    for (const g of data ?? []) {
      if (vistos.has(String(g.id))) continue;
      porVentana = true;
      list.push(mapear(g));
    }
  }

  return {
    total: Math.round(list.reduce((s, g) => s + g.amount, 0) * 100) / 100,
    list,
    porVentana,
  };
}

export async function abonosDeRuta(
  tenantId: string, driverId: string | null | undefined, routeDate: string,
  hasta?: string,
  /**
   * La ruta de la que son los abonos.
   *
   * Hace dos cosas: busca los abonos que la traen marcada (exactos) y excluye
   * esta ruta al calcular la ventana, para que su propio cierre no la deje en
   * ancho cero.
   */
  routeId?: string,
): Promise<{
  by_method: { cash: number; card: number; sinpe: number };
  total: number;
  list: Array<{ customer: string; amount: number; method: string; invoice: string | null; saldada: boolean; saldo: number }>;
  saldadas: Array<{ customer: string; invoice: string | null; total: number }>;
  saldadas_count: number;
  porVentana: boolean;
} | null> {
  /**
   * PRIMERO LOS QUE DICEN SU RUTA, igual que los gastos.
   *
   * Desde la migración 164 el abono se marca con su ruta al cobrarlo. Esos son
   * exactos; los viejos se siguen buscando por la ventana del chofer y queda
   * dicho que el número salió de una deducción.
   */
  const { desde, hasta: fin } = await ventanaDeRuta(tenantId, driverId, routeDate, hasta, routeId);
  let hayColumnaRuta = true;
  let porVentana = false;
  const vistos = new Set<string>();

  const abonos = { cash: 0, card: 0, sinpe: 0, total: 0 };
  const list: any[] = [];
  const saldadas: any[] = [];

  const cuenta = 'receivable:accounts_receivable(id, customer_name, invoice_number, status, total_amount, paid_amount)';

  /** Una lectura, con respaldo si falta la columna `voided_at` (migración 63). */
  const leer = async (porRuta: boolean): Promise<any> => {
    const campos = (conVoided: boolean) =>
      `id, amount, method, ${conVoided ? 'voided_at, ' : ''}${cuenta}`;
    const armar = (conVoided: boolean) => {
      let q = db.from('accounts_receivable_payments')
        .select(campos(conVoided))
        .eq('tenant_id', tenantId);
      if (porRuta) return q.eq('route_id', routeId!);
      q = q.eq('user_id', driverId!).gte('created_at', desde).lte('created_at', fin);
      /* Los que ya traen ruta NO se vuelven a traer por la ventana: saldrían
         dos veces y el total del cierre quedaría al doble. */
      if (hayColumnaRuta) q = q.is('route_id', null);
      return q;
    };
    let r: any = await armar(true);
    if (r.error && /voided_at/.test(r.error.message ?? '')) r = await armar(false);
    return r;
  };

  const filas: any[] = [];

  /* 1) Los abonos que DICEN ser de esta ruta. Exactos. */
  if (routeId) {
    const r = await leer(true);
    if (r.error && /route_id/.test(r.error.message ?? '')) {
      hayColumnaRuta = false;   // migración 164 sin correr
    } else if (r.error) {
      return null;
    } else {
      for (const p of (r.data ?? []) as any[]) { vistos.add(String(p.id)); filas.push(p); }
    }
  }

  /* 2) Los viejos, por la ventana del chofer. Deducidos, y se dice. */
  if (driverId) {
    const r = await leer(false);
    if (r.error) return null;
    for (const p of (r.data ?? []) as any[]) {
      if (vistos.has(String(p.id))) continue;
      porVentana = true;
      filas.push(p);
    }
  }

  const yaSaldada = new Set<string>();
  for (const p of filas) {
    if (p.voided_at) continue;   // los abonos ANULADOS no cuentan en el cierre
    const m = (p.method ?? 'cash') as 'cash' | 'card' | 'sinpe';
    const amt = Number(p.amount ?? 0);
    if (m === 'card' || m === 'sinpe') abonos[m] += amt; else abonos.cash += amt;
    abonos.total += amt;

    const r = p.receivable ?? {};
    const saldo = Math.max(0, Number(r.total_amount ?? 0) - Number(r.paid_amount ?? 0));
    /* «Saldada» = la cuenta está en cero HOY y recibió un abono en esta ruta.
       No se mira el saldo al instante exacto del abono: si otro pago la
       terminó de cerrar, igual quedó cerrada, y lo que el encargado necesita
       saber es cuáles ya no hay que volver a cobrar. */
    const saldada = String(r.status ?? '') === 'paid' || saldo < 0.005;

    list.push({
      customer: r.customer_name ?? r.invoice_number ?? 'Cliente',
      amount: amt, method: m,
      invoice: r.invoice_number ?? null, saldada, saldo,
    });

    /* Una cuenta con dos abonos en la misma ruta aparece UNA vez: si no, el
       conteo diría dos cuentas cerradas donde hay una. */
    const idCuenta = String(r.id ?? r.invoice_number ?? r.customer_name ?? '');
    if (saldada && idCuenta && !yaSaldada.has(idCuenta)) {
      yaSaldada.add(idCuenta);
      saldadas.push({
        customer: r.customer_name ?? 'Cliente',
        invoice: r.invoice_number ?? null,
        total: Number(r.total_amount ?? 0),
      });
    }
  }

  return {
    by_method: { cash: abonos.cash, card: abonos.card, sinpe: abonos.sinpe },
    total: abonos.total, list, saldadas, saldadas_count: saldadas.length,
    /** `true` = alguno se encontró ADIVINANDO por chofer y hora. */
    porVentana,
  };
}

// GET /:id/close-summary — resumen de una ruta cerrada, para REIMPRIMIR el cierre.
// Usa el resumen guardado; si no existe, recalcula ventas por método (sin el
// detalle de sobrante, que ya volvió al inventario al cerrar).
routing.get('/:id/close-summary', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();

    /**
     * `?recalcular=1` — REIMPRIMIR EL CIERRE AL DÍA.
     *
     * Por omisión la reimpresión repite EXACTAMENTE lo que se guardó al
     * cerrar, y eso está bien: un papel de liquidación que cambia de números
     * cada vez que se imprime no sirve para cuadrarle a nadie.
     *
     * Pero el resumen guardado es una foto del día: los cierres viejos no
     * tienen el detalle que el papel muestra ahora —la factura de cada abono,
     * cuáles cuentas quedaron saldadas—, y volver a imprimirlos sacaba el
     * mismo papel incompleto. Con esto se vuelve a calcular con los datos de
     * hoy, y el papel lo DICE, para que nadie confunda los dos documentos.
     */
    const recalcular = ['1', 'true', 'si'].includes(
      String(c.req.query('recalcular') ?? '').toLowerCase());

    const { data: route } = await db.from('routes')
      .select('id, route_date, driver_id, close_summary, loaded_summary, warehouse:warehouses!routes_warehouse_id_fkey(name)')
      .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!route) return fail(c, 'Ruta no encontrada', 404);

    const truck = (route as any).warehouse?.name;
    const stored = (route as any).close_summary;

    /**
     * Cuándo se recalculan los abonos:
     *  · si lo pidieron con `?recalcular=1`;
     *  · o si lo guardado es de ANTES del detalle (no trae `saldadas`), que es
     *    justo el caso que hacía salir el papel incompleto una y otra vez.
     * Si el recálculo falla, se usa lo guardado: una reimpresión sin abonos
     * sería peor que una con el detalle viejo.
     */
    const guardadoViejo = !!stored?.ar_payments && stored.ar_payments.saldadas === undefined;
    let abonosRecalculados: any = null;
    if (recalcular || guardadoViejo) {
      /* Y acá también: la ruta ya está cerrada, así que su propio `closed_at`
         volvería a dejar la ventana en cero al reimprimir. */
      abonosRecalculados = await abonosDeRuta(
        tenantId, (route as any).driver_id, String((route as any).route_date ?? ''),
        undefined, id).catch(() => null);
    }
    const abonosParaImprimir = abonosRecalculados ?? stored?.ar_payments;

    /**
     * LOS GASTOS SE VUELVEN A CALCULAR SIEMPRE EN LA REIMPRESIÓN.
     *
     * Los abonos se recalculaban solo a pedido; los gastos no se recalculaban
     * nunca —se leían del resumen guardado—. Eso hacía que un gasto anotado
     * después de cerrar la ruta no saliera en NINGÚN papel, ni en el cierre ni
     * en la reimpresión. En producción: ₡26.200 de combustible anotados 52
     * minutos después del cierre, invisibles para siempre.
     *
     * Ahora se recalculan con la ventana acotada al día de la ruta, así que
     * reimprimir una liquidación vieja no le mete los gastos de esta semana.
     * Si el recálculo falla se usa lo guardado: un papel con el detalle viejo
     * es mejor que uno sin gastos.
     */
    const gastosRecalculados = await gastosDeRuta(
      tenantId, (route as any).driver_id, String((route as any).route_date ?? ''),
      undefined, id,
    ).catch(() => null);
    const gastosParaImprimir = gastosRecalculados ?? stored?.expenses;
    /* Si aparecieron gastos que el cierre original no tenía, el papel lo dice:
       dos liquidaciones del mismo día con números distintos y sin explicación
       es peor que no haber reimprimido. */
    const gastosCambiaron = !!gastosRecalculados
      && Math.abs(Number(gastosRecalculados.total ?? 0) - Number(stored?.expenses?.total ?? 0)) > 0.005;

    // Recomputar ventas por método desde las facturas (siempre disponibles).
    const { data: invs } = await db.from('invoices')
      .select('id, total, status, payment_method, payments').eq('tenant_id', tenantId).eq('route_id', id);
    const sales = (invs ?? []).filter((i: any) => i.status !== 'cancelled');
    const voids = (invs ?? []).filter((i: any) => i.status === 'cancelled');
    const byMethod = { cash: 0, card: 0, sinpe: 0, credit: 0 };
    for (const i of sales) {
      for (const p of repartoDeFactura(i)) {
        const m = p.method as 'cash' | 'card' | 'sinpe' | 'credit';
        if (m === 'card' || m === 'sinpe' || m === 'credit') byMethod[m] += p.amount;
        else byMethod.cash += p.amount;
      }
    }

    // Sobrante: 1) el guardado en close_summary; 2) lo que HAY hoy en el camión
    // (si la ruta sigue abierta); 3) reconstruir cargado − vendido.
    let returned: Array<{ name: string; quantity: number }> = stored?.returned ?? [];
    let returnedSource: string = returned.length > 0 ? 'stored' : 'none';

    if (returned.length === 0) {
      const { data: rw } = await db.from('routes')
        .select('warehouse_id, status').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
      if ((rw as any)?.status !== 'closed' && (rw as any)?.warehouse_id) {
        const { data: stock } = await db.from('warehouse_stock')
          .select('product_id, quantity').eq('warehouse_id', (rw as any).warehouse_id);
        const conStock = (stock ?? []).filter((x: any) => Number(x.quantity) > 0);
        if (conStock.length > 0) {
          const { data: prods } = await db.from('products')
            .select('id, name').in('id', conStock.map((x: any) => x.product_id));
          const names = new Map((prods ?? []).map((p: any) => [String(p.id), p.name]));
          returned = conStock.map((x: any) => ({
            name: names.get(String(x.product_id)) ?? 'Producto',
            quantity: Number(x.quantity),
          }));
          returnedSource = 'truck';
        }
      }
    }
    if (returned.length === 0) {
      const loaded: Record<string, number> = (route as any).loaded_summary ?? {};
      if (Object.keys(loaded).length > 0) {
        returnedSource = 'reconstructed';
        // Vendido por producto (facturas no anuladas de la ruta).
        /* Por tandas, igual que en el cierre: con los ids de trescientas
           ventas en una sola consulta, falla y el papel diría que volvió la
           carga completa de un camión que vendió todo el día. */
        const { sold, completo } = await vendidoPorProducto(sales.map((i: any) => i.id));
        const leftoverIds = !completo ? [] : Object.keys(loaded)
          .filter(pid => Number(loaded[pid]) - Number(sold[pid] ?? 0) > 0.0001);
        if (!completo) returnedSource = 'none';
        const nameMap = new Map<string, string>();
        if (leftoverIds.length > 0) {
          const { data: prods } = await db.from('products').select('id, name').in('id', leftoverIds);
          for (const p of prods ?? []) nameMap.set((p as any).id, (p as any).name);
        }
        returned = leftoverIds.map(pid => ({
          name: nameMap.get(pid) ?? 'Producto',
          quantity: Math.round((Number(loaded[pid]) - Number(sold[pid] ?? 0)) * 1000) / 1000,
        }));
      }
    }
    returned = [...returned].sort((a, b) => String(a.name).localeCompare(String(b.name), 'es'));

    return ok(c, {
      route_id: id, truck, route_date: (route as any).route_date,
      returned_source: returnedSource,
      sales_count: stored?.sales_count ?? sales.length,
      sales_total: stored?.sales_total ?? sales.reduce((s: number, i: any) => s + Number(i.total ?? 0), 0),
      voids_count: stored?.voids_count ?? voids.length,
      returned_items: returned.length,
      returned,
      by_method: stored?.by_method ?? byMethod,
      /* La reimpresión tiene que decir lo mismo que el original. Los cierres
         viejos no guardaron `cobrado`, así que se calcula de los métodos: el
         crédito nunca entra. */
      /* `Number(... ) || 0` porque un `by_method` viejo puede no traer todas
         las llaves: `undefined * 100` es NaN, y un cierre reimpreso con
         «₡NaN» en lo cobrado es peor que uno sin el dato. */
      cobrado: stored?.cobrado ?? (() => {
        const bm: any = stored?.by_method ?? byMethod;
        return Math.round(((Number(bm.cash) || 0) + (Number(bm.card) || 0) + (Number(bm.sinpe) || 0)) * 100) / 100;
      })(),
      credito: stored?.credito ?? Math.round((Number((stored?.by_method ?? byMethod).credit) || 0) * 100) / 100,
      // Abonos de CxC y gastos del día (del resumen guardado al cerrar).
      ar_payments: abonosParaImprimir,
      expenses: gastosParaImprimir,
      /* El papel dice si fue recalculado: dos liquidaciones del mismo día con
         números distintos y sin explicación es peor que no reimprimir. */
      /* También cuando lo que cambió fueron los GASTOS: el encargado tiene
         que saber que este papel no dice lo mismo que el que ya firmó. */
      recalculado: !!abonosRecalculados || gastosCambiaron,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

export default routing;
