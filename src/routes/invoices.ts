import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';
import { descontarVenta, devolverVenta } from '../services/ventaStock.js';
import { endOfDay } from '../utils/dateRange.js';
import { createReceivable } from './accountsReceivable.js';
import { acumularPorVenta } from './puntos.js';
import { snapshotItemCosts } from '../services/recipeConsumption.js';

const invoices = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

// CartItem from frontend has extra fields (product, promo) — accept any object with product_id
const ItemSchema = z.object({
  // product_id NULL = producto rápido/ad-hoc (no está en el catálogo). En ese caso
  // el nombre viaja en product_name.
  product_id:       z.string().uuid().nullable().optional(),
  product_name:     z.string().optional().nullable(),
  quantity:         z.number().positive(),
  unit_price:       z.number().nonnegative(),
  discount_percent: z.number().nonnegative().optional().default(0),
  discount_amount:  z.number().nonnegative().optional().default(0),
  subtotal:         z.number().nonnegative(),
  /**
   * Cambios hechos al kit EN ESTA VENTA: «en vez de la galleta de chocolate
   * salió la de vainilla». No modifican la receta del kit; solo dicen qué
   * bajar del inventario y qué devolver si la factura se anula.
   */
  kit_substitutions: z.array(z.object({
    from: z.string().uuid(),
    to: z.string().uuid(),
    /** Para poder mostrarlo después sin volver a consultar el catálogo. */
    from_name: z.string().optional().nullable(),
    to_name: z.string().optional().nullable(),
  })).optional().nullable(),
}).passthrough(); // ignore extra fields like 'product', 'promo'

const InvoiceSchema = z.object({
  cash_session_id:  z.string().uuid(),
  customer_id:      z.string().uuid().optional().nullable(),
  invoice_number:   z.string().optional().nullable(), // auto-generated if absent
  /** Id local de una venta hecha sin conexión: evita subirla dos veces. */
  offline_id:       z.string().max(64).optional().nullable(),
  customer_name:    z.string().optional().nullable(),
  customer_email:   z.string().optional().nullable(),
  customer_phone:   z.string().optional().nullable(),
  subtotal:         z.number().nonnegative(),
  discount_amount:  z.number().nonnegative().optional().default(0),
  discount_percent: z.number().nonnegative().optional().default(0),
  tax_percent:      z.number().nonnegative().optional().default(13),
  tax_amount:       z.number().nonnegative().default(0),
  total:            z.number().nonnegative(),
  payment_method:   z.enum(['cash', 'card', 'sinpe', 'check', 'transfer', 'third_party', 'digital', 'other', 'credit']).default('cash'),
  /** Tipo de documento fiscal. */
  document_type:    z.enum(['ticket', 'tiquete_electronico', 'factura_electronica']).optional().default('ticket'),
  // Multimoneda: moneda del pago en efectivo y tipo de cambio (₡ por $1).
  currency:         z.enum(['CRC', 'USD']).optional().default('CRC'),
  exchange_rate:    z.number().positive().optional().nullable(),
  change_currency:  z.enum(['CRC', 'USD']).optional().nullable(),
  status:           z.enum(['draft', 'completed', 'cancelled']).default('completed'),
  // Delivery: la venta NO se suma al cierre de caja; se contabiliza aparte. Se le
  // puede restar una comisión (%) para saber el neto recibido.
  is_delivery:              z.boolean().optional().default(false),
  delivery_commission_pct:  z.number().nonnegative().max(100).optional().default(0),
  delivery_net:             z.number().optional().nullable(),
  delivery_platform:        z.string().optional().nullable(),
  /** Reparto propio: quién lo llevó y a qué zona. El COBRO va como línea. */
  delivery_person:          z.string().max(120).optional().nullable(),
  delivery_zone:            z.string().max(120).optional().nullable(),
  notes:            z.string().optional().nullable(),
  issued_at:        z.string().optional().nullable(),
  amount_received:  z.number().optional().nullable(),
  change_amount:    z.number().optional().nullable(),
  voucher_number:   z.string().optional().nullable(),
  /** Cajero activo (kiosk mode). Si llega, sobreescribe el user del JWT. */
  cashier_id:       z.string().uuid().optional().nullable(),
  cashier_name:     z.string().optional().nullable(),
  /** Pagos mixtos: array de splits. Si llega, payment_method queda como el
   *  dominante y la columna `payments` se llena con el array completo. */
  payments:         z.array(z.object({
                      method: z.enum(['cash', 'card', 'sinpe']),
                      amount: z.number().positive(),
                      voucher_number: z.string().optional().nullable(),
                    })).optional().nullable(),
  items:            z.array(ItemSchema).min(1),
});

// Genera el próximo número de factura ÚNICO por tenant: consecutivo simple
// 000001, 000002, ... — el mismo para ventas online y offline. Toma el MAYOR
// número de secuencia ya usado por el tenant (los dígitos finales de cualquier
// formato) y le suma 1. `attemptOffset` permite reintentar ante colisión.
export async function nextInvoiceNumber(tenantId: string, attemptOffset = 0, floor = 0): Promise<string> {
  /**
   * EL MÁXIMO SE BUSCA EN DOS VENTANAS CHICAS, NO EN TODA LA TABLA.
   *
   * ── Qué hacía antes ────────────────────────────────────────────────────
   * Bajaba TODAS las facturas del negocio, de mil en mil, para quedarse con
   * un número. Eso corre en CADA COBRO, así que el precio de vender crecía
   * con el historial y no paraba nunca. Medido en producción: un negocio con
   * 972 facturas pagaba 0,5 s por venta; uno con 16.065 pagaba SIETE SEGUNDOS,
   * con el cliente esperando en la caja. Un mostrador que factura cien veces
   * al día iba a terminar inservible solo por haber vendido mucho.
   *
   * ── Por qué dos consultas y no una ─────────────────────────────────────
   * `invoice_number` es TEXTO, así que ordenarlo no da el mayor número:
   * '972' va después de '1000' alfabéticamente. Entonces se miran dos lados
   * baratos, en paralelo, y se toma el mayor de los dos:
   *
   *   · las últimas por FECHA — donde está el consecutivo en uso; y
   *   · las mayores por TEXTO — que rescata los números largos (seis dígitos
   *     con ceros, numeraciones migradas) que la ventana por fecha no ve.
   *
   * ── Y si aun así se queda corto ────────────────────────────────────────
   * No se rompe nada: la columna tiene índice único por negocio y el insert
   * de abajo ya reintenta hasta ocho veces subiendo el número. Esto es una
   * APUESTA rápida; el reintento es la garantía.
   */
  const VENTANA = 500;
  const leer = async (q: any): Promise<number> => {
    const { data, error } = await q;
    if (error) return 0;
    let max = 0;
    for (const r of (data ?? []) as any[]) {
      const s = String(r.invoice_number ?? '').trim();
      if (/^\d{1,10}$/.test(s)) max = Math.max(max, parseInt(s, 10));
    }
    return max;
  };

  const [porFecha, porTexto] = await Promise.all([
    leer(db.from('invoices').select('invoice_number').eq('tenant_id', tenantId)
      .order('created_at', { ascending: false }).limit(VENTANA)),
    leer(db.from('invoices').select('invoice_number').eq('tenant_id', tenantId)
      .order('invoice_number', { ascending: false }).limit(VENTANA)),
  ]);

  const maxSeq = Math.max(porFecha, porTexto);
  // `floor` = consecutivo inicial configurado en Datos de FE (numeración migrada):
  // el próximo número nunca es menor que ese piso.
  return String(Math.max(maxSeq + 1, floor) + attemptOffset).padStart(6, '0');
}

/**
 * El mayor consecutivo ya usado, sin el formateo.
 *
 * Existe para poder ARRANCAR la búsqueda al principio del cobro y recogerla
 * más abajo: así viaja en paralelo con la comprobación de doble cobro y la de
 * la caja, en vez de esperar su turno. Es el mismo criterio que
 * `nextInvoiceNumber`, que la usa.
 */
export async function maxConsecutivo(tenantId: string): Promise<number> {
  const n = await nextInvoiceNumber(tenantId, 0, 0);
  return parseInt(n, 10) - 1;
}

/** Piso de consecutivo migrado: el MAYOR de los "Próx. …" configurados en
 *  Datos de FE (se comparte un solo contador entre corriente y electrónico). */
export async function consecutivoFloor(tenantId: string): Promise<number> {
  try {
    const { data } = await db.from('settings').select('config')
      .eq('tenant_id', tenantId).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: any = (data as any)?.config ?? {};
    const nums = [cfg.consecutivo_factura, cfg.consecutivo_tiquete, cfg.consecutivo_nc]
      .map(v => parseInt(String(v ?? '').replace(/\D/g, ''), 10))
      .filter(n => Number.isFinite(n) && n > 0);
    return nums.length ? Math.max(...nums) : 0;
  } catch { return 0; }
}

invoices.get('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const from  = c.req.query('from');
    const to    = endOfDay(c.req.query('to'));
    const cashSessionId = c.req.query('cash_session_id');
    const page  = Number(c.req.query('page') ?? 1);
    const limit = Number(c.req.query('limit') ?? 50);

    let query = db.from('invoices').select('*', { count: 'exact' })
      .eq('tenant_id', tenantId)
      .order('issued_at', { ascending: false });

    // Filtro por sesión de caja (usado por el cierre de caja). Cuando viene,
    // devolvemos TODAS las facturas de la sesión sin paginar.
    if (cashSessionId) {
      query = query.eq('cash_session_id', cashSessionId);
    } else {
      query = query.range((page - 1) * limit, page * limit - 1);
    }
    if (from) query = query.gte('issued_at', from);
    if (to)   query = query.lte('issued_at', to);

    const { data, error, count } = await query;
    if (error) throw new Error(error.message);
    return ok(c, { invoices: data, total: count, page, limit });
  } catch (err: any) { return fail(c, err.message, 500); }
});

invoices.get('/next-number', async (c) => {
  try {
    const tid = c.get('tenantId');
    const num = await nextInvoiceNumber(tid, 0, await consecutivoFloor(tid));
    return ok(c, { invoice_number: num });
  } catch (err: any) { return fail(c, err.message, 500); }
});

invoices.get('/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const { data, error } = await db.from('invoices').select('*, invoice_items(*)')
      .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw new Error(typeof error === 'string' ? error : (error as any).message || JSON.stringify(error));
    if (!data) return fail(c, 'Factura no encontrada', 404);

    // Hidratar nombre del producto en cada item y exponer también como `items`
    // (el frontend de reimpresión espera `items[].product_name`).
    const rawItems = (data as any).invoice_items ?? [];
    const productIds = Array.from(new Set(rawItems.map((it: any) => it.product_id).filter(Boolean)));
    let nameById = new Map<string, string>();
    if (productIds.length > 0) {
      const { data: prods } = await db.from('products')
        .select('id, name').in('id', productIds);
      for (const p of (prods ?? []) as any[]) nameById.set(p.id, p.name);
    }
    const items = rawItems.map((it: any) => ({
      ...it,
      product_name: it.product_name ?? nameById.get(it.product_id) ?? 'Producto',
    }));

    return ok(c, { ...data, items, invoice_items: items });
  } catch (err: any) { return fail(c, err.message, 500); }
});

invoices.post('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const callerUserId = c.get('userId');
    const raw = await c.req.json();
    const parsed = InvoiceSchema.safeParse(raw);
    if (!parsed.success) return fail(c, parsed.error.message, 422);

    const { items, invoice_number, ...invoiceData } = parsed.data;

    /**
     * EL CONSECUTIVO SE VA BUSCANDO MIENTRAS SE HACE LO DEMÁS.
     *
     * Estas dos consultas no dependen de nada de lo que viene abajo, así que
     * arrancan YA y se recogen cuando hagan falta. Antes esperaban su turno
     * detrás de la comprobación de doble cobro y la de la caja, y un cobro era
     * una fila de viajes a la base, cada uno esperando al anterior.
     *
     * No llevan `await` acá a propósito. El `catch` vacío es para que, si
     * fallan, no revienten como «unhandled rejection» antes de que alguien las
     * mire: abajo se vuelven a esperar y ahí sí se maneja el error.
     */
    const pFloor = consecutivoFloor(tenantId);
    const pMaxSeq = maxConsecutivo(tenantId);
    pFloor.catch(() => {}); pMaxSeq.catch(() => {});

    /**
     * ¿Esta venta offline ya se subió?
     *
     * El aparato reintenta cuando no le llega respuesta, y una llamada puede
     * haber entrado igual (se cortó la señal justo después, venció el tiempo de
     * espera). Sin esta comprobación se crea una SEGUNDA factura: la venta
     * queda cobrada dos veces, el inventario se descuenta de nuevo y el cierre
     * muestra plata que nadie recibió. Se devuelve la que ya existe.
     */
    let sinColumnaOffline = false;
    if (invoiceData.offline_id) {
      const { data: yaEsta, error: eBusca } = await db.from('invoices')
        .select('*, invoice_items(*)')
        .eq('tenant_id', tenantId)
        .eq('offline_id', invoiceData.offline_id)
        .maybeSingle();
      // Migración 103 sin correr: la columna no existe todavía. Se factura igual
      // —cobrar es más importante— pero SIN la protección contra el doble cobro,
      // y queda dicho en el registro para que se note.
      if (eBusca && /offline_id/i.test(eBusca.message ?? '')) {
        sinColumnaOffline = true;
        console.warn('[facturas] falta la migración 103: sin protección contra facturas duplicadas');
      } else if (yaEsta) {
        return ok(c, { ...(yaEsta as any), already_synced: true });
      }
    }
    if (sinColumnaOffline) delete (invoiceData as any).offline_id;

    /**
     * DOBLE COBRO: la misma venta entrando dos veces en segundos.
     *
     * ── Por qué acá y no solo en el botón ──────────────────────────────────
     * El botón de cobrar ya tiene candado, pero eso vive en el navegador: no
     * cubre una tablet con la versión vieja, ni un toque que llega por dos vías
     * (el dedo y el evento de teclado), ni una petición que el navegador
     * reintenta solo. Los duplicados encontrados en la base son de 1 a 10
     * segundos: seis tiquetes idénticos en catorce segundos no los hace nadie a
     * propósito.
     *
     * Ventana corta —8 segundos— y comparación EXACTA: misma caja, mismo total,
     * mismo método, mismo cliente y las mismas líneas. Dos ventas iguales de
     * verdad (una soda vendiendo el mismo combo) tardan más que eso en armarse,
     * y si aun así cayeran adentro, el cajero ve el aviso y puede volver a
     * cobrar; en cambio un doble cobro que pasa NO lo ve nadie hasta el cierre.
     */
    {
      const desde = new Date(Date.now() - 8_000).toISOString();
      const { data: recientes } = await db.from('invoices')
        .select('id, invoice_number, total, payment_method, customer_name, created_at, invoice_items(product_id, quantity)')
        .eq('tenant_id', tenantId)
        .eq('cash_session_id', invoiceData.cash_session_id)
        .eq('total', invoiceData.total)
        .neq('status', 'cancelled')
        .gte('created_at', desde)
        .limit(5);

      const mismasLineas = (a: any[], b: any[]) => {
        if (a.length !== b.length) return false;
        const clave = (x: any) => `${x.product_id ?? ''}|${Number(x.quantity ?? 0)}`;
        const ord = (xs: any[]) => xs.map(clave).sort().join('~');
        return ord(a) === ord(b);
      };

      const gemela = (recientes ?? []).find((r: any) =>
        String(r.payment_method ?? '') === String(invoiceData.payment_method ?? '')
        && String(r.customer_name ?? '') === String(invoiceData.customer_name ?? '')
        && mismasLineas(r.invoice_items ?? [], items as any[]));

      if (gemela) {
        console.warn(`[facturas] doble cobro evitado en ${tenantId}: ya existe ${(gemela as any).invoice_number}`);
        return c.json({
          success: false,
          error: `Esta venta ya se cobró hace unos segundos (factura ${(gemela as any).invoice_number}).`
            + ' Si es una venta DISTINTA por el mismo monto, volvé a cobrarla.',
          code: 'duplicate_sale',
          existing_invoice: gemela,
        }, 409);
      }
    }

    // Cajero atribuido: si vino cashier_id (kiosk mode), usamos ese; si no,
    // el user del JWT. Esto permite que el reporte de cajeros muestre quién
    // operó cada venta en un terminal compartido.
    const attributedCashierId   = invoiceData.cashier_id   ?? callerUserId ?? null;
    const attributedCashierName = invoiceData.cashier_name ?? null;

    // ── Sesión de caja: tiene que EXISTIR ────────────────────────────────────
    // Una venta hecha sin conexión se guarda con el id LOCAL de la caja que se
    // abrió offline. Si al sincronizar ese id no se remapeó al de verdad (otro
    // dispositivo, cache limpiado, la sesión se sincronizó después), la factura
    // entraba igual —el id es un uuid válido— pero apuntando a una sesión que no
    // existe: la venta quedaba en la base y el CIERRE DE CAJA daba 0.
    //
    // Acá se comprueba y, si no existe, se reengancha a la caja abierta del
    // cajero. Es preferible que la venta aparezca en el cierre de hoy a que
    // desaparezca del arqueo para siempre.
    let sessionWarning: string | null = null;
    if (invoiceData.cash_session_id) {
      const check = await db.from('cash_sessions')
        .select('id').eq('id', invoiceData.cash_session_id).eq('tenant_id', tenantId).maybeSingle();

      // Si la CONSULTA falla (no es que la sesión no exista, es que no se pudo
      // preguntar), se deja la venta como venía. Mover ventas de caja por un
      // error de lectura sería peor que el problema que esto arregla.
      if (check.error) {
        console.warn('[invoices] no se pudo verificar la caja:', check.error.message);
      } else if (!check.data) {
        // La sesión NO existe. Se reengancha SOLO a la caja abierta de este mismo
        // cajero: mandarla a "cualquier caja abierta" metería las ventas en el
        // arqueo de otro compañero, que es justo lo que nadie puede cuadrar.
        const ownerId = attributedCashierId ?? callerUserId ?? null;
        const own = ownerId
          ? await db.from('cash_sessions')
              .select('id').eq('tenant_id', tenantId).eq('status', 'open').eq('user_id', ownerId)
              .order('opening_date', { ascending: false }).limit(1).maybeSingle()
          : { data: null, error: null };

        if ((own as any)?.data?.id) {
          sessionWarning = `La caja de la venta offline (${invoiceData.cash_session_id}) ya no existe: se registró en tu caja abierta.`;
          console.warn('[invoices]', sessionWarning);
          invoiceData.cash_session_id = (own as any).data.id;
        } else {
          // Sin caja abierta propia: se rechaza para que la venta SIGA en la cola
          // del dispositivo y se sincronice cuando abran caja, en vez de quedar
          // huérfana y no aparecer en ningún cierre.
          return fail(c,
            'La caja de esta venta no existe y no tenés ninguna caja abierta. '
            + 'Abrí la caja y volvé a sincronizar para que la venta entre en el arqueo.', 409);
        }
      }
    }

    // Insert con reintento ante colisión de número (unique tenant_id+invoice_number).
    // Puede chocar si: 2 ventas casi simultáneas, o una venta offline trae un
    // número que ya existe online. Reintentamos regenerando el consecutivo.
    let inv: any = null;
    let invErr: any = null;
    /**
     * El número del TIQUETE se respeta, si está libre.
     *
     * ── Por qué ────────────────────────────────────────────────────────────
     * Una venta sin conexión imprime su tiquete en el momento y el cliente se lo
     * lleva con un número impreso. Si al sincronizar el servidor le asigna otro,
     * ese papel deja de corresponderse con nada: no se puede buscar la factura
     * por el número que el cliente tiene en la mano, ni cuadrar un reclamo.
     *
     * Ahora, si la venta trae número propio y ese número está libre, se conserva.
     * Si ya está tomado —dos cajas offline que coincidieron— se asigna el
     * siguiente, que es justo lo que el reintento de abajo resuelve.
     *
     * Solo se acepta el número cuando viene de una venta offline (`offline_id`):
     * en una venta en línea el servidor manda, para que nadie pueda elegir el
     * número de su factura desde afuera.
     */
    // Se recogen las dos consultas que salieron al principio del cobro.
    const [floor, maxSeq] = await Promise.all([
      pFloor.catch(() => 0),
      pMaxSeq.catch(() => 0),
    ]);
    let finalNumber = String(Math.max(maxSeq + 1, floor)).padStart(6, '0');

    const propuesto = String(invoice_number ?? '').replace(/\D/g, '');
    if (invoiceData.offline_id && propuesto) {
      const { data: tomado } = await db.from('invoices')
        .select('id').eq('tenant_id', tenantId).eq('invoice_number', propuesto).maybeSingle();
      if (!tomado) finalNumber = propuesto;
    }

    for (let attempt = 0; attempt < 8; attempt++) {
      const res = await db.from('invoices').insert({
        ...invoiceData,
        cashier_id:     attributedCashierId,
        cashier_name:   attributedCashierName,
        tenant_id:      tenantId,
        invoice_number: finalNumber,
        issued_at:      invoiceData.issued_at ?? new Date().toISOString(),
      }).select().single();

      if (!res.error) { inv = res.data; invErr = null; break; }

      invErr = res.error;
      const msg = (res.error as any)?.message ?? '';
      // Igual que arriba, por si la columna falta y el fallo aparece al insertar.
      if (/offline_id/i.test(msg)) {
        delete (invoiceData as any).offline_id;
        continue;
      }
      const isDup = (res.error as any)?.code === '23505' || /duplicate key|invoice_number_key/i.test(msg);
      if (!isDup) break;  // otro error → no reintentar

      // Colisión: regenerar tomando el siguiente consecutivo (offset crece por intento).
      finalNumber = await nextInvoiceNumber(tenantId, attempt + 1, floor);
    }
    if (invErr) throw new Error(invErr.message);
    if (!inv) throw new Error('No se pudo generar la factura (número duplicado)');

    // Cliente excluido del cierre (ej. compras de empleados): marcamos la factura para
    // que el cierre de caja NO la contabilice. Best-effort (update aparte) para no
    // romper la creación si la columna/ migración 71 aún no está.
    if (invoiceData.customer_id) {
      try {
        const { data: cust } = await db.from('customers')
          .select('exclude_from_cash_close').eq('id', invoiceData.customer_id).eq('tenant_id', tenantId).maybeSingle();
        if ((cust as any)?.exclude_from_cash_close) {
          await db.from('invoices').update({ exclude_from_close: true }).eq('id', inv.id).eq('tenant_id', tenantId);
          (inv as any).exclude_from_close = true;
        }
      } catch { /* columna sin migrar → se ignora */ }
    }

    // Insert items (strip extra CartItem fields)
    const itemRows = items.map((item: any) => ({
      invoice_id:       inv.id,
      product_id:       item.product_id ?? null,
      // Nombre del producto (snapshot). Imprescindible para los ad-hoc que no tienen
      // product_id con qué resolver el nombre después.
      product_name:     item.product_name ?? item.product?.name ?? null,
      quantity:         item.quantity,
      unit_price:       item.unit_price,
      discount_percent: item.discount_percent ?? 0,
      discount_amount:  item.discount_amount ?? 0,
      subtotal:         item.subtotal,
      // Nota de la línea (comidas: "sin cebolla", "para llevar"…).
      notes:            item.notes?.trim() ? String(item.notes).trim() : null,
      // Lo que se cambió del kit en esta venta. Se guarda para que una
      // anulación devuelva al inventario lo que de verdad salió.
      kit_substitutions: item.kit_substitutions?.length ? item.kit_substitutions : null,
      /**
       * EL IVA CON QUE SE COBRÓ ESTA LÍNEA.
       *
       * Para las líneas sin producto —el «Servicio 10%» del restaurante, un
       * producto rápido escrito a mano— no había de dónde sacar la tasa, y el
       * comprobante electrónico las declaraba al 0 %. El cliente pagaba el IVA
       * y Hacienda recibía una línea exenta, con el total del comprobante
       * distinto al de la factura.
       */
      iva_rate: item.iva_rate != null && item.iva_rate !== '' ? Number(item.iva_rate) : null,
    }));
    let { error: itemErr } = await db.from('invoice_items').insert(itemRows);
    // Si la columna product_name aún no existe (migración 70 sin correr), reintentar sin ella.
    /* Sin la columna `iva_rate` (migración 142) la venta se guarda igual: la
       factura importa más que el detalle de la tasa por línea. */
    if (itemErr && /iva_rate/i.test(itemErr.message)) {
      const stripped = itemRows.map(({ iva_rate, ...r }: any) => r);
      ({ error: itemErr } = await db.from('invoice_items').insert(stripped));
    }
    if (itemErr && /product_name/i.test(itemErr.message)) {
      const stripped = itemRows.map(({ product_name, ...r }: any) => r);
      ({ error: itemErr } = await db.from('invoice_items').insert(stripped));
    }
    // Idem con `kit_substitutions` (migración 124 sin correr): la venta no se
    // cae por eso; lo único que se pierde es el detalle del cambio.
    if (itemErr && /kit_substitutions/i.test(itemErr.message)) {
      const stripped = itemRows.map(({ kit_substitutions, ...r }: any) => r);
      ({ error: itemErr } = await db.from('invoice_items').insert(stripped));
    }
    // Idem con `notes` (migración 74 sin correr).
    if (itemErr && /notes/i.test(itemErr.message)) {
      const stripped = itemRows.map(({ notes, ...r }: any) => r);
      ({ error: itemErr } = await db.from('invoice_items').insert(stripped));
    }
    if (itemErr) throw new Error(itemErr.message);

    /**
     * INVENTARIO de la venta: recetas, kits y el resto.
     *
     * El cómo vive en `services/ventaStock`, porque el POS electrónico emite
     * por otro camino y tiene que descontar EXACTAMENTE igual. Cuando estaba
     * acá adentro, facturar electrónicamente no movía una sola existencia.
     */
    const { recipeProductIds: _recetas, costByProduct, aviso: avisoStock } =
      await descontarVenta(tenantId, inv.id, items as any[]);
    void _recetas;

    // ── Costo CONGELADO de la venta ─────────────────────────────────────────
    // El costo se recalculaba siempre con el `cost_price` de hoy, así que una
    // venta vieja se recosteaba con el precio actual y el food cost histórico
    // era ficción. Se guarda ahora o no se puede reconstruir nunca.
    try { await snapshotItemCosts(tenantId, inv.id, items as any[], costByProduct); }
    catch (e: any) { console.warn('[recipes] no se pudo congelar el costo:', e?.message); }

    /**
     * PUNTOS Y SELLOS de la venta.
     *
     * No tumba el cobro pase lo que pase: el cliente ya pagó. Y una venta suma
     * UNA sola vez, garantizado por un índice único en la base — si el cobro
     * se reintenta o la venta pasa por dos caminos, el sello no se duplica.
     */
    let puntosGanados: { sumado: number; saldo: number } | null = null;
    try {
      puntosGanados = await acumularPorVenta(tenantId, {
        id: inv.id, total: Number(inv.total ?? 0), customer_id: inv.customer_id ?? null,
      });
    } catch (e: any) { console.warn('[puntos]', e?.message); }

    // Venta a CRÉDITO → generar la cuenta por cobrar (vence en 30 días).
    let cxcWarning: string | null = null;
    if (inv.payment_method === 'credit') {
      try {
        const due = new Date(); due.setDate(due.getDate() + 30);
        await createReceivable(tenantId, {
          customer_id: inv.customer_id ?? null,
          customer_name: inv.customer_name ?? null,
          invoice_id: inv.id, invoice_number: inv.invoice_number,
          total_amount: Number(inv.total ?? 0),
          due_date: due.toISOString().slice(0, 10),
          source: 'pos',
        });
      } catch (e: any) {
        /* La factura ya existe y la mercadería salió: no se deshace acá. Pero
           el crédito sin cuenta por cobrar es plata que nadie va a ir a
           cobrar, así que se avisa en la respuesta en vez de quedar en un log
           que nadie lee. */
        console.error('[invoices] CxC NO creada:', e?.message);
        cxcWarning = `La factura se emitió, pero NO se pudo crear la cuenta por cobrar: ${e?.message ?? 'error'}. `
          + 'Arreglalo desde Cuentas por cobrar → «créditos sin cuenta».';
      }
    }

    /* Los puntos van en la respuesta para que la caja pueda decirlo al cobrar:
       «+1 sello, le faltan 3». Dicho después, cuando el cliente ya se fue, no
       sirve de nada. */
    return ok(c, (sessionWarning || cxcWarning || avisoStock || puntosGanados)
      ? {
          ...(inv as any),
          ...(sessionWarning ? { session_warning: sessionWarning } : {}),
          ...(cxcWarning ? { cxc_warning: cxcWarning } : {}),
          /* El inventario que no bajó. Va en la respuesta del cobro porque es
             el único momento en que alguien lo puede arreglar sabiendo qué
             venta fue. */
          ...(avisoStock ? { stock_warning: avisoStock } : {}),
          ...(puntosGanados ? { puntos: puntosGanados } : {}),
        }
      : inv, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /:id/to-credit — ANULAR EL PAGO de una factura pagada y dejarla A CRÉDITO
// (con saldo pendiente en Cuentas por Cobrar), SIN anular la factura.
// Solo administrador, gerente, contador o dueño.
const TO_CREDIT_ROLES = new Set(['owner', 'admin', 'gerente', 'contador']);
invoices.post('/:id/to-credit', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    if (!TO_CREDIT_ROLES.has(String(c.get('role') ?? ''))) {
      return fail(c, 'Solo el administrador, gerente o contador pueden anular el pago.', 403);
    }
    const { id } = c.req.param();
    const { data: inv } = await db.from('invoices')
      .select('id, status, total, payment_method, cash_session_id, customer_id, customer_name, invoice_number')
      .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);
    if ((inv as any).status !== 'completed') return fail(c, 'Solo se puede en facturas completadas', 409);
    if ((inv as any).payment_method === 'credit') return fail(c, 'La factura ya está a crédito', 409);

    const { data: existing } = await db.from('accounts_receivable')
      .select('id').eq('invoice_id', id).eq('tenant_id', tenantId).maybeSingle();
    if (existing) return fail(c, 'La factura ya tiene una cuenta por cobrar', 409);

    const due = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    await createReceivable(tenantId, {
      customer_id: (inv as any).customer_id, customer_name: (inv as any).customer_name,
      invoice_id: id, invoice_number: (inv as any).invoice_number,
      total_amount: Number((inv as any).total ?? 0), due_date: due, source: 'pos',
      notes: 'Pago anulado — pasado a crédito',
    });
    await db.from('invoices')
      .update({ payment_method: 'credit', updated_at: new Date().toISOString() })
      .eq('id', id).eq('tenant_id', tenantId);
    // Revertir el ingreso de caja (la venta había sumado; ahora queda a crédito).
    if ((inv as any).cash_session_id) {
      try {
        await db.from('cash_movements').insert({
          cash_session_id: (inv as any).cash_session_id, type: 'out',
          amount: Number((inv as any).total ?? 0),
          description: `Pago anulado (a crédito) factura ${(inv as any).invoice_number}`,
          reference_id: id,
        });
      } catch (e) { console.warn('[to-credit] caja:', e); }
    }
    return ok(c, { ok: true, to_credit: true, total: Number((inv as any).total ?? 0) });
  } catch (err: any) { return fail(c, err.message, 500); }
});

invoices.post('/:id/void', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();

    // 1) Verificar estado actual: rechazar si la factura ya está anulada o
    //    si es un draft, para que no se pueda anular dos veces el mismo recibo.
    const { data: current, error: readErr } = await db.from('invoices')
      .select('id, status, invoice_number, fe_clave, fe_nc_clave')
      .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!current) return fail(c, 'Factura no encontrada', 404);
    if (current.status === 'cancelled') {
      return fail(c, `La factura ${current.invoice_number} ya estaba anulada`, 409);
    }
    if (current.status !== 'completed') {
      return fail(c, `Solo se pueden anular facturas completadas (estado actual: ${current.status})`, 409);
    }

    /**
     * EL MOTIVO DE LA ANULACIÓN.
     *
     * La pantalla lo pide desde siempre, pero solo se usaba como razón de la
     * Nota de Crédito: de una venta corriente no quedaba nada escrito. Las
     * anulaciones son el agujero clásico de un POS —anular y quedarse con la
     * plata no deja rastro si nadie anotó por qué—, así que ahora el motivo,
     * quién y cuándo quedan en la factura.
     *
     * NO es obligatorio en el servidor a propósito: las anulaciones encoladas
     * sin conexión por una versión anterior de la app no lo traen, y
     * rechazarlas dejaría facturas que el cajero ya anuló en la tablet sin
     * poder anularse nunca en el servidor.
     */
    const body = await c.req.json().catch(() => ({} as any));
    const motivo = String(body?.reason ?? '').trim().slice(0, 300);

    // 2) Marcar como anulada de forma idempotente: solo actualiza si sigue en 'completed'.
    const marca: Record<string, any> = {
      status: 'cancelled', updated_at: new Date().toISOString(),
      voided_at: new Date().toISOString(),
      voided_by: c.get('userId') ?? null,
      ...(motivo ? { void_reason: motivo } : {}),
    };
    let res: any = await db.from('invoices')
      .update(marca)
      .eq('id', id).eq('tenant_id', tenantId).eq('status', 'completed')
      .select().single();
    /* Las tres columnas son de la migración 153: sin ella la factura se anula
       igual (sin el motivo). Perder el motivo es malo; no poder anular una
       venta mal hecha deja al negocio con una factura falsa adentro. */
    if (res.error && /void_reason|voided_at|voided_by/.test(res.error.message ?? '')) {
      res = await db.from('invoices')
        .update({ status: 'cancelled', updated_at: new Date().toISOString() })
        .eq('id', id).eq('tenant_id', tenantId).eq('status', 'completed')
        .select().single();
    }
    const { data, error } = res;
    if (error) throw new Error(error.message);
    if (!data) {
      // Otro request ganó la carrera y la anuló primero.
      return fail(c, 'La factura ya fue anulada por otra sesión', 409);
    }

    // 3) Devolver el stock al inventario — SOLO productos que rastrean stock.
    //    Los de stock infinito (tracks_stock=false) no se tocan.
    //
    //    Si la venta consumió ingredientes por receta, lo que hay que devolver
    //    son los INGREDIENTES, no el plato: el plato nunca se descontó. Los
    //    productos así devueltos se excluyen del bucle de abajo.
    // Venta de RUTA: el stock salió del camión, no de la bodega.
    let truckId: string | null = null;
    if ((data as any).route_id) {
      const { data: route } = await db.from('routes')
        .select('warehouse_id').eq('id', (data as any).route_id).eq('tenant_id', tenantId).maybeSingle();
      truckId = (route as any)?.warehouse_id ?? null;
    }

    /* Devolver es el espejo exacto de descontar, así que lo hace el mismo
       servicio: recetas, kits y el resto, por el mismo camino por el que bajó.
       Lo comparte con la NOTA DE CRÉDITO, que anula la venta igual que esto. */
    const { devueltas: restocked, saltadas } = await devolverVenta(tenantId, id, { truckWarehouseId: truckId });


    // 4) Revertir el movimiento de caja: registrar la salida por la anulación
    //    para que el cierre de caja cuadre (la venta había sumado efectivo).
    if ((data as any).cash_session_id) {
      try {
        await db.from('cash_movements').insert({
          cash_session_id:  (data as any).cash_session_id,
          type:             'out',
          amount:           Number((data as any).total ?? 0),
          description:      `Anulación factura ${(data as any).invoice_number}`,
          reference_id:     id,
        });
      } catch (e) {
        console.warn('[void] no se pudo registrar movimiento de caja:', e);
      }
    }

    // 5) Anular la CUENTA POR COBRAR (crédito) de esta factura y sus ABONOS:
    //    al cancelar la factura completa, los abonos quedan anulados y la cuenta
    //    se marca cancelada (deja de contar como saldo pendiente).
    try {
      const { data: ars } = await db.from('accounts_receivable')
        .select('id').eq('tenant_id', tenantId).eq('invoice_id', id);
      const arIds = ((ars ?? []) as any[]).map(r => r.id);
      if (arIds.length) {
        // Marcar abonos como anulados (soft). Fallback si migración 63 sin correr.
        const v = await db.from('accounts_receivable_payments')
          .update({ voided_at: new Date().toISOString() })
          .in('receivable_id', arIds).eq('tenant_id', tenantId).is('voided_at', null);
        if (v.error && !/voided_at|column/.test(v.error.message ?? '')) {
          console.warn('[void] abonos:', v.error.message);
        }
        await db.from('accounts_receivable')
          .update({ status: 'cancelled', updated_at: new Date().toISOString() })
          .in('id', arIds).eq('tenant_id', tenantId);
      }
    } catch (e) { console.warn('[void] no se pudo anular la CxC:', e); }

    /**
     * LA NOTA DE CRÉDITO, ACÁ, QUE ES POR DONDE PASAN TODAS LAS ANULACIONES.
     *
     * Un comprobante electrónico aceptado por Hacienda no se «desanula»
     * borrándolo de la base: se cancela con una nota de crédito. Hasta ahora
     * eso lo pedía SOLO la pantalla, y solo cuando había internet en el
     * momento de anular. Todo lo que no pasara por ahí —una anulación hecha
     * sin conexión, que se encola y sube después; una anulación desde otra
     * pantalla; una fila de la lista que no traía `fe_clave`— dejaba la venta
     * anulada en el sistema y VIVA en Hacienda.
     *
     * Medido en producción el 24 de diciembre de 2026: 19 comprobantes
     * electrónicos aceptados, anulados, sin nota de crédito, por ₡434 910.
     *
     * Acá adentro se cubren todos los caminos, porque todos terminan en este
     * endpoint. Si la nota falla, la anulación NO se deshace —la venta mal
     * hecha tiene que salir de los reportes igual— pero el resultado viaja en
     * la respuesta para que la caja lo vea y pueda reintentar.
     */
    let nota_credito: 'emitida' | 'no_aplica' | 'fallo' = 'no_aplica';
    let nota_credito_error: string | null = null;
    if ((current as any).fe_clave && !(current as any).fe_nc_clave) {
      try {
        const { emitCreditNoteCore } = await import('./hacienda.js');
        const r = await emitCreditNoteCore(c, tenantId, id, motivo || 'Anulación de documento');
        if (r.status < 400) nota_credito = 'emitida';
        else {
          const cuerpo: any = await r.clone().json().catch(() => null);
          const msg = String(cuerpo?.error ?? cuerpo?.message ?? `HTTP ${r.status}`);
          /* «Ya tiene una nota de crédito» no es un fallo: es que alguien se
             adelantó (la pantalla, o un reintento). El resultado es el que se
             quería. */
          if (r.status === 409 || /ya tiene una nota/i.test(msg)) nota_credito = 'emitida';
          else { nota_credito = 'fallo'; nota_credito_error = msg; }
        }
      } catch (e: any) {
        nota_credito = 'fallo';
        nota_credito_error = e?.message ?? 'No se pudo emitir la nota de crédito';
      }
      if (nota_credito === 'fallo') {
        console.warn('[void] NC no emitida', current.invoice_number, nota_credito_error);
      }
    }

    // El resultado del reintegro viaja con la respuesta: si algo no se pudo
    // devolver, la caja tiene que enterarse en el momento, no al hacer conteo.
    return ok(c, {
      ...(data as any),
      restocked,
      restock_target: truckId ? 'truck' : 'inventory',
      restock_skipped: saltadas.length,
      nota_credito,
      nota_credito_error,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

export default invoices;
