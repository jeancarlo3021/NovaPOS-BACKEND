import { Hono } from 'hono';
import { db } from '../db/client.js';
import { insertarAjustes } from '../utils/stockAjustes.js';
import { ok, fail } from '../utils/response.js';
import { tipoComprobante, type FELine } from '../services/feDocument.js';
import { alanube, AlanubeError, tenantAlanubeToken } from '../services/alanube.js';
import type { AlanubeDocKind } from '../services/alanube.js';
import { buildAlanubeDocument, DISCOUNT_SHAPES, isDiscountShapeError, NOTE_SHAPES, isNoteShapeError } from '../services/alanubeDocument.js';
import {
  revisarExoneracion, aplicarExoneracion, EXEMPTION_SHAPES, isExemptionShapeError,
  type ExoneracionAplicable,
} from '../services/feExoneracion.js';
import { exoneracionDelCliente, cargosDelComprobante, mediosDePago } from '../services/feEntradas.js';
import { acumularPorVenta } from './puntos.js';
import { endOfDay } from '../utils/dateRange.js';
import { sendEmail } from '../services/emailService.js';
import { comprobanteEmailHtml, comprobanteEmailAsunto, type DatosCorreoComprobante } from '../services/comprobanteEmail.js';
// Del módulo LIVIANO: el otro arrastra el cliente IMAP y el parser de correo.
import { parseHaciendaXml } from '../services/haciendaXml.js';
import { notifyFeError, notifyQuotaLow } from '../services/whatsappNotify.js';
import { configEfectiva, razonSocialDe } from '../services/feCompartida.js';
import { fueraDelComprobante } from '../services/feExclusion.js';
import { descontarVenta, devolverVenta } from '../services/ventaStock.js';
import { snapshotItemCosts } from '../services/recipeConsumption.js';
import { esTenantDemo, marcarComprobanteDemo, AMBIENTE_DEMO, CABYS_DEMO } from '../services/feDemo.js';

// Próximo consecutivo de orden de compra (mismo formato que el POS: PO-XXXX).
async function nextPurchaseNumber(tenantId: string): Promise<string> {
  const { data } = await db.from('purchases').select('purchase_number').eq('tenant_id', tenantId).limit(5000);
  let max = 0;
  for (const r of (data ?? []) as any[]) {
    const suffix = String(r.purchase_number ?? '').split('-').pop();
    const n = suffix ? parseInt(suffix, 10) : NaN;
    if (!isNaN(n) && n > max) max = n;
  }
  return `PO-${String(max + 1).padStart(4, '0')}`;
}

// Líneas de un recibido: usa raw.lines / items; si faltan pero hay XML, re-parsea.
/**
 * LA MONEDA DE UN COMPROBANTE RECIBIDO, y a cuánto convertirlo.
 *
 * Devuelve `null` en el tipo de cambio cuando el comprobante viene en moneda
 * extranjera y no declara a cuánto. Ese `null` es deliberado y no debe
 * reemplazarse por 1 «para que no falle»: un 1 haría pasar dólares por colones
 * en silencio, que es exactamente el error que esto viene a corregir. Quien lo
 * recibe tiene que decidir qué hacer, y la pantalla lo pide.
 */
export function monedaDe(d: any): { currency: string; tasa: number | null } {
  const currency = String(d?.currency ?? 'CRC').toUpperCase() || 'CRC';
  if (currency === 'CRC') return { currency, tasa: 1 };
  const t = Number(d?.exchange_rate ?? 0);
  return { currency, tasa: t > 0 ? t : null };
}

/**
 * Las líneas del comprobante, YA EN COLONES.
 *
 * Es el único lugar donde se convierte, y por eso se convierte acá: río abajo
 * estas líneas se vuelven precio de costo de un producto y monto de una orden
 * de compra, y todo el sistema guarda eso en colones. Una factura de ALANUBE
 * de US$56,50 entraba como una compra de ₡56,50 y nadie se enteraba.
 *
 * Se conserva el monto original en `_orig_*`: si el proveedor reclama una
 * diferencia, el número que él tiene en el papel son los dólares, no los
 * colones que calculamos nosotros.
 *
 * Si el comprobante está en moneda extranjera sin tipo de cambio, las líneas
 * salen SIN convertir y marcadas con `_sin_tasa`. Los endpoints que crean
 * compras se niegan a seguir con eso.
 */
function linesFromDoc(d: any): any[] {
  let lines = Array.isArray(d.raw?.lines) ? d.raw.lines : (Array.isArray(d.items) ? d.items : []);
  if ((!lines || lines.length === 0) && d.xml) {
    const parsed = parseHaciendaXml(String(d.xml));
    if (parsed?.lines?.length) lines = parsed.lines;
  }
  lines = lines ?? [];

  const { currency, tasa } = monedaDe(d);
  if (currency === 'CRC') return lines;
  if (!tasa) return lines.map((l: any) => ({ ...l, _moneda: currency, _sin_tasa: true }));

  const aColones = (v: any) => Math.round((Number(v) || 0) * tasa * 100) / 100;
  return lines.map((l: any) => ({
    ...l,
    unit_price: aColones(l.unit_price),
    subtotal: aColones(l.subtotal),
    tax: aColones(l.tax),
    _moneda: currency,
    _tasa: tasa,
    _orig_unit_price: Number(l.unit_price) || 0,
    _orig_subtotal: Number(l.subtotal) || 0,
  }));
}

// Empareja líneas del comprobante con productos del tenant (por CABYS, código/SKU
// o nombre). Ignora los productos ocultos (soft-deleted).
// Algunos proveedores meten datos internos en el <Detalle> separados por ';'
// (ej. "Casco KOV RACING L;32100.98;24;;P001688;24396.74"). Nos quedamos con el
// NOMBRE real: todo lo anterior al primer ';' seguido de un número.
//
// Otros anteponen su código entre corchetes —"[MXP39] PIÑON TRASERO XL125 38T"—,
// y no lo hacen en todas las líneas, así que en una misma compra unos productos
// entraban limpios y otros con el código pegado al nombre. Ese código ya se
// guarda aparte como SKU (viene en <Codigo>), así que en el nombre solo estorba:
// además rompe el emparejamiento por nombre, y el mismo artículo vuelve a
// crearse como nuevo en la siguiente compra.
//
// El corchete se quita solo si va al PRINCIPIO, si adentro hay algo con pinta de
// código (sin espacios) y si después queda nombre de verdad. Un "[2 UNIDADES]"
// o un nombre que sea solo el corchete se dejan como están.
const SUPPLIER_CODE_PREFIX = /^\[[A-Za-z0-9][A-Za-z0-9._/+-]*\]\s*/;

function cleanReceptionDetail(s: any): string {
  const str = String(s ?? '').trim();
  const m = str.match(/^(.*?);\s*\d/);
  let out = (m ? m[1] : str).trim();
  const stripped = out.replace(SUPPLIER_CODE_PREFIX, '').trim();
  if (stripped) out = stripped;
  return out;
}

export async function matchLines(tenantId: string, lines: any[]): Promise<any[]> {
  let sel: any = await db.from('products')
    .select('id, name, cabys_code, sku, tracks_stock').eq('tenant_id', tenantId).is('deleted_at', null).limit(5000);
  if (sel.error && /deleted_at/.test(sel.error.message ?? '')) {   // migración 58 sin correr
    sel = await db.from('products').select('id, name, cabys_code, sku, tracks_stock').eq('tenant_id', tenantId).limit(5000);
  }
  const products = sel.data ?? [];
  /**
   * El CABYS NO identifica un producto: lo CLASIFICA para impuestos.
   *
   * Una tienda de repuestos de moto tiene 151 artículos distintos bajo el mismo
   * código 4994100009900. Cuando el CABYS mandaba, las 151 líneas de la factura
   * se resolvían al MISMO producto: la orden quedaba con 266 líneas apuntando a
   * 11 artículos, el nombre del producto se sobrescribía con el de la última
   * línea, y al cargar el inventario esas 266 cantidades caían sobre 11
   * artículos. Pasó de verdad, con una factura de ₡2,5 millones.
   *
   * Por eso ahora el CABYS solo sirve de pista cuando es ÚNICO en el catálogo;
   * si lo comparten dos o más productos no identifica a nadie y se ignora.
   */
  const bySku = new Map<string, any>(), byName = new Map<string, any>();
  const cabysCuantos = new Map<string, number>();
  const byCabys = new Map<string, any>();
  for (const p of products as any[]) {
    if (p.cabys_code) {
      const c = String(p.cabys_code);
      cabysCuantos.set(c, (cabysCuantos.get(c) ?? 0) + 1);
      byCabys.set(c, p);
    }
    if (p.sku) bySku.set(String(p.sku).trim().toLowerCase(), p);
    if (p.name) byName.set(String(p.name).trim().toLowerCase(), p);
  }
  return lines.map((l: any) => {
    const cabys = String(l.cabys ?? l.CodigoCABYS ?? '');
    const code = String(l.code ?? l.Codigo ?? '').trim();
    const detail = cleanReceptionDetail(l.detail ?? l.Detalle);
    /* Orden: 1) el código comercial contra el SKU interno —eso SÍ identifica—,
       2) el nombre exacto, 3) el CABYS, y solo si en todo el catálogo hay un
       único producto con ese código. */
    const mSku = code ? bySku.get(code.toLowerCase()) : null;
    const mName = !mSku ? byName.get(detail.trim().toLowerCase()) : null;
    const mCabys = !mSku && !mName && cabys && cabysCuantos.get(cabys) === 1
      ? byCabys.get(cabys) : null;
    const match = mSku || mName || mCabys || null;
    return {
      detail,
      quantity: Number(l.quantity ?? l.Cantidad ?? 1),
      unit_price: Number(l.unit_price ?? l.PrecioUnitario ?? 0),
      // Total de línea = NETO (con descuento). Priorizamos SubTotal sobre
      // total/MontoTotal (que suelen ser el BRUTO, antes del descuento).
      total: Number(l.subtotal ?? l.SubTotal ?? l.total ?? l.MontoTotal ?? 0),
      cabys: cabys || null,
      code: code || null,   // código comercial del XML
      product_id: match?.id ?? null,
      product_name: match?.name ?? null,
      exists: !!match,
      matched_by: mSku ? 'sku' : mName ? 'name' : mCabys ? 'cabys' : null,   // cómo coincidió
      // El producto que coincidió NO lleva control de stock (infinito). Se informa
      // para que el modal lo muestre y quede claro que la compra no lo cambia.
      infinite: match ? (match as any).tracks_stock === false : false,
    };
  });
}

// SKU autogenerado para productos creados desde la recepción (la columna sku es
// NOT NULL). Formato legible + sufijo aleatorio para no chocar.
function genReceptionSku(detail: string): string {
  const base = String(detail || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase() || 'PROD';
  const rnd = Math.random().toString(36).slice(2, 7).toUpperCase();
  return `REC-${base}-${rnd}`;
}

const hacienda = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

/** Busca en profundidad el primer valor string/number cuya clave matchea `re`
 *  y cuyo largo ≥ minLen. Sirve para leer id/clave sin conocer la ruta exacta. */
function deepFind(obj: any, re: RegExp, minLen = 1): string | null {
  const seen = new Set<any>();
  const walk = (o: any): string | null => {
    if (!o || typeof o !== 'object' || seen.has(o)) return null;
    seen.add(o);
    for (const [k, v] of Object.entries(o)) {
      if (re.test(k) && (typeof v === 'string' || typeof v === 'number') && String(v).length >= minLen) {
        return String(v);
      }
    }
    for (const v of Object.values(o)) { const r = walk(v); if (r) return r; }
    return null;
  };
  return walk(obj);
}

/**
 * EL ID DEL MENSAJE RECEPTOR QUE DEVOLVIÓ ALANUBE.
 *
 * Estaba buscado con dos reglas que no podían encontrarlo:
 *
 *  · pedía que el valor tuviera 40 caracteres o más —un número copiado de la
 *    búsqueda de la CLAVE, que tiene 50 dígitos—. Los id de Alanube son ULID
 *    de 26, o identificadores de 24: ninguno llegaba, así que un id presente
 *    se descartaba por corto;
 *  · miraba `resp.id` y claves terminadas en `_id`, pero no desenvolvía la
 *    respuesta (`data`, `receiverMessage`…) ni aceptaba el `documentId` en
 *    camelCase que usa el resto de la API.
 *
 * Resultado: «Alanube respondió sin id de mensaje receptor» aunque lo hubiera
 * mandado. Acá se busca igual que en el envío de facturas, que sí funciona.
 */
export function idDeMensajeReceptor(resp: any): string | null {
  const obj = resp?.receiverMessage ?? resp?.receptorMessage ?? resp?.message
    ?? resp?.document ?? resp?.data ?? resp;
  return obj?.id ?? deepFind(resp, /(^id$|_id$|documentId$|messageId$)/i, 10) ?? null;
}

/**
 * Lo que contestó el proveedor, recortado, para poder guardarlo.
 *
 * Sin esto, «respondió sin id» no deja por dónde empezar: no se sabe si
 * contestó un error, un objeto con otra forma o nada. Se guarda lo que vino.
 */
export function resumenRespuesta(resp: any, tope = 600): string {
  try { return JSON.stringify(resp ?? null).slice(0, tope); }
  catch { return String(resp).slice(0, tope); }
}

/** Carga la config de FE del tenant (settings type='electronic-invoice'). */
export async function loadFEConfig(tenantId: string): Promise<any> {
  const { data } = await db.from('settings').select('config')
    .eq('tenant_id', tenantId).eq('type', 'electronic-invoice').maybeSingle();
  // Una sucursal de actividad factura con los datos de la sociedad (principal)
  // y su propia actividad, sucursal y consecutivos. Ver services/feCompartida.
  const cfg = await configEfectiva(tenantId, (data as any)?.config ?? {});
  const env = cfg.environment === 'sandbox' ? 'sandbox' : 'production';
  // ID de empresa de Alanube SEGÚN AMBIENTE (con fallback al legacy), para que
  // todos los handlers usen el companyId correcto con `cfg.alanube_company_id`.
  const companyByEnv = env === 'sandbox'
    ? (cfg.alanube_company_id_sandbox || cfg.alanube_company_id)
    : (cfg.alanube_company_id_production || cfg.alanube_company_id);
  cfg.alanube_company_id = companyByEnv ? String(companyByEnv).trim() : '';
  /**
   * El único proveedor es Alanube.
   *
   * La emisión ya lo daba por hecho, pero el envío por correo, la descarga del
   * XML y la recepción de comprobantes preguntaban por `fe_provider`. Los
   * negocios configurados después de quitar el selector no lo tienen guardado,
   * y los que venían del proveedor anterior tienen otro valor: en ambos casos
   * los correos salían SIN el XML ni el PDF y la descarga decía «XML no
   * disponible». Normalizarlo acá arregla todos esos lugares a la vez.
   */
  cfg.fe_provider = 'alanube';
  return cfg;
}

/**
 * Cuota de comprobantes del plan FE como BOLSA (bucket) prepagada. Se otorga una
 * cantidad fija (fe_included_docs, ej. 300) que se gasta hasta agotarse — puede
 * durar meses o un año. NO se acumula por mes. Cuando el cliente paga, se renueva
 * (POST /admin/tenants/:id/fe-renew reinicia fe_quota_start a hoy → bolsa nueva).
 * Umbrales de aviso: quedan 50, 20 y 10 comprobantes.
 */
/** Tenant principal del grupo (para heredar plan/bolsa FE en sucursales). */
async function groupMainTenantId(tenantId: string): Promise<string | null> {
  const { data: gm } = await db.from('tenant_group_members')
    .select('group_id').eq('tenant_id', tenantId).maybeSingle();
  const groupId = (gm as any)?.group_id;
  if (!groupId) return null;
  const { data: grp } = await db.from('tenant_groups')
    .select('main_tenant_id').eq('id', groupId).maybeSingle();
  let mainId = (grp as any)?.main_tenant_id ?? null;
  if (!mainId) {
    const { data: m } = await db.from('tenant_group_members')
      .select('tenant_id').eq('group_id', groupId).eq('role', 'main').maybeSingle();
    mainId = (m as any)?.tenant_id ?? null;
  }
  return mainId && mainId !== tenantId ? mainId : null;
}

export async function computeFeQuota(tenantId: string) {
  /**
   * La bolsa es de la RAZÓN SOCIAL: se toma del titular y se gasta con los
   * comprobantes de todos sus negocios (sucursales con la misma cédula y
   * actividades). Ver `razonSocialDe`.
   */
  const { titular, miembros } = await razonSocialDe(tenantId);
  const cfg = await loadFEConfig(titular);
  // Un solo contador: facturas, tiquetes Y notas de crédito cuentan juntos.
  let included = Number(cfg.fe_included_docs ?? 0);         // comprobantes por bolsa (0 = ilimitado)
  let extraFee = Number(cfg.fe_extra_fee ?? 0);             // ₡ por comprobante extra

  /**
   * CÓMO FUNCIONA LA CUOTA DE ESTE PLAN.
   *
   *   'bolsa' — lo de siempre: N comprobantes hasta agotarse, sin vencimiento.
   *   'mes'   — N comprobantes POR MES: el contador vuelve a cero el día 1.
   *   'unico' — N comprobantes que VENCEN a los `vigencia_meses` meses.
   *
   * Por defecto 'bolsa', para que los planes y los negocios que ya existían se
   * comporten exactamente igual que antes.
   */
  const periodo: 'bolsa' | 'mes' | 'unico' =
    cfg.fe_periodo === 'mes' || cfg.fe_periodo === 'unico' ? cfg.fe_periodo : 'bolsa';
  const vigenciaMeses = Math.max(1, Number(cfg.fe_vigencia_meses ?? 1) || 1);

  // Inicio de la bolsa vigente: fe_quota_start (se reinicia al renovar/pagar);
  // si no existe, cae al inicio de la suscripción o creación del tenant.
  let startISO: string = cfg.fe_quota_start ?? '';

  // Sucursal de OTRA razón social sin bolsa propia → sigue heredando el límite
  // de la matriz, como antes (pero contando solo lo suyo, porque es otra cédula).
  if (!included && titular === tenantId) {
    const mainId = await groupMainTenantId(tenantId);
    if (mainId) {
      const mcfg = await loadFEConfig(mainId);
      const mInc = Number(mcfg.fe_included_docs ?? 0);
      if (mInc > 0) {
        included = mInc;
        extraFee = Number(mcfg.fe_extra_fee ?? 0);
        if (!startISO) startISO = mcfg.fe_quota_start ?? '';
      }
    }
  }
  if (!startISO) {
    const { data: t } = await db.from('tenants')
      .select('created_at, subscription:subscriptions!tenants_subscription_id_fkey(started_at)')
      .eq('id', titular).maybeSingle();
    startISO = (t as any)?.subscription?.started_at ?? (t as any)?.created_at ?? new Date().toISOString();
  }

  /**
   * LA VENTANA QUE SE CUENTA.
   *
   * Con 'mes' se cuenta desde el PRIMER DÍA DEL MES en hora de Costa Rica, no
   * desde que se asignó el plan: «25 por mes» tiene que volver a 25 el día 1,
   * y con la fecha de asignación el corte caería, por ejemplo, cada día 17.
   *
   * Con 'unico' la ventana arranca igual que la bolsa, pero tiene FIN: pasada
   * la vigencia no quedan comprobantes, aunque no se hayan usado todos. Es lo
   * que se vendió —«100 por un mes»— y lo que el cliente tiene que ver venir.
   */
  let vencEl: string | null = null;
  let vencida = false;
  if (periodo === 'mes') {
    const hoyCR = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Costa_Rica', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());                       // AAAA-MM-DD
    const [a, m] = hoyCR.split('-').map(Number);
    startISO = new Date(Date.UTC(a, m - 1, 1, 6, 0, 0)).toISOString();   // día 1, 00:00 CR
    const siguiente = m === 12 ? Date.UTC(a + 1, 0, 1, 6) : Date.UTC(a, m, 1, 6);
    vencEl = new Date(siguiente).toISOString();
  } else if (periodo === 'unico') {
    const ini = new Date(startISO);
    const fin = new Date(ini);
    fin.setMonth(fin.getMonth() + vigenciaMeses);
    vencEl = fin.toISOString();
    vencida = Date.now() >= fin.getTime();
  }

  // Comprobantes emitidos DESDE el inicio de la bolsa. Cada CLAVE cuenta 1:
  // factura/tiquete (fe_clave) + NC (fe_nc_clave) + ND (fe_nd_clave). Se EXCLUYEN
  // los RECHAZADOS/ERROR (no consumen bolsa: no son comprobantes válidos).
  const failed = (s: any) => s === 'rejected' || s === 'error';
  let feRows: any = await db.from('invoices')
    .select('fe_clave, fe_status, fe_nc_clave, fe_nc_status, fe_nd_clave, fe_nd_status')
    .in('tenant_id', miembros).gte('created_at', startISO)
    .or('fe_clave.not.is.null,fe_nc_clave.not.is.null,fe_nd_clave.not.is.null');
  if (feRows.error) {   // columnas NC/ND (o su status) sin migrar → intento mínimo
    feRows = await db.from('invoices').select('fe_clave, fe_status')
      .in('tenant_id', miembros).gte('created_at', startISO).not('fe_clave', 'is', null);
  }
  let usedDocs = 0, usedNc = 0, usedNd = 0;
  for (const r of (feRows.data ?? []) as any[]) {
    if (r.fe_clave && !failed(r.fe_status)) usedDocs++;
    if (r.fe_nc_clave && !failed(r.fe_nc_status)) usedNc++;
    if (r.fe_nd_clave && !failed(r.fe_nd_status)) usedNd++;
  }

  const used = usedDocs + usedNc + usedNd;                  // facturas + tiquetes + NC + ND (sin rechazados)

  // ── Saldo que viene de la bolsa anterior ────────────────────────────────
  // Al renovar, lo que no se usó NO se pierde: se guarda en `fe_quota_carryover`
  // y se suma a la bolsa nueva. Son comprobantes ya pagados; hacerlos caducar
  // cobraría dos veces por lo mismo.
  /* El arrastre es de las BOLSAS: lo que no se gastó ya estaba pagado. En una
     cuota mensual no se arrastra nada —«25 por mes» es 25, no 25 más los que
     sobraron—, y en una cuota que venció tampoco queda nada que arrastrar. */
  const carryover = periodo === 'mes' ? 0 : Math.max(0, Number(cfg.fe_quota_carryover ?? 0));
  const totalIncluded = included > 0 ? included + carryover : included;

  /* Vencida, no queda ninguno: aunque sobraran comprobantes sin usar, el mes
     que se pagó ya pasó. Se devuelve 0 —no null— porque null significa
     «ilimitado» y dejaría facturando a un negocio con el plan vencido. */
  const available = vencida ? 0
    : totalIncluded > 0 ? totalIncluded - used : null;  // null = ilimitado
  const overage = totalIncluded > 0 ? Math.max(0, used - totalIncluded) : 0;

  return {
    // `included` es la bolsa TOTAL disponible (plan + arrastre): es contra lo que
    // se mide el consumo y lo que hay que mostrar como límite.
    included: totalIncluded,
    /** Lo que trae el plan por sí solo, sin el arrastre. */
    included_plan: included,
    /** Comprobantes que sobraron de la bolsa anterior. */
    carryover,
    extra_fee: extraFee, quota_start: startISO, months_elapsed: 1,
    /** Cómo funciona la cuota: 'bolsa' | 'mes' | 'unico'. */
    periodo,
    /** Cuándo se reinicia (mes) o cuándo vence (unico). null = no vence. */
    vence_el: vencEl,
    vencida,
    used, used_docs: usedDocs, used_nc: usedNc, used_nd: usedNd,
    available,
    overage,
    extra_charge: extraFee * overage,
    /** Negocio que guarda la bolsa y cuántos negocios la comparten. */
    titular,
    negocios_que_comparten: miembros.length,
  };
}

// Umbrales de "comprobantes por acabarse": se avisa al CRUZAR cada uno (una vez
// por umbral, no en cada emisión). Solo aplica a bolsas limitadas (included > 0).
const QUOTA_ALERT_THRESHOLDS = [50, 20, 10, 5, 1];

// Aviso de cuota baja tras una emisión exitosa (fire-and-forget). Como cada
// emisión baja `available` en ~1, notificar cuando cae exactamente en un umbral
// dispara ~una vez por umbral.
async function maybeNotifyQuotaLow(tenantId: string): Promise<void> {
  try {
    const q = await computeFeQuota(tenantId);
    if (q.included > 0 && q.available !== null && QUOTA_ALERT_THRESHOLDS.includes(q.available)) {
      void notifyQuotaLow(tenantId, q.available, q.included).catch(() => {});
    }
  } catch { /* ignore */ }
}

// GET /quota — cuota de comprobantes del plan (para Mi Plan y avisos).
hacienda.get('/quota', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    // `demo` viaja acá porque es lo único que el POS electrónico ya consulta al
    // abrir: con eso muestra el aviso de que los comprobantes son ficticios sin
    // una llamada más (ver `services/feDemo.ts`).
    const [cuota, demo] = await Promise.all([computeFeQuota(tenantId), esTenantDemo(tenantId)]);
    return ok(c, { ...cuota, demo });
  }
  catch (err: any) { return fail(c, err.message, 500); }
});

// GET /provider — proveedor de FE del tenant actual (para ocultar funciones de
// Alanube en el frontend cuando no está seleccionado).
hacienda.get('/provider', async (c) => {
  try {
    const cfg = await loadFEConfig(c.get('tenantId'));
    return ok(c, {
      provider: 'alanube',
      enabled: !!cfg.enabled,
    });
  } catch { return ok(c, { provider: 'alanube', enabled: false }); }
});

/** Cédula GLOBAL del proveedor de sistemas (app_config key='fe'). */
async function globalProveedorSistemas(): Promise<string> {
  try {
    const { data } = await db.from('app_config').select('value').eq('key', 'fe').maybeSingle();
    return String((data as any)?.value?.proveedor_sistemas ?? '');
  } catch { return ''; }
}

// POST /test-connection — comprueba que el negocio pueda emitir de verdad.
//
// Ya no valida un token de Facturemos: comprueba lo que hoy hace falta para
// emitir con Alanube —tener token y estar dado de alta como empresa—, que es lo
// que el usuario quiere saber cuando toca «Probar conexión».
hacienda.post('/test-connection', async (c) => {
  try {
    const cfg = await loadFEConfig(c.get('tenantId'));
    const env = cfg.environment === 'sandbox' ? 'sandbox' : 'production';
    const token = tenantAlanubeToken(cfg, env as any);
    const companyId = feCompanyId(cfg);

    if (!token) return fail(c, 'Falta el token de Alanube para este ambiente.', 422);
    if (!companyId) {
      return fail(c, 'La empresa no está dada de alta en Alanube. Usá «Crear empresa en Alanube».', 422);
    }
    return ok(c, {
      token_ok: true,
      environment: env,
      emisor_configured: true,
      message: 'Conexión con Alanube correcta. La empresa está lista para emitir.',
    });
  } catch (err: any) {
    return fail(c, err.message, err instanceof AlanubeError ? (err as any).status ?? 500 : 500);
  }
});

/** Traduce errores crípticos de Alanube/Hacienda a mensajes claros en español. */
function friendlyFEError(raw: string): string {
  const m = String(raw || '');
  const l = m.toLowerCase();
  // Los mensajes ya-claros de autenticación del SERVIDOR/ambiente (clave maestra)
  // se dejan tal cual — no los pisamos con el genérico de "ApiKey del emisor".
  if (/autenticaci[oó]n del servidor|apikey maestra|ambiente\b/i.test(l)) return m;
  const map: Array<[RegExp, string]> = [
    [/código de producto\/servicio|codigocabys|cabys/i, 'Falta el código CABYS en uno o más productos. Asignáselo en Inventario → Productos (o configurá un CABYS por defecto en Facturación Electrónica).'],
    [/detalle no debe estar vac/i, 'La factura no tiene líneas de detalle.'],
    [/receptor\.correoelectronico|correo.*receptor/i, 'El correo del cliente (receptor) es inválido.'],
    [/correoelectronico|correo/i, 'Hay un correo electrónico con formato inválido (emisor o receptor).'],
    [/provincia del emisor|ubicaci[oó]n.*emisor/i, 'La ubicación del emisor está mal configurada (provincia/cantón/distrito).'],
    [/actividad|codigoactividad/i, 'Falta o es inválido el código de actividad económica del emisor.'],
    [/antig[uü]edad de 10 a[nñ]os|no puede ser futura/i, 'La fecha de referencia de la nota de crédito es inválida.'],
    [/impuestoasumidoemisorfabrica/i, 'Error interno de impuestos en una línea. Contactá soporte.'],
    [/apikey|token|no autorizado|unauthorized/i, 'Error de autenticación con Alanube. Revisá el token del emisor y el ambiente.'],
    [/identificaci[oó]n|c[eé]dula/i, 'La identificación (cédula) del emisor o receptor es inválida.'],
    [/consecutivo|clave/i, 'Problema con el consecutivo/clave del comprobante.'],
  ];
  for (const [re, friendly] of map) if (re.test(l)) return `${friendly}`;
  return m;
}

/** Traduce los errores de validación de Alanube (400) a mensajes claros.
 *  Exportada para reusarla desde la pasarela de FE externa (feExternal.ts). */
export function friendlyAlanubeError(raw: string): string {
  const s = String(raw || '');
  // Detalle después de "Alanube respondió 400 — ..." (o el mensaje entero).
  const detail = s.replace(/^alanube respondi[oó]\s*\d+\s*[—:-]\s*/i, '').trim();
  const l = detail.toLowerCase();
  const map: Array<[RegExp, string]> = [
    // Control de numeración de Alanube (changelog CRI): valida la combinación
    // «cédula de la empresa + consecutivo». Confirma que el consecutivo lo manda
    // el emisor, no Alanube — si lo generara ella, no tendría nada que validar.
    [/ap3018|numeration was already used/i,
      'Ese consecutivo YA se usó para esta empresa. La numeración la manda el sistema, no Alanube: '
      + 'corregí el "Próximo consecutivo" del tipo de comprobante en Datos de FE y volvé a emitir.'],
    [/ap3017|numeration is already in process/i,
      'Ese consecutivo está siendo procesado en este momento (otro envío con el mismo número). '
      + 'Esperá unos segundos y consultá el estado antes de reintentar: puede que ya haya salido.'],
    [/otrassenas.*at least 5|otrassenas.*5 characters/i, 'La dirección del cliente (otras señas) debe tener al menos 5 caracteres. Completá la dirección del cliente.'],
    [/receiver\.address|address\.(province|canton|district)/i, 'La dirección del cliente es inválida (provincia/cantón/distrito/señas). Revisá los datos del cliente.'],
    // Los errores del SENDER van ANTES que los del receptor: sin esto un problema
    // del emisor se reportaba como "identificación del cliente" y despistaba.
    [/sender:.*additional properties|sender\.(identification|name|tradename|economicactivity)/i,
      'Alanube no acepta datos del emisor dentro del comprobante: la cédula y el certificado con que sale '
      + 'son los de la empresa registrada en Alanube. Para cambiarlos hay que corregir esa empresa.'],
    [/receiver\.identification|identificationnumber|identificationtype/i, 'La identificación del cliente (cédula) no corresponde al tipo seleccionado (física/jurídica/DIMEX).'],
    [/receiver\.email|receiver\.name/i, 'Faltan o son inválidos los datos del cliente (nombre o correo).'],
    // Va ANTES de la regla de actividad económica: un "campo no permitido" que
    // menciona economicActivity no es un problema del dato, sino del esquema, y
    // etiquetarlo como "actividad inválida" mandaba a revisar el campo equivocado.
    [/additional properties not allowed|is not allowed|unknown (field|property)/i,
      'El comprobante lleva un campo que Alanube no acepta. Es un problema del formato, no de tus datos: reportalo a soporte con el detalle técnico.'],
    [/sendereconomicactivity/i, 'La actividad económica del emisor es inválida o falta en los Datos de FE. Hacienda usa 6 dígitos sin puntuación (ej. 472199).'],
    [/company not found|sender\.id|main company/i, 'La empresa emisora no está registrada en Alanube en este ambiente. Volvé a crear/activar la empresa.'],
    [/totaltaxbreakdown|totals\.|totaltaxable|totaltax/i, 'Hay un descuadre en los totales del comprobante. Revisá precios e IVA de las líneas.'],
    [/cabys|itemdetails\.\d+\.code/i, 'Un producto tiene un código CABYS inválido o vacío. Asignáselo en Inventario.'],
    [/unitmeasurement/i, 'La unidad de medida de un producto no es válida para Hacienda.'],
    [/amount.*not equal|taxablebase.*fee|amounttotalline/i, 'Los montos de una línea no cuadran (base × IVA). Revisá el precio o la tarifa del producto.'],
    [/consecutiv|numberofdocument/i, 'Problema con la numeración consecutiva del comprobante.'],
    [/at least (\d+) characters/i, 'Un dato del comprobante es más corto de lo permitido.'],
    // "Invalid credentials … hacienda system" NO es el token de Alanube: son el
    // usuario y la contraseña de API que se generan en ATV, propios de CADA cédula.
    [/invalid credentials.*hacienda|data supplied to connect to the hacienda/i,
      'Las credenciales de ATV (Hacienda) del emisor son inválidas. En «Datos de FE» revisá '
      + '«Usuario de API de ATV» y «Contraseña de API de ATV» del ambiente activo: se generan en ATV '
      + 'para ESA cédula y no son el PIN del certificado .p12.'],
    [/invalid credentials|unauthorized|token/i, 'Error de autenticación con Alanube. Revisá el token del ambiente.'],
  ];
  for (const [re, friendly] of map) if (re.test(l)) return `${friendly}\n(Detalle técnico: ${detail})`;
  return detail ? `Alanube rechazó el comprobante: ${detail}` : s;
}

/** Mapea el Ind_estado de Hacienda a nuestro fe_status. */
function mapEstado(ind: string): string {
  const s = String(ind ?? '').toLowerCase();
  if (s.includes('acept')) return 'accepted';
  if (s.includes('rechaz')) return 'rejected';
  return 'sent';   // procesando / recibido
}

/** Limpia el governmentResponse de Hacienda (texto crudo con códigos) y devuelve
 *  los mensajes de error en una lista legible. */
function cleanHaciendaError(raw: any): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  // Hacienda devuelve "." (o vacío) cuando ACEPTA sin observaciones: NO es un error.
  // Cualquier respuesta sin letras (solo puntos/ceros/comas) se trata como "sin error".
  if (!/[a-zA-ZáéíóúñÁÉÍÓÚÑ]/.test(s)) return null;
  // Cada error viene como:  -99, ""mensaje"", 0, 0
  const msgs: string[] = [];
  const re = /(-?\d+)\s*,\s*""([\s\S]*?)""\s*,/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const msg = m[2].replace(/\s+/g, ' ').trim();
    if (msg) msgs.push(msg);
  }
  if (msgs.length) return msgs.map((x, i) => `${i + 1}. ${x}`).join('\n');
  // Sin códigos: devolvemos el texto tal cual (limpiando saltos).
  return s.replace(/\s+/g, ' ').trim();
}

/** Hacienda rechaza con código -99 cuando el CONSECUTIVO ya se usó antes (típico al
 *  migrar desde otro sistema: el emisor ya quemó números con el proveedor anterior).
 *  El mensaje trae el consecutivo de 20 díg: "La numeración consecutiva
 *  00100001010000000085 del comprobante … ya existe … desde el día 16-08-2023".
 *  Acá lo leemos, sacamos el número (últimos 10 díg) y SUBIMOS el piso configurado en
 *  Datos de FE a ese+1, para que la próxima emisión no vuelva a chocar. Devuelve el
 *  nuevo piso, o null si el rechazo no fue por consecutivo duplicado. */
export async function bumpConsecutivoOnDuplicate(
  tenantId: string, cfg: any, docType: string | null | undefined, errText: any,
): Promise<number | null> {
  const s = String(errText ?? '');
  if (!/-99/.test(s) || !/numeraci[oó]n consecutiva/i.test(s)) return null;
  // Rechazo típico de quien VIENE DE OTRO SISTEMA: Hacienda ya tiene esa
  // numeración a nombre de la misma cédula. Subir de a uno funciona, pero si el
  // sistema anterior emitió miles de comprobantes hacen falta miles de intentos:
  // lo que corresponde es configurar el consecutivo inicial de una vez.
  console.warn(
    '[fe] Hacienda reporta numeración ya usada. Si el negocio facturaba con otro'
    + ' sistema, cargá el ÚLTIMO consecutivo emitido allá en Datos de FE.',
  );
  // Todos los consecutivos de 20 díg del mensaje (puede citar más de uno): usamos el mayor.
  const found = [...s.matchAll(/\b(\d{20})\b/g)].map(m => parseInt(m[1].slice(-10), 10))
    .filter(n => Number.isFinite(n) && n > 0);
  if (found.length === 0) return null;
  const nextFloor = Math.max(...found) + 1;

  const key = docType === 'factura_electronica' ? 'consecutivo_factura'
    : docType === 'tiquete_electronico' ? 'consecutivo_tiquete'
    : (docType === 'nota_credito' || docType === 'nota_debito') ? 'consecutivo_nc'
    : null;
  if (!key) return null;
  const current = configuredNextConsecutivo(cfg, String(docType));
  if (current >= nextFloor) return null;   // el piso configurado ya es suficiente

  try {
    const { data: prev } = await db.from('settings').select('config')
      .eq('tenant_id', tenantId).eq('type', 'electronic-invoice').maybeSingle();
    const merged = { ...((prev?.config as any) ?? {}), [key]: String(nextFloor) };
    await db.from('settings').upsert({
      tenant_id: tenantId, type: 'electronic-invoice', config: merged,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,type' });
    /**
     * El contador REAL también sube, no solo el piso configurado.
     *
     * Son dos cosas distintas: el piso vive en los datos de FE y el número que
     * se entrega sale de `fe_consecutivos`. Subir solo el piso funcionaba de
     * casualidad —porque la función toma el mayor de los dos— pero dejaba el
     * contador atrasado, y cualquier camino que no pasara por el piso volvía a
     * chocar con el mismo número.
     */
    const tipo = docType === 'factura_electronica' ? '01'
      : docType === 'tiquete_electronico' ? '04'
      : docType === 'nota_debito' ? '02' : '03';
    try {
      await db.from('fe_consecutivos').upsert({
        tenant_id: tenantId,
        sucursal: String(cfg?.sucursal ?? '001'),
        terminal: String(cfg?.terminal ?? '1').padStart(5, '0'),
        tipo,
        last_number: nextFloor - 1,   // el próximo que entregue será nextFloor
        updated_at: new Date().toISOString(),
      }, { onConflict: 'tenant_id,sucursal,terminal,tipo' });
    } catch (e: any) {
      console.warn('[fe] no se pudo subir el contador de consecutivos:', e?.message);
    }

    console.warn(`[fe] consecutivo duplicado (-99) en ${tenantId}: ${key} → ${nextFloor}`);
    return nextFloor;
  } catch (e: any) {
    console.warn('[fe] no se pudo subir el consecutivo:', e?.message);
    return null;
  }
}

/** Terminal (caja) del EQUIPO que está facturando.
 *  Viene en el header `x-terminal`; si no, la configurada del tenant. Es lo que
 *  permite que dos computadoras facturen a la vez sin repetir consecutivo: el
 *  consecutivo de Hacienda lleva la terminal adentro. */
function terminalOf(c: any, cfg: any): string {
  const raw = String(c?.req?.header?.('x-terminal') ?? '').replace(/\D/g, '');
  const n = parseInt(raw, 10);
  if (Number.isFinite(n) && n >= 1 && n <= 99999) return String(n);
  return String(cfg?.terminal ?? '1');
}

/** company_id de Alanube del tenant según el ambiente. Necesario para consultar
 *  documentos de empresas 'associated' (?idCompany=). */
function feCompanyId(cfg: any): string | undefined {
  const isSandbox = String(cfg?.environment ?? 'production') === 'sandbox';
  return (isSandbox ? cfg?.alanube_company_id_sandbox : cfg?.alanube_company_id_production) ?? cfg?.alanube_company_id ?? undefined;
}

/** Tipo de documento (columna) → kind de Alanube para consultar el recurso. */
function feKindOf(documentType?: string | null): AlanubeDocKind {
  switch (String(documentType ?? '')) {
    case 'factura_electronica':  return 'invoice';
    case 'nota_credito':         return 'credit-note';
    case 'nota_debito':          return 'debit-note';
    case 'factura_compra':       return 'purchase-invoice';
    case 'factura_exportacion':  return 'export-invoice';
    default:                     return 'ticket';   // tiquete_electronico y otros
  }
}

/**
 * LOS TIPOS DE COMPROBANTE QUE SE PUEDEN EMITIR, en un solo lugar.
 *
 * El código venía preguntando `document_type === 'factura_electronica' ? '01' :
 * '04'` en cada camino, así que agregar un tipo significaba encontrar todos
 * esos ternarios. Los dos nuevos:
 *
 *  · **08, factura de compra** (autofactura): el negocio le compra a alguien
 *    que no está inscrito —un agricultor, un pequeño taller— y emite el
 *    comprobante EN SU NOMBRE para poder deducir la compra. El «receptor» del
 *    documento es ese proveedor.
 *  · **09, factura de exportación**: venta a un cliente del extranjero. Va con
 *    receptor foráneo (identificación de texto libre) y normalmente en dólares,
 *    que es por lo que necesitaba la moneda del comprobante.
 */
export const TIPOS_COMPROBANTE: Record<string, { tipo: string; kind: AlanubeDocKind; label: string }> = {
  tiquete_electronico: { tipo: '04', kind: 'ticket', label: 'Tiquete electrónico' },
  factura_electronica: { tipo: '01', kind: 'invoice', label: 'Factura electrónica' },
  factura_compra: { tipo: '08', kind: 'purchase-invoice', label: 'Factura de compra (autofactura)' },
  factura_exportacion: { tipo: '09', kind: 'export-invoice', label: 'Factura de exportación' },
};

/** Mapea el status de Alanube / Hacienda a fe_status. */
function mapAlanubeStatus(s: any): string {
  const t = String(s ?? '').toUpperCase().trim();
  if (!t) return 'sent';
  // Aceptado: strings o Ind_estado de Hacienda = "1" (aceptado).
  if (t.includes('ACCEPT') || t.includes('ACEPT') || t.includes('APROB') || t.includes('APPROV')
    || t === 'DELIVERED' || t === 'COMPLETED' || t === 'DONE' || t === '1') return 'accepted';
  // Rechazado: strings o Ind_estado = "2".
  if (t.includes('REJECT') || t.includes('RECHAZ') || t.includes('DENIED') || t === '2') return 'rejected';
  if (t.includes('ERROR') || t.includes('FAIL')) return 'error';
  return 'sent';   // REGISTERED / PENDING / PROCESSING / RECEIVED / "3" (recibido)…
}

/** Consulta el estado de un documento en Alanube por su id (ULID). Devuelve
 *  también la clave real de Hacienda (50 díg) y el estado CRUDO (para depurar).
 *  Exportada para reusarla desde la pasarela de FE externa (feExternal.ts). */
export async function alanubeDocStatus(client: ReturnType<typeof alanube.forEnv>, docId: string, opts?: { kind?: AlanubeDocKind; companyId?: string }): Promise<{ status: string; rawStatus: any; clave: string | null; error: string | null; raw: any }> {
  const doc: any = await client.getDocument(docId, opts);
  const d = doc?.document ?? doc?.invoice ?? doc?.ticket ?? doc?.creditNote ?? doc?.debitNote ?? doc?.data ?? doc;
  // En CRI el estado de HACIENDA viene en `legalStatus` (ACCEPTED/REJECTED); el
  // `status` es el ciclo de vida de Alanube (REGISTERED/FINISHED). Priorizamos legalStatus.
  const rawStatus = d?.legalStatus ?? d?.haciendaStatus ?? d?.indEstado ?? d?.hacienda?.status
    ?? deepFind(doc, /(legalStatus|indEstado|haciendaStatus)/i, 20)
    ?? d?.status ?? deepFind(doc, /(^status$|estado|situacion)/i, 20);
  const clave = d?.key ?? d?.clave ?? deepFind(doc, /(clave|^key$)/i, 40) ?? null;
  const rawErr = d?.governmentResponse ?? d?.errorMessage ?? deepFind(doc, /(governmentResponse|errorMessage)/i, 5000) ?? null;
  return { status: mapAlanubeStatus(rawStatus), rawStatus, clave, error: cleanHaciendaError(rawErr), raw: doc };
}

// Consulta el estatus de UNA factura en Hacienda y lo GUARDA. Reutilizable desde
// la ruta del tenant y desde el panel admin (reintento por fila en la bitácora).
export async function refreshInvoiceStatus(
  tenantId: string, invoiceId: string,
  /**
   * `enviarCorreo: false` para las COMPROBACIONES EN LOTE.
   *
   * Consultar el estado de doscientas facturas no puede disparar doscientos
   * correos a clientes que ya los recibieron hace semanas. Comprobar es mirar,
   * no reenviar.
   */
  opts: { enviarCorreo?: boolean } = {},
): Promise<{ fe_status: string; ind_estado: any; error: any }> {
  const cfg = await loadFEConfig(tenantId);
  const provider = 'alanube';
  const env = cfg.environment === 'sandbox' ? 'sandbox' : 'production'; // default producción

  const { data: inv } = await db.from('invoices')
    .select('id, invoice_number, fe_clave, fe_consecutivo, document_type').eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
  if (!(inv as any)?.fe_clave) throw new Error('La factura no fue emitida');

  let fe_status = 'sent';
  const patch: Record<string, any> = { updated_at: new Date().toISOString() };
  let indEstado: any = null, errDetail: any = null;
  {
    const docId = (inv as any).fe_consecutivo;
    if (!docId) throw new Error('No hay id de documento de Alanube para consultar. Volvé a emitir.');
    const r = await alanubeDocStatus(alanube.forTenant(cfg), docId, { kind: feKindOf((inv as any).document_type), companyId: feCompanyId(cfg) });
    fe_status = r.status; indEstado = r.rawStatus; errDetail = r.error;
    patch.fe_status = fe_status;
    patch.fe_error = r.error;
    patch.fe_response = r.raw;
    if (r.clave && /^\d{50}$/.test(String(r.clave)) && r.clave !== (inv as any).fe_clave) {
      patch.fe_clave = r.clave;
    }
  }
  let upd = await db.from('invoices').update(patch).eq('id', invoiceId).eq('tenant_id', tenantId);
  if (upd.error && /fe_response|fe_request/.test(upd.error.message)) {
    const { fe_response, fe_request, ...rest } = patch;   // migración 55 sin correr
    upd = await db.from('invoices').update(rest).eq('id', invoiceId).eq('tenant_id', tenantId);
  }
  // Con await: en Vercel la función se congela al responder, y un envío
  // lanzado sin esperar quedaba a medias (sin correo y sin marcar).
  if (fe_status === 'accepted' && opts.enviarCorreo !== false) {
    await autoSendComprobanteToCustomer(tenantId, invoiceId);
  }
  let consecutivo_bumped: number | null = null;
  if (fe_status === 'rejected' || fe_status === 'error') {
    const docLabel = `#${(inv as any)?.invoice_number ?? invoiceId}`;
    // Mensaje LEGIBLE (no el texto crudo con códigos y comillas dobles de Hacienda).
    void notifyFeError(tenantId, docLabel,
      cleanHaciendaError(errDetail) || 'Comprobante rechazado por Hacienda').catch(() => {});
    // Rechazo por consecutivo ya usado (-99): subir el piso para que el próximo no choque.
    consecutivo_bumped = await bumpConsecutivoOnDuplicate(
      tenantId, cfg, (inv as any)?.document_type, errDetail ?? patch.fe_error);
  }
  return { fe_status, ind_estado: indEstado, error: errDetail, consecutivo_bumped } as any;
}

/** Estado de una NOTA de crédito/débito. Es un documento PROPIO ante Hacienda:
 *  se consulta por su id de documento y se guarda en fe_nc_status/fe_nd_status.
 *  Con Alanube el estado llega por webhook: no guardamos el id del documento de la
 *  nota, así que se informa en vez de fallar. */
export async function refreshNoteStatus(
  tenantId: string, invoiceId: string, kind: 'nc' | 'nd',
): Promise<{ fe_status: string; ind_estado: any; error: any; note: string | null }> {
  const cfg = await loadFEConfig(tenantId);
  const claveCol  = kind === 'nc' ? 'fe_nc_clave'  : 'fe_nd_clave';
  const statusCol = kind === 'nc' ? 'fe_nc_status' : 'fe_nd_status';

  const { data: inv } = await db.from('invoices')
    .select(`id, ${claveCol}, ${statusCol}`).eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
  const clave = String((inv as any)?.[claveCol] ?? '').replace(/\D/g, '');
  const label = kind === 'nc' ? 'nota de crédito' : 'nota de débito';
  if (!clave) throw new Error(`Esta factura no tiene ${label} emitida.`);

  // Alanube: se consulta con el id del documento (ULID). Se prueban, en orden:
  // el id guardado al emitir, y si no hay, lo que esté en la columna de clave
  // (cuando Alanube no devolvió la clave, ahí quedó el propio id).
  const docCol = kind === 'nc' ? 'fe_nc_doc_id' : 'fe_nd_doc_id';
  let storedId: string | null = null;
  try {
    const { data: r2 } = await db.from('invoices').select(docCol).eq('id', invoiceId).maybeSingle();
    storedId = (r2 as any)?.[docCol] ?? null;
  } catch { /* migración 75 sin correr */ }
  const rawClave = String((inv as any)?.[claveCol] ?? '');
  const candidates = [storedId, /^\d{50}$/.test(rawClave) ? null : rawClave].filter(Boolean) as string[];

  if (candidates.length === 0) {
    return {
      fe_status: String((inv as any)?.[statusCol] ?? 'sent'),
      ind_estado: null, error: null,
      note: `No se guardó el id de documento de esta ${label} (se emitió antes de la migración 75), `
        + `así que no se puede reconsultar en Alanube. Su estado se actualiza cuando llega el webhook. `
        + `Si quedó trabada, verificá la clave ${rawClave} directamente en Hacienda (ATV).`,
    };
  }

  const client = alanube.forTenant(cfg);
  let last: any = null;
  for (const docId of candidates) {
    try {
      const r = await alanubeDocStatus(client, docId, { kind: 'credit-note', companyId: feCompanyId(cfg) });
      await db.from('invoices').update({ [statusCol]: r.status, updated_at: new Date().toISOString() })
        .eq('id', invoiceId).eq('tenant_id', tenantId);
      return { fe_status: r.status, ind_estado: r.rawStatus, error: r.error, note: null };
    } catch (e: any) { last = e; }
  }
  return {
    fe_status: String((inv as any)?.[statusCol] ?? 'sent'),
    ind_estado: null, error: last?.message ?? null,
    note: `Alanube no devolvió el estado de esta ${label}: ${last?.message ?? 'documento no encontrado'}. `
      + 'Se actualizará cuando llegue el webhook.',
  };
  
}

// POST /refresh-status — consulta el estatus de una factura por su Clave y lo GUARDA.
hacienda.post('/refresh-status', async (c) => {
  try {
    const { invoice_id } = await c.req.json().catch(() => ({}));
    if (!invoice_id) return fail(c, 'Falta invoice_id', 422);
    return ok(c, await refreshInvoiceStatus(c.get('tenantId'), invoice_id));
  } catch (err: any) {
    const status = err instanceof AlanubeError ? ((err as any).status ?? 500) : 500;
    return fail(c, err.message, status);
  }
});

// POST /refresh-pending — consulta en Hacienda TODOS los comprobantes en proceso
// (fe_status='sent') y actualiza su estado. Para que FE Facturas no se quede en
// "pendiente" sin que nadie consulte uno por uno.
/**
 * POST /receive-emails — LEER EL CORREO AHORA, a pedido del usuario.
 *
 * ── Por qué hace falta ─────────────────────────────────────────────────────
 * La lectura del correo vivía SOLO en un cron externo. Eso tiene dos agujeros
 * que el negocio ve como «no carga todas las facturas»:
 *
 *  1. Si el cron se cae —o alguien lo pausa, o se le vence el servicio— nadie
 *     se entera: la bandeja simplemente deja de crecer. Pasó: el último correo
 *     examinado de una instalación quedó en las 18:45 del día anterior.
 *  2. Cada corrida tiene presupuesto de tiempo (unos 22 s). Cuando entran
 *     muchos correos de golpe, una corrida mira los más nuevos y los demás
 *     esperan la corrida siguiente, 15 minutos después. Mientras tanto, esas
 *     facturas «no cargan» y no hay forma de apurarlas.
 *
 * Con esto el usuario puede leer el correo cuando quiera, y la pantalla sabe
 * CUÁNTOS quedaron sin mirar para volver a llamar hasta terminar.
 *
 * Solo dueño o admin: lee un buzón compartido por todos los negocios y cuesta
 * tiempo de servidor. Y con una espera mínima entre llamadas, porque tocar un
 * botón diez veces no lee el correo diez veces más rápido: solo castiga al
 * servidor de correo.
 */
const ULTIMA_LECTURA = new Map<string, number>();
const ESPERA_ENTRE_LECTURAS_MS = 20_000;

hacienda.post('/receive-emails', async (c) => {
  try {
    if (!['owner', 'admin'].includes(String(c.get('role')))) {
      return fail(c, 'Solo el dueño o un admin puede leer el correo de recepción', 403);
    }
    const tenantId = c.get('tenantId');
    const ahora = Date.now();
    const ultima = ULTIMA_LECTURA.get(tenantId) ?? 0;
    const falta = ESPERA_ENTRE_LECTURAS_MS - (ahora - ultima);
    if (falta > 0) {
      return fail(c, `Esperá ${Math.ceil(falta / 1000)} segundos: la lectura anterior acaba de correr.`, 429);
    }
    ULTIMA_LECTURA.set(tenantId, ahora);

    const { fetchAndProcessReceivedEmails } = await import('../services/receivedEmails.js');
    /* 20 s: debajo del corte del servidor, y le deja aire a la respuesta. */
    const r = await fetchAndProcessReceivedEmails({ presupuestoMs: 20_000 });
    return ok(c, r);
  } catch (err: any) {
    return fail(c, err?.message ?? 'No se pudo leer el correo', 500);
  }
});

hacienda.post('/refresh-pending', async (c) => {
  const inicio = Date.now();
  try {
    const tenantId = c.get('tenantId');
    const cfg = await loadFEConfig(tenantId);
    const provider = 'alanube';
    const env = cfg.environment === 'sandbox' ? 'sandbox' : 'production'; // default producción

    const { data: pend } = await db.from('invoices')
      .select('id, fe_clave, fe_consecutivo, document_type')
      .eq('tenant_id', tenantId).eq('fe_status', 'sent').not('fe_clave', 'is', null)
      .order('issued_at', { ascending: false }).limit(60);

    let updated = 0;
    // Los envíos corren en paralelo con la consulta y se esperan al final: en
    // Vercel, lo que no termine antes de responder se pierde.
    const sends: Promise<unknown>[] = [];
    for (const inv of (pend ?? []) as any[]) {
      try {
        let fe_status = 'sent';
        const patch: Record<string, any> = { updated_at: new Date().toISOString() };
        if (!inv.fe_consecutivo) continue;   // sin id de Alanube no podemos consultar
        {
          const kind = feKindOf(inv.document_type);
          const r = await alanubeDocStatus(alanube.forTenant(cfg), inv.fe_consecutivo, { kind, companyId: feCompanyId(cfg) });
          fe_status = r.status;
          patch.fe_error = r.error;    // motivo del rechazo (si lo hay)
          patch.fe_response = r.raw;   // respuesta cruda para depurar el estado
          if (r.clave && /^\d{50}$/.test(String(r.clave)) && r.clave !== inv.fe_clave) patch.fe_clave = r.clave;
        }
        if (fe_status !== 'sent' || patch.fe_clave) {
          patch.fe_status = fe_status;
          await db.from('invoices').update(patch).eq('id', inv.id).eq('tenant_id', tenantId);
          updated++;
          // Al ACEPTARSE, enviar el comprobante completo al cliente.
          if (fe_status === 'accepted') sends.push(autoSendComprobanteToCustomer(tenantId, inv.id));
        }
      } catch { /* seguir con los demás */ }
    }
    await Promise.allSettled(sends);

    /**
     * De paso, los correos que no salieron al primer intento.
     *
     * Es la pantalla donde se mira si un comprobante llegó: tiene sentido que
     * al actualizarla se reintente lo que quedó pendiente, sin esperar al cron.
     * Solo con el tiempo que sobre —el servidor corta a los 30 s—.
     */
    let correos: Awaited<ReturnType<typeof reintentarCorreosPendientes>> | null = null;
    const restante = 24_000 - (Date.now() - inicio);
    if (restante > 4_000) {
      try {
        correos = await reintentarCorreosPendientes({ tenantId, limite: 10, presupuestoMs: Math.min(10_000, restante) });
      } catch (e: any) { console.warn('[refresh-pending] reintento de correos:', e?.message); }
    }
    return ok(c, { updated, correos });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /emit — emite un documento electrónico (tiquete/factura) a Hacienda vía
// Alanube a partir de una factura existente. body: { invoice_id }.
// Núcleo de emisión de UNA factura ya creada. Reutilizado por el POS (/emit) y por
// la re-emisión desde el panel admin. `opts.renumber` reasigna el consecutivo
// respetando el piso configurado en Datos de FE y limpia el estado FE previo (para
// re-enviar una factura que salió con el consecutivo equivocado).
export async function emitInvoiceCore(
  c: any,
  tenantId: string,
  invoice_id: string | undefined,
  opts: {
    debug?: boolean; renumber?: boolean;
    /** Consecutivo de Hacienda EXACTO a usar (re-emisión desde el panel admin).
     *  Sin esto solo se puede tomar «el siguiente», que es justo el que Hacienda
     *  ya rechazó cuando el contador quedó atrasado. */
    consecutivo?: number;
  } = {},
): Promise<Response> {
  const debug = opts.debug === true;
  try {
    if (!invoice_id) return fail(c, 'Falta invoice_id', 422);

    const cfg = await loadFEConfig(tenantId);
    // Demo: comprobantes ficticios, sin cédula ni empresa en el proveedor.
    // Ver `services/feDemo.ts`; es el mismo criterio del POS electrónico.
    const demo = await esTenantDemo(tenantId);
    const provider = 'alanube';
    if (!demo) {
      if (!cfg.enabled) return fail(c, 'La facturación electrónica no está activada', 409);
      // Se acepta el id del AMBIENTE activo (o el legacy). Con empresas asociadas el
      // id es obligatorio: es lo que le dice a Alanube con cuál emisor firmar.
      if (provider === 'alanube' && !feCompanyId(cfg)) return fail(c, 'La empresa no está dada de alta en Alanube. Usá «Crear empresa en Alanube».', 422);
    }
    const env = cfg.environment === 'sandbox' ? 'sandbox' : 'production'; // default producción

    // Factura + ítems.
    const { data: inv } = await db.from('invoices')
      .select('*, invoice_items(*)').eq('id', invoice_id).eq('tenant_id', tenantId).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);
    if ((inv as any).fe_clave && !opts.renumber) return fail(c, 'La factura ya fue emitida', 409);

    // Re-emisión (admin): asigna el SIGUIENTE consecutivo disponible (respetando el
    // piso configurado en Datos de FE) y limpia el estado FE previo, para volver a
    // enviar la MISMA factura. Se toma un número nuevo SIEMPRE que la factura ya
    // haya sido transmitida (tiene clave, aunque haya sido rechazada): en Hacienda
    // un consecutivo ya enviado queda "quemado" y no se puede reutilizar.
    if (opts.renumber) {
      const floor = configuredNextConsecutivo(cfg, (inv as any).document_type);
      const clearFE = {
        fe_clave: null, fe_consecutivo: null, fe_status: null, fe_situacion: null,
        fe_error: null, fe_request: null, fe_response: null, fe_environment: null,
      };
      // nextInvoiceNumber incluye la factura actual en el máximo, así que devuelve
      // el siguiente número: si salió con 1 → sube al piso (643); si salió con 670
      // (rechazada) → 671.
      let newNum = await nextInvoiceNumber(tenantId, 0, floor);
      for (let attempt = 0; attempt < 8; attempt++) {
        const { error } = await db.from('invoices').update({ ...clearFE, invoice_number: newNum })
          .eq('id', invoice_id).eq('tenant_id', tenantId);
        if (!error) { (inv as any).invoice_number = newNum; break; }
        if (!(String((error as any)?.code) === '23505' || /duplicate/i.test((error as any)?.message ?? ''))) break;
        newNum = await nextInvoiceNumber(tenantId, attempt + 1, floor);
      }
      (inv as any).fe_clave = null;
    }

    const allItems: any[] = (inv as any).invoice_items ?? [];
    const pids = [...new Set(allItems.map(it => it.product_id).filter(Boolean))];
    const prodMap = new Map<string, any>();
    if (pids.length > 0) {
      const { data: prods } = await db.from('products')
        .select('id, name, sku, cabys_code, iva_rate, exclude_from_fe, unit_type:unit_types(abbreviation)').in('id', pids as string[]);
      for (const p of prods ?? []) prodMap.set((p as any).id, p);
    }
    // No se envían a Hacienda los productos SIN PRECIO (precio 0) ni los marcados
    // "no enviar a Hacienda" QUE ADEMÁS no se cobraron. Igual quedan en la venta
    // y en el ticket.
    const priceOfLine = (it: any) => {
      const qty = Number(it.quantity) || 0;
      const net = Number(it.subtotal ?? 0);
      // Precio EFECTIVO: es el que termina en `unitPrice` del comprobante.
      return qty > 0 && net > 0 ? net / qty : Number(it.unit_price) || 0;
    };
    // La REGALÍA (precio efectivo 0 pero con precio de lista) sí se declara: va
    // como bonificación, con su precio y un descuento del 100%. Solo se saca lo
    // que no tiene ningún precio con qué declararse.
    const declarable = (it: any) =>
      priceOfLine(it) > 0 || Number(it.unit_price) > 0;
    /* La marca «no enviar a Hacienda» solo saca líneas que no se cobraron: ver
       `services/feExclusion`. */
    const fuera = (it: any) =>
      fueraDelComprobante(priceOfLine(it), !!prodMap.get(it.product_id)?.exclude_from_fe);
    const items = allItems.filter((it: any) => declarable(it) && !fuera(it));
    // Lo que quedó fuera se avisa: si no, el negocio descubre meses después que
    // esas líneas nunca se declararon.
    const sinPrecio = allItems
      .filter((it: any) => !declarable(it) && !fuera(it))
      .map((it: any) => prodMap.get(it.product_id)?.name ?? it.product_name ?? 'Producto');
    const defaultCabys = String(cfg.default_cabys ?? '').replace(/\D/g, '') || null;
    const lines: FELine[] = items.map((it: any) => {
      const p = prodMap.get(it.product_id) ?? {};
      return {
        // Ad-hoc (sin producto en catálogo): usa el nombre guardado en el ítem.
        product_name: p.name ?? it.product_name ?? 'Producto',
        sku: p.sku ?? null,
        quantity: Number(it.quantity),
        unit_price: Number(it.unit_price),
        subtotal: Number(it.subtotal),
        cabys_code: (p.cabys_code ? String(p.cabys_code).replace(/\D/g, '') : '') || defaultCabys,
        /**
         * La tasa de la LÍNEA manda sobre la del producto.
         *
         * Una línea sin producto —el «Servicio 10%» del restaurante, un
         * producto rápido— no tenía de dónde sacarla y se declaraba al 0 %:
         * se cobraba el IVA y el comprobante iba exento, con su total
         * distinto al de la factura. La línea guarda con qué tasa se cobró
         * (migración 142) y eso es lo que se declara.
         */
        iva_rate: it.iva_rate != null ? Number(it.iva_rate) : (p.iva_rate ?? 0),
        unit: (p.unit_type?.abbreviation) ?? 'Unid',
      };
    }).filter((l: FELine) => Number(l.quantity) > 0 && l.product_name);
    // Marca la factura con estado 'error' y devuelve el fallo (así en FE Facturas
    // aparece como ERROR y no como pendiente/en proceso).
    const failFE = async (msg: string) => {
      try {
        await db.from('invoices').update({ fe_status: 'error', fe_error: msg })
          .eq('id', invoice_id!).eq('tenant_id', tenantId);
      } catch { /* ignore */ }
      // Aviso al dueño por WhatsApp (fire-and-forget, no bloquea la respuesta).
      const docLabel = `#${(inv as any)?.invoice_number ?? invoice_id}`;
      void notifyFeError(tenantId, docLabel, msg).catch(() => {});
      return fail(c, msg, 422);
    };

    /**
     * Sin líneas no se puede emitir — pero el porqué cambia qué hay que hacer.
     *
     * «No tiene líneas» tapaba tres situaciones muy distintas: una factura que
     * quedó sin detalle guardado (no se arregla desde la pantalla, hay que
     * rehacer la venta), todos los productos marcados «no enviar a Hacienda», o
     * todo a precio cero. Sin distinguirlas, el usuario reintentaba para siempre.
     */
    if (lines.length === 0) {
      if (allItems.length === 0) {
        return await failFE(
          'Esta factura quedó guardada SIN líneas de detalle, así que no hay qué emitir. '
          + 'No se arregla reintentando: hay que anularla y volver a hacer la venta.');
      }
      const excluidos = allItems.filter((it: any) => fuera(it)).length;
      if (excluidos === allItems.length) {
        return await failFE(
          `Los ${excluidos} producto(s) de esta factura se dieron en ₡0 y están marcados `
          + '«no enviar a Hacienda», así que no queda ninguna línea para el comprobante. '
          + 'Quitá esa marca en el producto si sí se debe declarar.');
      }
      if (sinPrecio.length > 0) {
        return await failFE(
          `Todas las líneas quedaron en precio cero y no se pueden declarar: ${sinPrecio.slice(0, 5).join(', ')}`
          + `${sinPrecio.length > 5 ? ` y ${sinPrecio.length - 5} más` : ''}.`);
      }
      /**
       * Las líneas ESTÁN guardadas pero ninguna sobrevivió a los filtros.
       *
       * Un mensaje genérico acá no sirve: la factura se ve completa en el PDF y
       * en el tiquete, así que decir «no tiene líneas» parece falso y no deja
       * nada que corregir. Se muestra el conteo de cada filtro y las primeras
       * líneas con sus valores, que es lo que dice cuál es el problema.
       */
      const conCantidadCero = allItems.filter((it: any) => !(Number(it.quantity) > 0));
      const muestra = allItems.slice(0, 3).map((it: any) => {
        const p = prodMap.get(it.product_id) ?? {};
        return `«${p.name ?? it.product_name ?? '?'}» cant=${it.quantity} precio=${it.unit_price} subtotal=${it.subtotal}`;
      }).join(' · ');
      return await failFE(
        `La factura tiene ${allItems.length} línea(s) guardadas, pero ninguna se puede declarar.\n\n`
        + `• Con cantidad 0 o inválida: ${conCantidadCero.length}\n`
        + `• Marcadas «no enviar a Hacienda»: ${excluidos}\n`
        + `• Sin precio: ${sinPrecio.length}\n\n`
        + `Primeras líneas: ${muestra}`);
    }

    // Hacienda exige CodigoCABYS en cada línea. Avisar con nombre del producto.
    // En una DEMO se rellena en vez de frenar: ver `CABYS_DEMO`.
    const sinCabys = lines.filter((l: FELine) => !l.cabys_code);
    if (sinCabys.length > 0) {
      if (demo) {
        for (const l of sinCabys) (l as any).cabys_code = CABYS_DEMO;
      } else {
        const nombres = [...new Set(sinCabys.map((l: FELine) => l.product_name))].join(', ');
        return await failFE(`Estos productos no tienen código CABYS: ${nombres}. Asignáselo en el producto (o configurá un CABYS por defecto en Facturación Electrónica).`);
      }
    }

    // Receptor (cliente), opcional para tiquete.
    let receptor: any = null;
    if ((inv as any).customer_id) {
      const { data: cust } = await db.from('customers')
        .select('name, identification_type, identification, email, province_code, canton_code, district_code, address')
        .eq('id', (inv as any).customer_id).maybeSingle();
      receptor = cust ?? null;
    } else if ((inv as any).customer_name) {
      receptor = { name: (inv as any).customer_name };
    }

    const emisor = {
      identification_type: cfg.emisor_identification_type ?? '02',
      identification: cfg.emisor_identification ?? '',
      name: cfg.emisor_name ?? '',
      commercial_name: cfg.emisor_commercial_name ?? '',
      province_code: cfg.emisor_province_code ?? '',
      canton_code: cfg.emisor_canton_code ?? '',
      district_code: cfg.emisor_district_code ?? '',
      address: cfg.emisor_address ?? '',
      phone: cfg.emisor_phone ?? '',
      email: cfg.emisor_email ?? '',
      economic_activity_code: cfg.economic_activity_code ?? '',
      proveedor_sistemas: (await globalProveedorSistemas()) || cfg.proveedor_sistemas || '',
    };

    // Tipo de comprobante según lo elegido en el POS (columna document_type):
    //   factura_electronica → 01 · tiquete_electronico/ticket → 04.
    // La factura exige receptor identificado (cédula), si no la rechaza Hacienda.
    const receptorConCedula = !!(receptor?.identification && receptor?.identification_type);
    const tipoDoc = (inv as any).document_type === 'factura_electronica' ? '01' : '04';
    if (tipoDoc === '01' && !receptorConCedula) {
      return await failFE('Para emitir Factura Electrónica el cliente debe tener cédula (identificación). Seleccioná un cliente registrado con identificación o emití como tiquete.');
    }

    // Consecutivo de Hacienda: el siguiente de la serie, salvo que el admin haya
    // pedido uno concreto al re-emitir (porque el contador quedó atrasado y
    // Hacienda rechazó el que tocaba). Se resuelve acá para que los dos
    // proveedores usen exactamente el mismo criterio.
    const forcedConsec = Number(opts.consecutivo) > 0 ? Math.floor(Number(opts.consecutivo)) : 0;
    const takeConsecutivo = (sucursal: string, terminal: string): Promise<string> =>
      forcedConsec
        ? forceConsecutivo(tenantId, tipoDoc, forcedConsec, sucursal, terminal)
        : reserveConsecutivo(
            tenantId, tipoDoc, configuredNextConsecutivo(cfg, (inv as any).document_type),
            sucursal, terminal);

    // ── Emisión por ALANUBE ───────────────────────────────────────────────────
    {
      const kind = tipoDoc === '01' ? 'invoice' : 'ticket';
      // Consecutivo PROPIO del tipo. Antes iba el número interno de la factura,
      // así que factura y tiquete compartían secuencia y las notas heredaban el
      // número del documento que corrigen.
      // ¿Hay regalías? Entonces el documento lleva descuento por línea, y el
      // nombre de esos campos cambia entre versiones de la API de Alanube. Se
      // arranca por la forma que ya funcionó en este negocio (si hay una guardada).
      const hasBonus = lines.some(l => {
        const q = Number(l.quantity) || 0;
        const net = Number(l.subtotal ?? 0);
        return (q > 0 ? net / q : net) <= 0 && Number(l.unit_price) > 0;
      });
      const savedShape = Number(cfg.alanube_discount_shape ?? 0) || 0;
      /**
       * ¿La factura lleva nota? Entonces el comprobante lleva `Otros`.
       *
       * La nota se queda en nuestra base y no aparecía ni en el XML ni en el PDF
       * que arma Alanube —los dos los genera él con lo que le mandamos—, así que
       * el cliente recibía el comprobante sin el detalle que le habían escrito.
       * El nombre de las propiedades de ese bloque no está documentado, así que
       * se aprende igual que el del descuento (ver `NOTE_SHAPES`).
       */
      const hasNote = String((inv as any).notes ?? '').trim().length > 0;
      const savedNote = Number(cfg.alanube_note_shape ?? 0) || 0;
      const consecReservado = await takeConsecutivo(String(cfg.sucursal ?? '1'), terminalOf(c, cfg));
      if (demo) {
        // Sin XML ni correo: no hay comprobante que guardar ni que mandar.
        const { clave, consecutivo } = await marcarComprobanteDemo(tenantId, invoice_id, {
          tipoDoc, consecutivo: consecReservado,
          cedula: cfg.emisor_identification, sucursal: cfg.sucursal, terminal: terminalOf(c, cfg),
          documento: buildAlanubeDocument(emisor, inv as any, lines, receptor, {
            tipoDoc, headquarters: cfg.sucursal, terminal: terminalOf(c, cfg),
            numberOfDocument: consecReservado,
          }),
        });
        return ok(c, {
          ok: true, demo: true, provider: 'demo', clave, consecutivo,
          aviso: 'Comprobante de demostración: no se envió a Hacienda',
        });
      }
      const buildDoc = (shapeIdx: number, noteIdx: number = savedNote) => buildAlanubeDocument(emisor, inv as any, lines, receptor, {
        tipoDoc,
        headquarters: cfg.sucursal, terminal: terminalOf(c, cfg),
        // El consecutivo se reserva UNA vez: reintentar la forma del descuento no
        // puede quemar numeración (Hacienda rechaza los saltos con -99).
        numberOfDocument: consecReservado,
        discountShape: shapeIdx,
        noteShape: noteIdx,
        // Empresa emisora en Alanube según el ambiente (para que emita el tenant y
        // no la 'main' de la cuenta). Sin id, Alanube usa la main por defecto.
        senderId: (String(cfg.environment ?? 'production') === 'sandbox'
          ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id,
      });

      let doc = buildDoc(savedShape);
      if (debug) {
        return ok(c, { provider: 'alanube', environment: env, kind, company_id: cfg.alanube_company_id, payload: doc });
      }
      let resp: any;
      try {
        // Orden de intentos: la forma guardada primero, después las demás. Solo
        // se reintenta cuando hay bonificación y el error habla del descuento —
        // un 400 de validación significa que el documento NO se creó, así que no
        // se duplica nada.
        const shapes = hasBonus
          ? [savedShape, ...DISCOUNT_SHAPES.map((_, i) => i).filter(i => i !== savedShape)]
          : [savedShape];
        // Formas del bloque de notas, la guardada primero. La última de la lista
        // es «sin notas»: una observación no puede dejar la venta sin facturar.
        const notas = hasNote
          ? [savedNote, ...NOTE_SHAPES.map((_, i) => i).filter(i => i !== savedNote)]
          : [savedNote];
        let lastErr: any = null;
        let di = 0, ni = 0;
        for (let intento = 0; intento < shapes.length + notas.length; intento++) {
          doc = buildDoc(shapes[di], notas[ni]);
          try {
            resp = await alanube.forTenant(cfg).emitDocument(kind as any, doc, feCompanyId(cfg), { asCompany: cfg.alanube_company_type === 'associated' });
            // Se recuerda lo que funcionó, para que la próxima venta igual salga
            // al primer intento.
            const aprendido: Record<string, any> = {};
            if (shapes[di] !== savedShape) aprendido.alanube_discount_shape = shapes[di];
            if (notas[ni] !== savedNote) aprendido.alanube_note_shape = notas[ni];
            if (Object.keys(aprendido).length > 0) {
              await db.from('settings').update({
                config: { ...cfg, ...aprendido }, updated_at: new Date().toISOString(),
              }).eq('tenant_id', tenantId).eq('type', 'electronic-invoice').then(() => {}, () => {});
            }
            lastErr = null;
            break;
          } catch (e: any) {
            lastErr = e;
            const msg = e instanceof AlanubeError ? e.message : (e?.message ?? '');
            // Un 400 de validación significa que el documento NO se creó: se puede
            // reintentar cambiando la forma del bloque del que se queja, sin
            // riesgo de duplicar ni de quemar numeración.
            if (hasBonus && isDiscountShapeError(msg) && di + 1 < shapes.length) { di++; continue; }
            if (hasNote && isNoteShapeError(msg) && ni + 1 < notas.length) { ni++; continue; }
            break;
          }
        }
        if (lastErr) throw lastErr;
      } catch (e: any) {
        // Guardar el JSON enviado para poder verlo en la bitácora aunque falle.
        await db.from('invoices').update({ fe_request: doc }).eq('id', invoice_id).eq('tenant_id', tenantId).then(() => {}, () => {});
        return await failFE(e instanceof AlanubeError ? friendlyAlanubeError(e.message) : (e?.message ?? 'Error emitiendo con Alanube'));
      }
      // La respuesta viene envuelta según el tipo: { ticket|invoice|creditNote: {
      //   id (ULID), key (clave 50 díg de Hacienda), status } }.
      const docObj = resp?.ticket ?? resp?.invoice ?? resp?.creditNote ?? resp?.document ?? resp?.data ?? resp;
      const docId = docObj?.id ?? deepFind(resp, /(^id$|_id$|documentId$)/i, 10) ?? null;
      const clave = docObj?.key ?? docObj?.clave ?? deepFind(resp, /(clave|^key$)/i, 40) ?? null;
      const alanubeStatus = docObj?.status ?? null;   // REGISTERED, ACCEPTED, REJECTED…
      await db.from('invoices').update({
        fe_clave: clave ?? docId,           // preferimos la clave real de Hacienda
        fe_consecutivo: docId,              // id ULID de Alanube (para consultar estado)
        fe_status: 'sent',
        fe_situacion: '1',
        fe_environment: env,                // ambiente (production/sandbox) del comprobante
        fe_error: null,
        fe_request: doc,                    // JSON enviado (para la bitácora)
        fe_response: resp,                  // respuesta de Alanube/Hacienda
        document_type: tipoDoc === '01' ? 'factura_electronica' : 'tiquete_electronico',
        sale_condition: (inv as any).payment_method === 'credit' ? '02' : '01',
        updated_at: new Date().toISOString(),
      }).eq('id', invoice_id).eq('tenant_id', tenantId);

      /**
       * El XML firmado SÍ existe desde ya: se guarda en el momento de la venta.
       *
       * Plazo corto a propósito: el cajero está esperando esta respuesta para
       * seguir cobrando. Si Alanube tarda, se sigue sin él y se guarda al
       * aceptarse el comprobante.
       */
      await guardarXmlDelComprobante(tenantId, invoice_id, { plazoMs: 3_500 });

      /**
       * El correo al cliente sale AL EMITIR, no cuando Hacienda responde.
       *
       * Antes se esperaba la aceptación: el cliente se iba de la tienda sin su
       * comprobante y lo recibía minutos —u horas— después, o nunca si el aviso
       * de Hacienda se perdía. El XML firmado ya existe en este punto, que es lo
       * que el cliente necesita guardar.
       *
       * Va sin bloquear el cobro (el cajero no espera al correo) y SOLO si el
       * XML ya está: si todavía no, no se manda un correo a medias — lo toma el
       * envío al aceptarse, que sigue funcionando igual. Así el cliente recibe
       * un solo correo, no dos.
       */
      void autoSendComprobanteToCustomer(tenantId, invoice_id, { soloConXml: true })
        .catch(() => {});

      void maybeNotifyQuotaLow(tenantId);
      return ok(c, {
        ok: true, provider: 'alanube', clave, alanube_doc_id: docId,
        alanube_status: alanubeStatus, tipo: tipoDoc, response: resp,
        ...(sinPrecio.length ? { warning: `Sin precio de venta: no se pudieron declarar a Hacienda: ${[...new Set(sinPrecio)].join(', ')}.` } : {}),
      });
    }

  } catch (err: any) {
    const status = err instanceof AlanubeError ? ((err as any).status ?? 500) : 500;
    const friendly = friendlyFEError(err.message);
    // Guardar el error (claro) en la factura para diagnóstico.
    if (invoice_id) {
      try {
        await db.from('invoices').update({ fe_status: 'error', fe_error: friendly })
          .eq('id', invoice_id).eq('tenant_id', tenantId);
      } catch { /* ignore */ }
    }
    return fail(c, friendly, status);
  }
}

hacienda.post('/emit', async (c) => {
  const tenantId = c.get('tenantId');
  const body = await c.req.json().catch(() => ({} as any));
  return emitInvoiceCore(c, tenantId, body?.invoice_id, { debug: body?.debug === true });
});

// POST /credit-note — emite una Nota de Crédito (03) que ANULA una factura ya
// emitida. body: { invoice_id, reason? }.
hacienda.post('/credit-note', async (c) => {
  const body = await c.req.json().catch(() => ({} as any));
  return emitCreditNoteCore(c, c.get('tenantId'), body?.invoice_id, body?.reason);
});

/** Emite la Nota de Crédito de anulación de una factura. Extraída de la ruta para
 *  poder reusarla desde el panel admin (anulación en lote). */
export async function emitCreditNoteCore(
  c: any, tenantId: string, invoiceId: string | undefined, reason?: string,
  opts?: { companyIdOverride?: string | null },
): Promise<Response> {
  const invoice_id = invoiceId;
  // Id de empresa de Alanube a usar para ESTA nota. Sirve cuando la empresa se
  // volvió a crear (id nuevo) y la config todavía tiene el anterior.
  const companyOverride = String(opts?.companyIdOverride ?? '').trim() || null;
  {
  try {
    if (!invoice_id) return fail(c, 'Falta invoice_id', 422);

    const cfg = await loadFEConfig(tenantId);
    const provider = 'alanube';
    const alanubeCompanyId = companyOverride ?? (String(cfg.environment ?? 'production') === 'sandbox'
      ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id;
    if (provider === 'alanube' && !alanubeCompanyId) return fail(c, 'La empresa no está dada de alta en Alanube.', 422);
    const env = cfg.environment === 'sandbox' ? 'sandbox' : 'production'; // default producción

    const { data: inv } = await db.from('invoices')
      .select('*, invoice_items(*)').eq('id', invoice_id).eq('tenant_id', tenantId).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);
    if (!(inv as any).fe_clave) return fail(c, 'La factura no fue emitida electrónicamente', 422);
    if ((inv as any).fe_nc_clave) return fail(c, 'La factura ya tiene una nota de crédito', 409);

    // Líneas (mismas que la factura original).
    const items: any[] = (inv as any).invoice_items ?? [];
    const pids = [...new Set(items.map(it => it.product_id).filter(Boolean))];
    const prodMap = new Map<string, any>();
    if (pids.length > 0) {
      const { data: prods } = await db.from('products')
        .select('id, name, sku, cabys_code, iva_rate, exclude_from_fe, unit_type:unit_types(abbreviation)').in('id', pids as string[]);
      for (const p of prods ?? []) prodMap.set((p as any).id, p);
    }
    const lines: FELine[] = items
      .filter((it: any) => {
        // Precio EFECTIVO (subtotal ÷ cantidad): es el que va en `unitPrice`, y
        // Hacienda rechaza el cero.
        const qty = Number(it.quantity) || 0;
        const net = Number(it.subtotal ?? 0);
        const price = qty > 0 && net > 0 ? net / qty : Number(it.unit_price) || 0;
        /* La marca «no enviar a Hacienda» NO se consulta acá: `price > 0` ya
           deja fuera lo que no se cobró, y una nota que omita una línea que sí
           se declaró en la factura no cancela el monto completo. */
        return price > 0;
      })
      .map((it: any) => {
      const p = prodMap.get(it.product_id) ?? {};
      return {
        product_name: p.name ?? 'Producto', sku: p.sku ?? null,
        quantity: Number(it.quantity), unit_price: Number(it.unit_price), subtotal: Number(it.subtotal),
        cabys_code: p.cabys_code ?? null, iva_rate: p.iva_rate ?? 0,
        unit: (p.unit_type?.abbreviation) ?? 'Unid',
      };
    }).filter((l: FELine) => Number(l.quantity) > 0 && l.product_name);
    if (lines.length === 0) return fail(c, 'La factura no tiene líneas', 422);

    let receptor: any = null;
    if ((inv as any).customer_id) {
      const { data: cust } = await db.from('customers')
        .select('name, identification_type, identification, email, province_code, canton_code, district_code, address')
        .eq('id', (inv as any).customer_id).maybeSingle();
      receptor = cust ?? null;
    } else if ((inv as any).customer_name) receptor = { name: (inv as any).customer_name };

    const emisor = {
      identification_type: cfg.emisor_identification_type ?? '02', identification: cfg.emisor_identification ?? '',
      name: cfg.emisor_name ?? '', commercial_name: cfg.emisor_commercial_name ?? '',
      province_code: cfg.emisor_province_code ?? '', canton_code: cfg.emisor_canton_code ?? '',
      district_code: cfg.emisor_district_code ?? '', address: cfg.emisor_address ?? '',
      phone: cfg.emisor_phone ?? '', email: cfg.emisor_email ?? '',
      economic_activity_code: cfg.economic_activity_code ?? '', proveedor_sistemas: cfg.proveedor_sistemas ?? '',
    };

    const tipoOriginal = tipoComprobante((inv as any).document_type);   // 04 tiquete / 01 factura

    // ── Nota de crédito (03) por Alanube ──────────────────────────────────────
    {
      const doc = buildAlanubeDocument(emisor, inv as any, lines, receptor, {
        tipoDoc: '03',
        headquarters: cfg.sucursal, terminal: terminalOf(c, cfg),
        // Serie propia de notas de crédito: dos notas sobre la misma factura ya
        // no salen con el mismo consecutivo (rechazo -99).
        numberOfDocument: await reserveConsecutivo(
          tenantId, '03', configuredNextConsecutivo(cfg, 'nota_credito'),
          String(cfg.sucursal ?? '1'), terminalOf(c, cfg)),
        // Empresa emisora en Alanube según el ambiente (para que emita el tenant y
        // no la 'main' de la cuenta). Sin id, Alanube usa la main por defecto.
        senderId: companyOverride ?? (String(cfg.environment ?? 'production') === 'sandbox'
          ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id,
        reference: {
          documentType: tipoOriginal,
          number: (inv as any).fe_clave,
          date: (inv as any).issued_at ?? new Date().toISOString(),
          code: '01',
          reason: reason || 'Anulación de documento',
        },
      });
      let resp: any;
      try {
        resp = await alanube.forTenant(cfg).emitDocument('credit-note', doc, companyOverride ?? feCompanyId(cfg), { asCompany: cfg.alanube_company_type === 'associated' });
      } catch (e: any) {
        return fail(c, e instanceof AlanubeError ? friendlyAlanubeError(e.message) : (e?.message ?? 'Error emitiendo NC con Alanube'), 422);
      }
      const docObj = resp?.creditNote ?? resp?.document ?? resp?.data ?? resp;
      const ncId = docObj?.id ?? deepFind(resp, /(^id$|_id$|documentId$)/i, 10) ?? null;
      const ncClave = docObj?.key ?? docObj?.clave ?? deepFind(resp, /(clave|^key$)/i, 40) ?? null;
      // Se guarda TAMBIÉN el id de Alanube: es lo único con lo que se puede
      // reconsultar el estado si el webhook se pierde.
      let updNc = await db.from('invoices').update({
        fe_nc_clave: ncClave ?? ncId, fe_nc_doc_id: ncId, fe_nc_status: 'sent',
        updated_at: new Date().toISOString(),
      }).eq('id', invoice_id).eq('tenant_id', tenantId);
      if (updNc.error && /fe_nc_doc_id/.test(updNc.error.message)) {   // migración 75 sin correr
        await db.from('invoices').update({
          fe_nc_clave: ncClave ?? ncId, fe_nc_status: 'sent',
          updated_at: new Date().toISOString(),
        }).eq('id', invoice_id).eq('tenant_id', tenantId);
      }
      /**
       * La mercadería VUELVE al inventario.
       *
       * La nota de crédito anula la venta ante Hacienda; hasta ahora el
       * inventario no se enteraba: el producto seguía descontado como si se
       * hubiera vendido, y el negocio terminaba con existencias en el estante
       * que el sistema daba por salidas.
       *
       * Se devuelve por el mismo camino por el que bajó —ingredientes de la
       * receta, componentes del kit, o el producto— y no puede tumbar la nota:
       * la NC ya se emitió y eso es irreversible.
       */
      let devueltoAlStock = 0;
      /**
       * UNA SOLA devolución por venta.
       *
       * Desde el POS, anular hace las dos cosas en fila: anula la factura
       * —que ya devuelve la mercadería— y después emite esta nota. Si acá se
       * devolviera otra vez, el inventario terminaría con el doble de lo que
       * salió, que es peor que no devolver nada: nadie lo nota hasta el conteo.
       *
       * La factura anulada es la marca de que el stock ya volvió.
       */
      const yaAnulada = String((inv as any).status ?? '') === 'cancelled';
      if (!yaAnulada) {
        try {
          let truckId: string | null = null;
          if ((inv as any).route_id) {
            const { data: route } = await db.from('routes')
              .select('warehouse_id').eq('id', (inv as any).route_id).eq('tenant_id', tenantId).maybeSingle();
            truckId = (route as any)?.warehouse_id ?? null;
          }
          const r = await devolverVenta(tenantId, invoice_id, { truckWarehouseId: truckId });
          devueltoAlStock = r.devueltas;

          /* Y la venta queda ANULADA. Una nota de crédito anula el comprobante
             ante Hacienda; dejarla como «completada» hacía que siguiera
             contando como ingreso en los reportes, y permitía anularla después
             —devolviendo la mercadería por segunda vez—. */
          await db.from('invoices').update({
            status: 'cancelled', updated_at: new Date().toISOString(),
          }).eq('id', invoice_id).eq('tenant_id', tenantId).neq('status', 'cancelled');
        } catch (e: any) {
          console.warn('[nota de crédito] no se pudo devolver el inventario:', e?.message);
        }
      }

      return ok(c, {
        ok: true, provider: 'alanube', nc_clave: ncClave, alanube_doc_id: ncId,
        restocked: devueltoAlStock,
        // Si la factura ya estaba anulada, el stock volvió en ese momento.
        stock_ya_devuelto: yaAnulada,
        response: resp,
      });
    }

  } catch (err: any) {
    const status = err instanceof AlanubeError ? ((err as any).status ?? 500) : 500;
    if (invoice_id) {
      try { await db.from('invoices').update({ fe_nc_status: 'error' }).eq('id', invoice_id).eq('tenant_id', tenantId); } catch { /* ignore */ }
    }
    return fail(c, friendlyFEError(err.message), status);
  }
  }
}

// POST /debit-note — emite una Nota de Débito (02) que INCREMENTA/corrige el
// monto de un comprobante ya emitido. body: { invoice_id, reason? }.
hacienda.post('/debit-note', async (c) => {
  const tenantId = c.get('tenantId');
  let invoice_id: string | undefined;
  try {
    let reason: string | undefined;
    ({ invoice_id, reason } = await c.req.json().catch(() => ({})));
    if (!invoice_id) return fail(c, 'Falta invoice_id', 422);

    const cfg = await loadFEConfig(tenantId);
    const provider = 'alanube';
    const alanubeCompanyId = (String(cfg.environment ?? 'production') === 'sandbox'
      ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id;
    if (provider === 'alanube' && !alanubeCompanyId) return fail(c, 'La empresa no está dada de alta en Alanube.', 422);
    const env = cfg.environment === 'sandbox' ? 'sandbox' : 'production';

    const { data: inv } = await db.from('invoices')
      .select('*, invoice_items(*)').eq('id', invoice_id).eq('tenant_id', tenantId).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);
    if (!(inv as any).fe_clave) return fail(c, 'La factura no fue emitida electrónicamente', 422);
    if ((inv as any).fe_nd_clave) return fail(c, 'La factura ya tiene una nota de débito', 409);

    const items: any[] = (inv as any).invoice_items ?? [];
    const pids = [...new Set(items.map(it => it.product_id).filter(Boolean))];
    const prodMap = new Map<string, any>();
    if (pids.length > 0) {
      const { data: prods } = await db.from('products')
        .select('id, name, sku, cabys_code, iva_rate, exclude_from_fe, unit_type:unit_types(abbreviation)').in('id', pids as string[]);
      for (const p of prods ?? []) prodMap.set((p as any).id, p);
    }
    const lines: FELine[] = items
      .filter((it: any) => {
        // Precio EFECTIVO (subtotal ÷ cantidad): es el que va en `unitPrice`, y
        // Hacienda rechaza el cero.
        const qty = Number(it.quantity) || 0;
        const net = Number(it.subtotal ?? 0);
        const price = qty > 0 && net > 0 ? net / qty : Number(it.unit_price) || 0;
        /* La marca «no enviar a Hacienda» NO se consulta acá: `price > 0` ya
           deja fuera lo que no se cobró, y una nota que omita una línea que sí
           se declaró en la factura no cancela el monto completo. */
        return price > 0;
      })
      .map((it: any) => {
      const p = prodMap.get(it.product_id) ?? {};
      return {
        product_name: p.name ?? 'Producto', sku: p.sku ?? null,
        quantity: Number(it.quantity), unit_price: Number(it.unit_price), subtotal: Number(it.subtotal),
        cabys_code: p.cabys_code ?? null, iva_rate: p.iva_rate ?? 0,
        unit: (p.unit_type?.abbreviation) ?? 'Unid',
      };
    }).filter((l: FELine) => Number(l.quantity) > 0 && l.product_name);
    if (lines.length === 0) return fail(c, 'La factura no tiene líneas', 422);

    let receptor: any = null;
    if ((inv as any).customer_id) {
      const { data: cust } = await db.from('customers')
        .select('name, identification_type, identification, email, province_code, canton_code, district_code, address')
        .eq('id', (inv as any).customer_id).maybeSingle();
      receptor = cust ?? null;
    } else if ((inv as any).customer_name) receptor = { name: (inv as any).customer_name };

    const emisor = {
      identification_type: cfg.emisor_identification_type ?? '02', identification: cfg.emisor_identification ?? '',
      name: cfg.emisor_name ?? '', commercial_name: cfg.emisor_commercial_name ?? '',
      province_code: cfg.emisor_province_code ?? '', canton_code: cfg.emisor_canton_code ?? '',
      district_code: cfg.emisor_district_code ?? '', address: cfg.emisor_address ?? '',
      phone: cfg.emisor_phone ?? '', email: cfg.emisor_email ?? '',
      economic_activity_code: cfg.economic_activity_code ?? '', proveedor_sistemas: cfg.proveedor_sistemas ?? '',
    };

    const tipoOriginal = tipoComprobante((inv as any).document_type);

    // ── Nota de débito (02) por Alanube ───────────────────────────────────────
    {
      const doc = buildAlanubeDocument(emisor, inv as any, lines, receptor, {
        tipoDoc: '02',
        headquarters: cfg.sucursal, terminal: terminalOf(c, cfg),
        // Serie propia de notas de débito (ver el comentario de la NC).
        numberOfDocument: await reserveConsecutivo(
          tenantId, '02', configuredNextConsecutivo(cfg, 'nota_debito'),
          String(cfg.sucursal ?? '1'), terminalOf(c, cfg)),
        // Empresa emisora en Alanube según el ambiente (para que emita el tenant y
        // no la 'main' de la cuenta). Sin id, Alanube usa la main por defecto.
        senderId: (String(cfg.environment ?? 'production') === 'sandbox'
          ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id,
        reference: {
          documentType: tipoOriginal,
          number: (inv as any).fe_clave,
          date: (inv as any).issued_at ?? new Date().toISOString(),
          code: '02',   // 02 = corrige/incrementa monto
          reason: reason || 'Nota de débito',
        },
      });
      let resp: any;
      try {
        resp = await alanube.forTenant(cfg).emitDocument('debit-note', doc, feCompanyId(cfg), { asCompany: cfg.alanube_company_type === 'associated' });
      } catch (e: any) {
        return fail(c, e instanceof AlanubeError ? friendlyAlanubeError(e.message) : (e?.message ?? 'Error emitiendo ND con Alanube'), 422);
      }
      const docObj = resp?.debitNote ?? resp?.document ?? resp?.data ?? resp;
      const ndId = docObj?.id ?? deepFind(resp, /(^id$|_id$|documentId$)/i, 10) ?? null;
      const ndClave = docObj?.key ?? docObj?.clave ?? deepFind(resp, /(clave|^key$)/i, 40) ?? null;
      await db.from('invoices').update({
        fe_nd_clave: ndClave ?? ndId, fe_nd_status: 'sent', updated_at: new Date().toISOString(),
      }).eq('id', invoice_id).eq('tenant_id', tenantId);
      return ok(c, { ok: true, provider: 'alanube', nd_clave: ndClave, alanube_doc_id: ndId, response: resp });
    }

  } catch (err: any) {
    const status = err instanceof AlanubeError ? ((err as any).status ?? 500) : 500;
    if (invoice_id) {
      try { await db.from('invoices').update({ fe_nd_status: 'error' }).eq('id', invoice_id).eq('tenant_id', tenantId); } catch { /* ignore */ }
    }
    return fail(c, friendlyFEError(err.message), status);
  }
});

// GET /invoices — lista de comprobantes electrónicos con su estatus FE.
// filtros: ?status=accepted|rejected|sent|error &from=&to=
hacienda.get('/invoices', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const status = c.req.query('status');
    const from = c.req.query('from');
    const to = c.req.query('to');
    // Columnas base + FE. Las de Nota de Crédito (fe_nc_*) pueden no existir si
    // no se corrió la migración 33; si falla, reintentamos sin ellas.
    /**
     * Página y TOTAL de verdad.
     *
     * Antes había un `.limit(500)`: un negocio con más de quinientos
     * comprobantes en el rango solo veía los primeros, sin ningún aviso. Parecía
     * que faltaban facturas —y para quien revisa lo declarado, eso es grave—
     * cuando en realidad estaban, solo que no se pedían.
     */
    const pageSize = Math.min(500, Math.max(20, parseInt(c.req.query('page_size') ?? '200', 10) || 200));
    const page = Math.max(1, parseInt(c.req.query('page') ?? '1', 10) || 1);
    const desde = (page - 1) * pageSize;

    const buildQuery = (cols: string) => {
      let q = db.from('invoices').select(cols, { count: 'exact' })
        .eq('tenant_id', tenantId)
        .or('document_type.eq.tiquete_electronico,document_type.eq.factura_electronica,fe_clave.not.is.null');
      /**
       * `pending` = PENDIENTES DE EMITIR, que no es un valor de `fe_status`.
       *
       * Son las ventas marcadas como electrónicas que nunca llegaron a Hacienda:
       * no tienen clave ni error, así que no aparecían en ningún filtro y solo se
       * las encontraba revisando la lista entera a ojo. Es justo lo que hay que
       * vigilar, porque cada una es una venta sin declarar.
       */
      if (status === 'pending') {
        q = q.is('fe_clave', null).is('fe_status', null);
      } else if (status) {
        q = q.eq('fe_status', status);
      }
      if (from) q = q.gte('issued_at', from);
      if (to)   q = q.lte('issued_at', endOfDay(to));
      // Desempate por id: al paginar sin un orden único, las páginas se pisan y
      // algunas facturas no salen en ninguna.
      return q.order('issued_at', { ascending: false })
        .order('id', { ascending: true })
        .range(desde, desde + pageSize - 1);
    };
    const base = 'id, invoice_number, customer_name, total, issued_at, created_at, document_type, payment_method, status, fe_clave, fe_consecutivo, fe_status, fe_error, fe_emailed';
    // Intento con columnas de NC y ND; si alguna no existe (migración sin correr),
    // reintentamos con menos columnas.
    const baseNoEmail = base.replace(', fe_emailed', '');
    let { data, error, count } = await buildQuery(`${base}, fe_nc_clave, fe_nc_status, fe_nd_clave, fe_nd_status`);
    if (error && /fe_nd_/.test(error.message)) {
      ({ data, error, count } = await buildQuery(`${base}, fe_nc_clave, fe_nc_status`));   // sin ND
    }
    if (error && /fe_nc_/.test(error.message)) {
      ({ data, error, count } = await buildQuery(base));   // sin NC ni ND
    }
    if (error && /fe_emailed/.test(error.message)) {
      ({ data, error, count } = await buildQuery(baseNoEmail));   // sin fe_emailed (migración 56)
    }
    if (error) throw new Error(error.message);

    // El total viaja en una CABECERA: así la respuesta sigue siendo el arreglo
    // que las pantallas ya esperan, sin romper ninguna, y la que quiera paginar
    // lee cuántos hay en total.
    c.header('X-Total-Count', String(count ?? (data ?? []).length));
    c.header('X-Page', String(page));
    c.header('X-Page-Size', String(pageSize));
    return ok(c, data ?? []);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── RECEPCIÓN de comprobantes (Mensaje Receptor) — solo Alanube ───────────────

// NOTA CRI: Alanube NO expone un endpoint para LISTAR comprobantes recibidos
// (eso es solo DOM). En CRI se envía el Mensaje Receptor con `POST
// /receiver-messages`. La bandeja se alimenta registrando el documento del
// proveedor (manual/XML) en `received_documents`; a futuro, por webhook.

// GET /received — bandeja de comprobantes recibidos (desde nuestra tabla).
// La recepción se alimenta por CORREO (cron): ya NO depende de Alanube.
hacienda.get('/received', async (c) => {
  try {
    const tenantId = c.get('tenantId');

    /**
     * Rango de fechas.
     *
     * La bandeja traía siempre los últimos 300 y nada más: para cuadrar un mes
     * con el contador había que ir bajando y contando a ojo, y lo más viejo
     * simplemente no aparecía.
     */
    const desde = c.req.query('from');
    const hasta = c.req.query('to');
    let q = db.from('received_documents')
      .select('*').eq('tenant_id', tenantId)
      .order('doc_date', { ascending: false });
    if (desde) q = q.gte('doc_date', desde);
    if (hasta) q = q.lte('doc_date', endOfDay(hasta) ?? hasta);
    // Con rango se traen todos los del período; sin rango, los últimos 300.
    if (!desde && !hasta) q = q.limit(300);
    const { data, error } = await q;
    if (error) {
      // Si la tabla aún no existe (migración sin correr), devolvemos vacío con nota.
      if (/received_documents/.test(error.message)) return ok(c, []);
      throw new Error(error.message);
    }
    // Normaliza las líneas del XML (raw.lines usa subtotal) al formato del front
    // (items: { detail, quantity, unit_price, total }).
    const normItems = (d: any) => {
      const lines = d.raw?.lines ?? d.items;
      if (!Array.isArray(lines)) return null;
      return lines.map((l: any) => ({
        detail: cleanReceptionDetail(l.detail ?? l.Detalle),
        quantity: Number(l.quantity ?? l.Cantidad ?? 1),
        unit: l.unit ?? null,
        unit_price: Number(l.unit_price ?? l.PrecioUnitario ?? 0),
        // NETO (con descuento): SubTotal antes que total/MontoTotal (bruto).
        total: Number(l.subtotal ?? l.SubTotal ?? l.total ?? l.MontoTotal ?? 0),
        cabys: l.cabys ?? l.CodigoCABYS ?? null,
        code: l.code ?? null,
      }));
    };
    // Números de orden de compra (consecutivo PO-XXXX) de los recibidos ligados.
    const purchaseIds = [...new Set((data ?? []).map((d: any) => d.purchase_id).filter(Boolean))];
    const poNumber = new Map<string, string>();
    if (purchaseIds.length) {
      const { data: pos } = await db.from('purchases').select('id, purchase_number').in('id', purchaseIds);
      for (const p of (pos ?? []) as any[]) poNumber.set(p.id, p.purchase_number);
    }
    return ok(c, (data ?? []).map((d: any) => ({
      id: d.id, clave: d.clave, issuer_name: d.issuer_name, issuer_id: d.issuer_id,
      document_type: d.document_type, date: d.doc_date, total: Number(d.total ?? 0),
      tax: Number(d.tax ?? 0), ack_status: d.ack_status,
      /**
       * EN QUÉ MONEDA ESTÁ ESTE COMPROBANTE.
       *
       * `total` viene en la moneda del emisor, no en colones — eso no cambió,
       * a propósito: el monto original es el que el proveedor va a reclamar si
       * hay diferencia. Lo que se agrega es con qué leerlo. `total_crc` es el
       * equivalente ya calculado, y es `null` cuando el comprobante viene en
       * moneda extranjera sin declarar tipo de cambio: ahí no hay conversión
       * posible y poner el mismo número haría pasar dólares por colones.
       */
      currency: String(d.currency ?? 'CRC').toUpperCase(),
      exchange_rate: Number(d.exchange_rate ?? 1) || null,
      total_crc: (() => {
        const { currency, tasa } = monedaDe(d);
        if (currency === 'CRC') return Number(d.total ?? 0);
        return tasa ? Math.round(Number(d.total ?? 0) * tasa * 100) / 100 : null;
      })(),
      /**
       * `ack_id` es el comprobante de que el Mensaje Receptor SÍ salió a
       * Hacienda. No se devolvía, así que la pantalla no tenía cómo saberlo y
       * marcaba «Aceptado · sin enviar» incluso cuando se había enviado.
       */
      ack_id: d.ack_id ?? null,
      /** Por qué falló el último envío, si falló. Antes no se guardaba en ningún lado. */
      ack_error: d.raw?.ack_error ?? null,
      ack_error_at: d.raw?.ack_error_at ?? null,
      source: d.source ?? null, email_from: d.email_from ?? null,
      purchase_id: d.purchase_id ?? null,
      purchase_number: d.purchase_id ? (poNumber.get(d.purchase_id) ?? null) : null,
      // 'compra' solo si el usuario lo confirmó (kind); NO por tener borrador.
      kind: d.kind ?? null,
      items: normItems(d),
    })));
  } catch (err: any) {
    return fail(c, err.message, 500);
  }
});

/**
 * Arma el MENSAJE RECEPTOR (la respuesta del comprador a Hacienda).
 *
 * Estaba escrito dos veces —al aceptar y al reenviar—, así que cualquier
 * corrección había que hacerla en los dos lados o quedaban distintos.
 */
async function construirMensajeReceptor(
  tenantId: string, cfg: any, doc: any, estado: string, companyId: string, motivo?: string,
) {
  const m5 = (n: any) => (Math.round(Number(n || 0) * 1e5) / 1e5).toFixed(5);
  const issuerId = String(doc.issuer_id ?? '').replace(/\D/g, '');
  // Tipo de identificación del EMISOR original (proveedor): 9 díg = física, 10 = jurídica.
  const issuerType = issuerId.length === 9 ? '01' : '02';
  /**
   * Consecutivo del mensaje receptor.
   *
   * Es una numeración propia del receptor, aparte de la de las facturas. Se
   * cuenta cuántos mensajes se mandaron y se sigue de ahí; el piso configurado
   * (`consecutivo_mr`) permite continuar la numeración de un sistema anterior,
   * que si no Hacienda rechaza por número ya usado.
   */
  const { count: enviados } = await db.from('received_documents')
    .select('id', { count: 'exact', head: true })
    .eq('tenant_id', tenantId).not('ack_id', 'is', null);
  const piso = parseInt(String(cfg.consecutivo_mr ?? '').replace(/\D/g, ''), 10);
  const numero = Math.max((enviados ?? 0) + 1, Number.isFinite(piso) && piso > 0 ? piso : 1);

  const totalDoc = Number(doc.total ?? 0);
  const taxDoc = Number(doc.tax ?? 0);
  return {
    idDoc: { key: String(doc.clave ?? '').replace(/\D/g, '') },
    sender: { identification: { identificationType: issuerType, identificationNumber: issuerId } },
    receiver: {
      id: String(companyId),
      consecutiveNumber: {
        headquarters: String(cfg.sucursal ?? '1').replace(/\D/g, '').padStart(3, '0').slice(-3),
        terminal: String(cfg.terminal ?? '1').replace(/\D/g, '').padStart(5, '0').slice(-5),
        numberOfDocument: String(numero),
      },
    },
    information: {
      message: estado,                                 // 1 acepta · 2 parcial · 3 rechaza
      ...(estado === '3' && motivo ? { messageDetail: String(motivo) } : {}),
      activityCode: String(cfg.economic_activity_code ?? '').trim(),
      taxCondition: '01',                              // 01 = genera crédito IVA
    },
    totals: {
      totalTaxCredit: m5(taxDoc),                      // IVA acreditable
      totalApplicableExpense: m5(totalDoc - taxDoc),   // gasto aplicable (neto)
      totalTax: m5(taxDoc),
      totalVoucher: m5(totalDoc),
    },
  } as Record<string, any>;
}

/**
 * Deja escrito POR QUÉ no se pudo enviar el mensaje receptor.
 *
 * Antes el motivo solo viajaba en la respuesta de esa llamada: si el cajero
 * cerraba la pantalla, se perdía. Quedaban decenas de comprobantes «aceptado ·
 * sin enviar» sin ninguna forma de saber qué había pasado.
 */
async function anotarFalloMensajeReceptor(tenantId: string, docId: string, raw: any, motivo: string) {
  try {
    await db.from('received_documents').update({
      raw: { ...(raw ?? {}), ack_error: motivo, ack_error_at: new Date().toISOString() },
      updated_at: new Date().toISOString(),
    }).eq('id', docId).eq('tenant_id', tenantId);
  } catch (e: any) { console.warn('[MR] no se pudo anotar el fallo:', e?.message); }
}

// POST /received/confirm — envía el Mensaje Receptor a Hacienda vía Alanube
// (aceptación total 1 / rechazo 3). body: { id, state: '1'|'3', reason? }
hacienda.post('/received/confirm', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id, state, reason } = await c.req.json().catch(() => ({}));
    if (!id) return fail(c, 'Falta el id del comprobante', 422);
    const st = String(state) === '3' ? '3' : '1';

    const cfg = await loadFEConfig(tenantId);
    const { data: doc } = await db.from('received_documents')
      .select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!doc) return fail(c, 'Comprobante recibido no encontrado', 404);
    const d = doc as any;

    const messages: string[] = [];
    let createdCount = 0;

    // Al ACEPTAR: recién ahora se crean los productos pendientes (los nuevos del
    // comprobante) y se agregan a la orden de compra ligada.
    if (st === '1') {
      const pending: any[] = Array.isArray(d.raw?.pending_products) ? d.raw.pending_products : [];
      const noInventory = !!d.raw?.no_inventory;   // no afectar el stock
      const purchaseItems: any[] = [];
      for (const p of pending) {
        const { data: np, error: npErr } = await db.from('products').insert({
          tenant_id: tenantId,
          name: p.detail || 'Producto',
          sku: genReceptionSku(p.detail),
          cabys_code: p.cabys || null,
          cost_price: Number(p.unit_price) || 0,
          unit_price: Number(p.unit_price) || 0,
          stock_quantity: 0,
          tracks_stock: !noInventory,               // si "no añadir al inventario", no rastrea stock
        }).select('id').single();
        if (npErr) { messages.push(`No se pudo crear "${p.detail}": ${npErr.message}`); continue; }
        createdCount++;
        purchaseItems.push({
          product_id: (np as any).id,
          quantity: Number(p.quantity) || 1,
          unit_price: Number(p.unit_price) || 0,
          subtotal: (Number(p.quantity) || 1) * (Number(p.unit_price) || 0),
        });
      }
      if (createdCount) messages.push(`➕ ${createdCount} producto(s) creado(s).`);
      // Agregar los productos nuevos a la orden de compra ligada.
      if (purchaseItems.length && d.purchase_id) {
        await db.from('purchase_items').insert(purchaseItems.map(pi => ({ ...pi, purchase_id: d.purchase_id }))).then(() => {});
        const { data: ex } = await db.from('purchases').select('total_amount').eq('id', d.purchase_id).eq('tenant_id', tenantId).maybeSingle();
        const add = purchaseItems.reduce((s, pi) => s + pi.subtotal, 0);
        await db.from('purchases').update({ total_amount: Number((ex as any)?.total_amount ?? 0) + add, updated_at: new Date().toISOString() })
          .eq('id', d.purchase_id).eq('tenant_id', tenantId);
        messages.push(`🧾 ${purchaseItems.length} artículo(s) agregado(s) a la orden de compra.`);
      }
    }

    // Mensaje Receptor a Hacienda vía Alanube — OPCIONAL (best-effort). Si el
    // tenant no usa Alanube o falla, igual se marca aceptado/rechazado localmente.
    // Estructura confirmada contra el OAS de CRI (createReceiverMessage).
    let mrId: string | null = null;
    let mrError: string | null = null;
    let mrRespuesta: string | null = null;
    const isSandboxEnv = String(cfg.environment ?? 'production') === 'sandbox';
    const senderCompanyId = (isSandboxEnv ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id;
    if (!senderCompanyId) {
      mrError = `La empresa no está dada de alta en Alanube (${isSandboxEnv ? 'sandbox' : 'producción'}), así que el mensaje no se puede enviar.`;
      messages.push(`⚠️ ${mrError}`);
    } else {
      const payload = await construirMensajeReceptor(tenantId, cfg, d, st, String(senderCompanyId), reason);
      try {
        const resp = await alanube.forTenant(cfg).sendReceiverMessage(
          payload, String(senderCompanyId), { asCompany: cfg.alanube_company_type === 'associated' });
        mrId = idDeMensajeReceptor(resp);
        if (!mrId) {
          /* Qué contestó, textual: es lo único que permite saber si cambió la
             forma de la respuesta o si el envío falló de verdad. */
          mrRespuesta = resumenRespuesta(resp);
          mrError = `Alanube respondió sin id de mensaje receptor. Contestó: ${mrRespuesta.slice(0, 200)}`;
          console.warn('[fe] mensaje receptor sin id. Respuesta:', mrRespuesta);
          messages.push(`⚠️ ${mrError}`);
        }
      } catch (e: any) {
        mrError = e instanceof AlanubeError ? friendlyAlanubeError(e.message) : (e?.message ?? 'error');
        messages.push(`⚠️ No se pudo enviar el mensaje a Hacienda: ${mrError}. Se marcó localmente.`);
      }
    }

    // Limpiar pendientes y marcar el estado. El motivo del fallo QUEDA GUARDADO:
    // si no, «aceptado · sin enviar» no dice nada y no hay por dónde empezar.
    const newRaw: Record<string, any> = { ...(d.raw ?? {}), pending_products: [] };
    if (mrError) {
      newRaw.ack_error = mrError; newRaw.ack_error_at = new Date().toISOString();
      if (mrRespuesta) newRaw.ack_response = mrRespuesta;
    } else { delete newRaw.ack_error; delete newRaw.ack_error_at; delete newRaw.ack_response; }
    await db.from('received_documents').update({
      ack_status: st === '1' ? 'accepted' : 'rejected', ack_id: mrId, raw: newRaw, updated_at: new Date().toISOString(),
    }).eq('id', id).eq('tenant_id', tenantId);

    return ok(c, { ok: true, state: st, mr_id: mrId, ack_error: mrError, created: createdCount, messages });
  } catch (err: any) {
    const status = err instanceof AlanubeError ? err.status : 500;
    return fail(c, err.message, status);
  }
});

// POST /received — registra un comprobante de proveedor en la bandeja para luego
// enviarle el Mensaje Receptor. body: { clave, issuer_id, issuer_name?, total,
// tax?, doc_date?, document_type? }
hacienda.post('/received', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const cfg = await loadFEConfig(tenantId);
    if (cfg.fe_provider !== 'alanube') return fail(c, 'La recepción de comprobantes está disponible con Alanube.', 409);
    const b = await c.req.json().catch(() => ({}));
    const clave = String(b.clave ?? '').replace(/\D/g, '');
    if (clave.length !== 50) return fail(c, 'La clave debe tener 50 dígitos', 422);

    const { data, error } = await db.from('received_documents').upsert({
      tenant_id: tenantId,
      clave,
      issuer_name: b.issuer_name ?? null,
      issuer_id: String(b.issuer_id ?? '').replace(/\D/g, '') || null,
      document_type: b.document_type ?? clave.slice(29, 31),   // tipo va embebido en la clave
      doc_date: b.doc_date ?? new Date().toISOString(),
      total: Number(b.total ?? 0) || 0,
      tax: Number(b.tax ?? 0) || 0,
      ack_status: 'pending',
    }, { onConflict: 'tenant_id,clave' }).select().maybeSingle();
    if (error) throw new Error(error.message);
    return ok(c, data, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /received/:id/resend-ack — reenvía a Hacienda el Mensaje Receptor de un
// comprobante que se aceptó en el sistema pero cuyo envío falló (ack_id vacío).
//
// Sin esto, esas aceptaciones quedaban "aceptado · sin enviar" para siempre: el
// crédito fiscal estaba tomado internamente pero Hacienda nunca se enteró.
hacienda.post('/received/:id/resend-ack', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const id = c.req.param('id');

    const { data: d } = await db.from('received_documents')
      .select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!d) return fail(c, 'Comprobante no encontrado', 404);
    if ((d as any).ack_id) return fail(c, 'Este comprobante ya tiene su mensaje enviado a Hacienda', 409);

    const st = String((d as any).ack_status ?? '').toLowerCase().includes('reject') ? '3' : '1';
    const cfg = await loadFEConfig(tenantId);
    if (!cfg) return fail(c, 'No hay configuración de facturación electrónica', 422);
    if (cfg.fe_provider !== 'alanube') {
      return fail(c, 'El mensaje receptor solo se envía con Alanube. Revisá el proveedor en Configuración → Facturación Electrónica.', 422);
    }
    const isSandboxEnv = String(cfg.environment ?? 'production') === 'sandbox';
    const senderCompanyId = (isSandboxEnv ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id;
    if (!senderCompanyId) {
      return fail(c, `La empresa no está dada de alta en Alanube para el ambiente ${isSandboxEnv ? 'sandbox' : 'producción'}.`, 422);
    }

    const payload = await construirMensajeReceptor(tenantId, cfg, d as any, st, String(senderCompanyId));

    let resp: any;
    try {
      resp = await alanube.forTenant(cfg).sendReceiverMessage(
        payload, String(senderCompanyId), { asCompany: cfg.alanube_company_type === 'associated' });
    } catch (e: any) {
      const motivo = e instanceof AlanubeError ? friendlyAlanubeError(e.message) : (e?.message ?? 'error');
      await anotarFalloMensajeReceptor(tenantId, id, (d as any).raw, motivo);
      return fail(c, motivo, 502);
    }
    const mrId = idDeMensajeReceptor(resp);
    if (!mrId) {
      const contesto = resumenRespuesta(resp);
      const motivo = `Alanube respondió sin id de mensaje receptor. Contestó: ${contesto.slice(0, 200)}`;
      console.warn('[fe] reenvío de mensaje receptor sin id. Respuesta:', contesto);
      await anotarFalloMensajeReceptor(tenantId, id, (d as any).raw, motivo);
      return fail(c, motivo, 502);
    }

    // Se envió: se limpia el motivo del fallo anterior.
    const rawLimpio: Record<string, any> = { ...((d as any).raw ?? {}) };
    delete rawLimpio.ack_error; delete rawLimpio.ack_error_at;
    await db.from('received_documents')
      .update({ ack_id: mrId, raw: rawLimpio, updated_at: new Date().toISOString() })
      .eq('id', id).eq('tenant_id', tenantId);

    return ok(c, { ok: true, ack_id: mrId });
  } catch (err: any) {
    return fail(c, err instanceof AlanubeError ? friendlyAlanubeError(err.message) : err.message, 502);
  }
});

// POST /received/classify — clasifica un recibido como 'gasto' o 'compra'.
// body: { id, kind: 'gasto' | 'compra' }
hacienda.post('/received/classify', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id, kind } = await c.req.json().catch(() => ({}));
    if (!id) return fail(c, 'Falta el id', 422);
    const k = kind === 'gasto' ? 'gasto' : kind === 'compra' ? 'compra' : null;
    const { error } = await db.from('received_documents')
      .update({ kind: k, updated_at: new Date().toISOString() })
      .eq('id', id).eq('tenant_id', tenantId);
    if (error) throw new Error(error.message);
    return ok(c, { ok: true, kind: k });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /received/classify-all — marca de una vez TODOS los comprobantes que
// quedaron sin categorizar.
//
// La mayoría de los negocios no lleva órdenes de compra: para ellos cada factura
// de proveedor es simplemente «una compra», y clasificarlas de a una era trabajo
// puro sin ningún beneficio. Esto solo escribe la etiqueta: NO crea órdenes de
// compra, NO toca inventario y NO confirma nada ante Hacienda —esa aceptación es
// un acto legal y se sigue haciendo comprobante por comprobante, a propósito.
// body: { kind?: 'compra' | 'gasto' }
hacienda.post('/received/classify-all', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const body = await c.req.json().catch(() => ({} as any));
    const kind = body?.kind === 'gasto' ? 'gasto' : 'compra';

    const { data: pending, error: selErr } = await db.from('received_documents')
      .select('id').eq('tenant_id', tenantId).is('kind', null);
    if (selErr) throw new Error(selErr.message);

    const ids = (pending ?? []).map((r: any) => r.id);
    if (ids.length === 0) return ok(c, { updated: 0, kind });

    const { error } = await db.from('received_documents')
      .update({ kind, updated_at: new Date().toISOString() })
      .in('id', ids).eq('tenant_id', tenantId);
    if (error) throw new Error(error.message);

    return ok(c, { updated: ids.length, kind });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /received/to-purchase — convierte un recibido en una COMPRA a proveedor:
// busca/crea el proveedor y crea la compra (cabecera + artículos en notas).
// body: { id }
hacienda.post('/received/to-purchase', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = await c.req.json().catch(() => ({}));
    if (!id) return fail(c, 'Falta el id', 422);

    const { data: doc } = await db.from('received_documents')
      .select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!doc) return fail(c, 'Comprobante recibido no encontrado', 404);
    const d = doc as any;

    // 1. Proveedor: por cédula (tax_id) o nombre; si no existe, se crea.
    let supplierId: string | null = null;
    if (d.issuer_id) {
      const { data: s } = await db.from('suppliers').select('id')
        .eq('tenant_id', tenantId).eq('tax_id', d.issuer_id).maybeSingle();
      supplierId = (s as any)?.id ?? null;
    }
    if (!supplierId && d.issuer_name) {
      const { data: s } = await db.from('suppliers').select('id')
        .eq('tenant_id', tenantId).ilike('name', d.issuer_name).maybeSingle();
      supplierId = (s as any)?.id ?? null;
    }
    if (!supplierId) {
      const { data: created, error: sErr } = await db.from('suppliers')
        .insert({ tenant_id: tenantId, name: d.issuer_name || `Proveedor ${d.issuer_id ?? ''}`.trim(), tax_id: d.issuer_id ?? null })
        .select('id').single();
      if (sErr) throw new Error(sErr.message);
      supplierId = (created as any).id;
    }

    // 2. Compra (cabecera). Los artículos van en notas (sin ligar a productos/stock).
    const items: any[] = Array.isArray(d.items) ? d.items : [];
    const notas = items.length
      ? 'Artículos:\n' + items.map((it: any) => `• ${it.detail} — ${it.quantity} x ₡${Number(it.unit_price).toLocaleString('es-CR')} = ₡${Number(it.total).toLocaleString('es-CR')}`).join('\n')
      : `Comprobante recibido ${d.clave}`;
    const { data: purchase, error: pErr } = await db.from('purchases').insert({
      tenant_id: tenantId,
      supplier_id: supplierId,
      purchase_number: `REC-${String(d.clave).slice(-10)}`,
      purchase_date: (d.doc_date ? String(d.doc_date).slice(0, 10) : new Date().toISOString().slice(0, 10)),
      total_amount: Number(d.total ?? 0) || 0,
      notes: notas,
      status: 'pending',
    }).select('id').single();
    if (pErr) throw new Error(pErr.message);

    await db.from('received_documents').update({ kind: 'compra', updated_at: new Date().toISOString() })
      .eq('id', id).eq('tenant_id', tenantId);
    return ok(c, { ok: true, purchase_id: (purchase as any).id, supplier_id: supplierId }, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * PUT /received/:id/moneda  { currency?, exchange_rate }
 *
 * Para los comprobantes que vienen en moneda extranjera sin declarar el tipo
 * de cambio, o cuando el emisor lo declaró mal. Es la salida del callejón: sin
 * esto, un comprobante así queda trabado sin forma de registrarlo.
 *
 * NO se toma el tipo de cambio del día automáticamente. El del comprobante es
 * el que el emisor usó para calcular los impuestos de ESE documento; el de hoy
 * daría un total distinto al del papel que mandó el proveedor, y la diferencia
 * aparecería recién cuando alguien concilie el pago.
 */
hacienda.put('/received/:id/moneda', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({}));
    const tasa = Number(body?.exchange_rate);
    if (!Number.isFinite(tasa) || tasa <= 0) {
      return fail(c, 'El tipo de cambio tiene que ser un número mayor que cero', 422);
    }
    const parche: any = { exchange_rate: tasa, updated_at: new Date().toISOString() };
    if (body?.currency) parche.currency = String(body.currency).toUpperCase().slice(0, 3);

    const { data, error } = await db.from('received_documents')
      .update(parche).eq('id', id).eq('tenant_id', tenantId).select('id, total, currency, exchange_rate').maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return fail(c, 'Comprobante no encontrado', 404);
    const d: any = data;
    return ok(c, {
      ...d,
      total_crc: Math.round(Number(d.total ?? 0) * Number(d.exchange_rate ?? 1) * 100) / 100,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /received/:id/match — para el modal de "Compra": trae el comprobante con
// sus líneas ya emparejadas a productos existentes (por CABYS o por nombre), más
// las órdenes de compra PENDIENTES del proveedor para poder relacionarlas.
hacienda.get('/received/:id/match', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const { data: doc } = await db.from('received_documents')
      .select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!doc) return fail(c, 'Comprobante no encontrado', 404);
    const d = doc as any;
    const lines: any[] = linesFromDoc(d);

    // Proveedor (por cédula o nombre) para filtrar sus órdenes.
    let supplierId: string | null = null;
    if (d.issuer_id) {
      const { data: s } = await db.from('suppliers').select('id').eq('tenant_id', tenantId).eq('tax_id', d.issuer_id).maybeSingle();
      supplierId = (s as any)?.id ?? null;
    }
    if (!supplierId && d.issuer_name) {
      const { data: s } = await db.from('suppliers').select('id').eq('tenant_id', tenantId).ilike('name', d.issuer_name).maybeSingle();
      supplierId = (s as any)?.id ?? null;
    }

    const matchedLines = await matchLines(tenantId, lines);

    // Órdenes de compra pendientes del proveedor (para relacionar).
    let orders: any[] = [];
    if (supplierId) {
      const { data: os } = await db.from('purchases')
        .select('id, purchase_number, purchase_date, total_amount, status')
        .eq('tenant_id', tenantId).eq('supplier_id', supplierId)
        .in('status', ['pending', 'ordered']).order('purchase_date', { ascending: false }).limit(50);
      orders = (os ?? []) as any[];
    }

    const { currency, tasa } = monedaDe(d);
    return ok(c, {
      id: d.id, clave: d.clave, issuer_name: d.issuer_name, issuer_id: d.issuer_id,
      total: Number(d.total ?? 0), supplier_id: supplierId,
      // Las líneas ya vienen en colones (ver `linesFromDoc`); el total de acá
      // también, porque es contra el que se arma la orden de compra.
      currency,
      exchange_rate: tasa,
      total_crc: tasa ? Math.round(Number(d.total ?? 0) * tasa * 100) / 100 : null,
      lines: matchedLines, orders,
      linked_purchase_id: d.purchase_id ?? null,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /received/reconcile — aplica la conciliación desde el modal de "Compra":
//  · crea/actualiza productos (CABYS + precio de costo) de las líneas,
//  · crea una orden de compra nueva o agrega las líneas a una existente,
//  · marca el recibido como 'compra' y lo liga a esa compra.
// body: { id, purchase_id?, items: [{ detail, quantity, unit_price, cabys?,
//         product_id?, action: 'update'|'create'|'skip' }] }
hacienda.post('/received/reconcile', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const body = await c.req.json().catch(() => ({}));
    const { id, purchase_id, items, no_inventory, no_products } = body as {
      id: string; purchase_id?: string; no_inventory?: boolean;
      items?: Array<{
        detail: string; quantity: number; unit_price: number; total?: number; subtotal?: number;
        cabys?: string | null; product_id?: string | null;
        action: 'update' | 'create' | 'skip'; no_stock?: boolean;
        /** Precio de VENTA (costo × margen) calculado en la pantalla. */
        sale_price?: number;
        /** Segundo código del producto. null/vacío = no tocarlo. */
        sku2?: string | null;
        /** Escribir `sale_price` en el producto. */
        reprice?: boolean;
      }>;
      /** true = la compra NO genera productos de catálogo (insumos de proceso), pero
       *  su MONTO sí se registra en la orden. Sin esto el total quedaba en ₡0. */
      no_products?: boolean;
    };
    if (!id) return fail(c, 'Falta el id', 422);

    /**
     * SIN TIPO DE CAMBIO NO SE CREA LA COMPRA.
     *
     * Un comprobante en moneda extranjera que no declara a cuánto está no se
     * puede convertir, y seguir igual significaría registrar los dólares como
     * si fueran colones: una factura de US$3.390 entrando como ₡3.390. Es
     * preferible parar acá y pedir el dato, porque el error no avisa —queda
     * como una compra barata y descuadra el mes sin que nada se rompa—.
     */
    {
      const { data: docMoneda } = await db.from('received_documents')
        .select('currency, exchange_rate').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
      const { currency, tasa } = monedaDe(docMoneda);
      if (currency !== 'CRC' && !tasa) {
        return fail(c,
          `Este comprobante está en ${currency} y no trae el tipo de cambio, así que no se puede `
          + 'convertir a colones. Indicá el tipo de cambio del comprobante y volvé a intentar.', 422);
      }
    }

    // ── Conciliación POR LOTES ────────────────────────────────────────────
    // Cada línea del XML es una consulta a la base. Un comprobante de 250
    // artículos son cientos de idas y vueltas encadenadas: la petición se pasa
    // del tiempo máximo y el proxy la corta, dejando productos creados pero SIN
    // orden de compra. Por eso el front puede partir el trabajo:
    //
    //   stage:'products' → procesa un lote de líneas y devuelve las resueltas.
    //                      No toca la orden ni el comprobante.
    //   stage:'finish'   → recibe TODAS las líneas ya resueltas y arma la orden.
    //
    // El estado lo lleva el cliente entre llamada y llamada, así que el servidor
    // no guarda nada a medias: si un lote falla, no hay orden que limpiar.
    // Sin `stage` se comporta como siempre (todo en una sola llamada).
    const stage = (body.stage ?? 'all') as 'all' | 'products' | 'finish';

    const { data: doc } = await db.from('received_documents')
      .select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!doc) return fail(c, 'Comprobante no encontrado', 404);
    const d = doc as any;

    // Si el front no mandó items (o vinieron vacíos), los re-derivamos del XML.
    // Esto arregla el "0 artículos" cuando la bandeja no tenía las líneas.
    // En `finish` no aplica: ahí las líneas ya vienen resueltas de los lotes
    // anteriores y re-derivarlas duplicaría la orden.
    let workItems = Array.isArray(items) ? items : [];
    if (workItems.length === 0 && stage !== 'finish') {
      const matched = await matchLines(tenantId, linesFromDoc(d));
      workItems = matched.map((m: any) => ({
        detail: m.detail, quantity: m.quantity, unit_price: m.unit_price,
        cabys: m.cabys, product_id: m.product_id, action: (m.exists ? 'update' : 'create') as 'update' | 'create',
      }));
    }

    // Código COMERCIAL del proveedor (CodigoComercial del XML) por línea → se usa
    // como SKU del producto nuevo. Mapeado por detalle para no depender del front.
    const codeByDetail = new Map<string, string>();
    for (const l of linesFromDoc(d)) {
      const det = cleanReceptionDetail(l.detail ?? l.Detalle).toLowerCase();
      const code = String(l.code ?? l.Codigo ?? '').trim();
      if (det && code) codeByDetail.set(det, code);
    }

    // Proveedor: por cédula/nombre o se crea (resiliente a tax_id inexistente).
    let supplierId: string | null = null;
    if (d.issuer_id) {
      const { data: s } = await db.from('suppliers').select('id').eq('tenant_id', tenantId).eq('tax_id', d.issuer_id).maybeSingle();
      supplierId = (s as any)?.id ?? null;
    }
    if (!supplierId && d.issuer_name) {
      const { data: s } = await db.from('suppliers').select('id').eq('tenant_id', tenantId).ilike('name', d.issuer_name).maybeSingle();
      supplierId = (s as any)?.id ?? null;
    }
    if (!supplierId) {
      const name = d.issuer_name || `Proveedor ${d.issuer_id ?? ''}`.trim();
      let ins = await db.from('suppliers').insert({ tenant_id: tenantId, name, tax_id: d.issuer_id ?? null }).select('id').single();
      if (ins.error && /tax_id/.test(ins.error.message)) ins = await db.from('suppliers').insert({ tenant_id: tenantId, name }).select('id').single();
      if (ins.error) throw new Error(ins.error.message);
      supplierId = (ins.data as any).id;
    }

    const messages: string[] = [];
    let updated = 0, created = 0;
    const noInventory = !!no_inventory;
    // En `finish` las líneas ya vienen resueltas por los lotes previos; en los
    // demás modos se llenan abajo, recorriendo el XML.
    const purchaseItems: any[] = stage === 'finish' ? (body.lines ?? []) : [];

    // Monto de las líneas que NO generan producto (modo "no crear productos" o
    // líneas marcadas "No agregar"). Se registra igual en la orden: la plata se
    // gastó aunque el artículo no entre al catálogo.
    let skippedTotal = stage === 'finish' ? Number(body.skipped_total) || 0 : 0;

    for (const it of workItems) {
      if (it.action === 'skip') {
        const q = Number(it.quantity) || 1;
        skippedTotal += Number(it.total ?? it.subtotal) || q * (Number(it.unit_price) || 0);
        continue;
      }
      let productId = it.product_id ?? null;
      const qty = Number(it.quantity) || 1;
      // Costo por unidad CONFIABLE: el XML a veces trae un PrecioUnitario que NO
      // cuadra con el total de la línea (ej. 32100.98 vs 24396.74/24=1016.53) o con
      // hasta 19 decimales. Si el PrecioUnitario no cuadra con total÷cantidad, usamos
      // total÷cantidad; y siempre redondeamos a 2 decimales.
      const rawUnit = Number(it.unit_price) || 0;
      const lineTotal = Number(it.total ?? it.subtotal) || 0;
      const fromTotal = lineTotal > 0 && qty > 0 ? lineTotal / qty : rawUnit;
      const consistent = rawUnit > 0 && lineTotal > 0 && Math.abs(rawUnit * qty - lineTotal) <= Math.max(1, lineTotal * 0.02);
      const price = Math.round((consistent ? rawUnit : fromTotal) * 100) / 100;

      // Precio de VENTA. Llega calculado desde la pantalla (costo × margen, ya
      // redondeado) para que sea exactamente el que el usuario vio en la columna
      // «P. Venta». Si no viene, se cae al costo: es el comportamiento anterior.
      const sale = Number(it.sale_price) > 0 ? Number(it.sale_price) : price;
      const sku2 = String(it.sku2 ?? '').trim();

      if (it.action === 'update' && productId) {
        // Producto que COINCIDE (por código/nombre): actualizar CABYS/precio/nombre.
        const upd: any = { updated_at: new Date().toISOString() };
        if (it.cabys) upd.cabys_code = it.cabys;
        if (price > 0) upd.cost_price = price;
        if (supplierId) upd.supplier_id = supplierId;   // proveedor del comprobante
        // El precio de VENTA solo se toca si se pidió: una compra no debería
        // reescribir por su cuenta los precios del catálogo.
        if (it.reprice && sale > 0) upd.unit_price = sale;
        if (sku2) upd.sku2 = sku2;
        // Sobrescribir el NOMBRE con el del comprobante (limpio) si viene uno nuevo.
        const newName = cleanReceptionDetail(it.detail);
        if (newName) upd.name = newName;
        let uRes = await db.from('products').update(upd).eq('id', productId).eq('tenant_id', tenantId);
        // Un 2° código repetido no debe costar el resto de la línea: se reintenta
        // sin él y se avisa, para que el costo y el CABYS sí queden guardados.
        if (uRes.error && sku2 && /sku2|duplicate|unique/i.test(uRes.error.message)) {
          const { sku2: _drop, ...rest } = upd;
          uRes = await db.from('products').update(rest).eq('id', productId).eq('tenant_id', tenantId);
          if (!uRes.error) messages.push(`⚠️ El 2° código "${sku2}" ya lo tiene otro producto: no se guardó.`);
        }
        if (uRes.error) { messages.push(`⚠️ No se pudo actualizar "${it.detail}": ${uRes.error.message}`); }
        else { updated++; messages.push(`✏️ Actualizado (nombre/CABYS/precio): ${newName || it.detail}`); }
      } else {
        // Producto NUEVO (el código NO coincide con ninguno interno): se CREA ahora
        // y se agrega a la orden de una vez (antes se difería y la orden quedaba vacía).
        // SKU = código comercial del XML si viene; si no, autogenerado.
        const xmlCode = codeByDetail.get(cleanReceptionDetail(it.detail).toLowerCase()) || '';
        const baseProd = {
          tenant_id: tenantId,
          name: cleanReceptionDetail(it.detail) || 'Producto',
          cabys_code: it.cabys || null,
          // Costo del comprobante y precio de venta con el margen de la pantalla.
          // Antes los dos eran el costo: el producto entraba con margen CERO y
          // había que corregirlo a mano después de cada compra.
          cost_price: price, unit_price: sale,
          ...(sku2 ? { sku2 } : {}),
          // tracks_stock por LÍNEA: `no_stock` gana sobre el interruptor global, así
          // se puede crear un insumo infinito y otro con inventario en la misma compra.
          stock_quantity: 0, tracks_stock: !(it.no_stock ?? noInventory),
          supplier_id: supplierId,   // proveedor del comprobante
        };
        let ins = await db.from('products').insert({ ...baseProd, sku: xmlCode || genReceptionSku(it.detail) }).select('id').single();
        // Si el código del XML choca con un SKU ya existente, reintenta con uno único.
        if (ins.error && xmlCode && /duplicate|unique|sku/i.test(ins.error.message)) {
          ins = await db.from('products').insert({ ...baseProd, sku: genReceptionSku(it.detail) }).select('id').single();
        }
        // Último recurso: si lo que choca es el 2° código, se crea sin él. Vale
        // más el producto en el catálogo que el código de barras.
        if (ins.error && sku2 && /sku2|duplicate|unique/i.test(ins.error.message)) {
          const { sku2: _drop, ...rest } = baseProd as any;
          ins = await db.from('products').insert({ ...rest, sku: genReceptionSku(it.detail) }).select('id').single();
          if (!ins.error) messages.push(`⚠️ El 2° código "${sku2}" ya lo tiene otro producto: no se guardó.`);
        }
        const np = ins.data; const cErr = ins.error;
        if (cErr) { messages.push(`⚠️ No se pudo crear "${it.detail}": ${cErr.message}`); continue; }
        productId = (np as any).id;
        created++;
        messages.push(`➕ Creado como NUEVO: ${it.detail}`);
      }

      if (productId) {
        purchaseItems.push({ product_id: productId, quantity: qty, unit_price: price, subtotal: qty * price });
      }
    }

    // Fin del lote: se devuelven las líneas resueltas para que el front las
    // acumule. La orden se arma en la última llamada (`finish`), cuando ya están
    // TODAS: crearla acá dejaría una orden por lote.
    if (stage === 'products') {
      return ok(c, {
        ok: true, stage: 'products',
        lines: purchaseItems, skipped_total: skippedTotal,
        created, updated, messages,
      });
    }

    // Orden de compra: relacionar existente o crear nueva.
    let purchaseId = purchase_id ?? null;
    let purchaseNumber = '';
    if (purchaseId) {
      // RECARGA idempotente: si se re-procesa la MISMA orden ya ligada a este
      // documento, se limpian sus items antes de re-insertar (evita duplicados y
      // rellena órdenes que quedaron vacías). Si es OTRA orden elegida, se agrega.
      const isReload = String(purchaseId) === String(d.purchase_id ?? '');
      if (isReload) {
        await db.from('purchase_items').delete().eq('purchase_id', purchaseId);
      }
      if (purchaseItems.length) {
        const { error: iErr } = await db.from('purchase_items').insert(purchaseItems.map(pi => ({ ...pi, purchase_id: purchaseId })));
        if (iErr) throw new Error(iErr.message);
      }
      const { data: existing } = await db.from('purchases').select('total_amount, purchase_number').eq('id', purchaseId).eq('tenant_id', tenantId).maybeSingle();
      purchaseNumber = String((existing as any)?.purchase_number ?? '');
      const addTotal = purchaseItems.reduce((s, pi) => s + pi.subtotal, 0) + skippedTotal;
      await db.from('purchases').update({
        total_amount: isReload ? addTotal : Number((existing as any)?.total_amount ?? 0) + addTotal,
        updated_at: new Date().toISOString(),
      }).eq('id', purchaseId).eq('tenant_id', tenantId);
      messages.push(isReload
        ? `🔄 Orden ${purchaseNumber} recargada con ${purchaseItems.length} artículo(s).`
        : `🔗 ${purchaseItems.length} artículo(s) agregado(s) a la orden ${purchaseNumber}.`);
    } else {
      const total = (purchaseItems.reduce((s, pi) => s + pi.subtotal, 0) + skippedTotal) || Number(d.total ?? 0);
      purchaseNumber = await nextPurchaseNumber(tenantId);
      const { data: np, error: pErr } = await db.from('purchases').insert({
        tenant_id: tenantId,
        supplier_id: supplierId,
        purchase_number: purchaseNumber,
        purchase_date: (d.doc_date ? String(d.doc_date).slice(0, 10) : new Date().toISOString().slice(0, 10)),
        total_amount: total,
        status: 'pending',
        notes: `Recepción por correo · ${d.issuer_name ?? ''} · Clave ${d.clave}`,
      }).select('id').single();
      if (pErr) throw new Error(pErr.message);
      purchaseId = (np as any).id;
      if (purchaseItems.length) {
        const { error: iErr } = await db.from('purchase_items').insert(purchaseItems.map(pi => ({ ...pi, purchase_id: purchaseId })));
        if (iErr) throw new Error(iErr.message);
      }
      messages.push(`🧾 Orden de compra ${purchaseNumber} creada con ${purchaseItems.length} artículo(s).`);
    }

    // Resumen para el total a registrar. En `finish` los conteos los trae el
    // front sumando los lotes: acá ya no se procesó ningún producto.
    const totalReg = purchaseItems.reduce((s, pi) => s + pi.subtotal, 0) + skippedTotal;
    const totCreated = stage === 'finish' ? (Number(body.created) || 0) : created;
    const totUpdated = stage === 'finish' ? (Number(body.updated) || 0) : updated;
    messages.unshift(`💰 Total registrado ₡${totalReg.toLocaleString('es-CR')} · ${totUpdated} coincidencia(s) con CABYS/precio actualizado · ${totCreated} producto(s) nuevo(s) creado(s).`);
    if (skippedTotal > 0) {
      messages.push(no_products
        ? `📦 ₡${skippedTotal.toLocaleString('es-CR')} registrado SIN crear productos (insumos de proceso): el monto entra en la orden pero no se detalla por artículo.`
        : `📦 ₡${skippedTotal.toLocaleString('es-CR')} de líneas marcadas "No agregar": el monto se registró, sin crear el producto.`);
    }

    // Ya no se difieren productos: se crean/actualizan al conciliar (arriba). Se
    // deja pending_products vacío. Resiliente si la columna purchase_id no existe.
    const newRaw = { ...(d.raw ?? {}), pending_products: [], no_inventory: !!no_inventory };
    let upd = await db.from('received_documents')
      .update({ kind: 'compra', purchase_id: purchaseId, raw: newRaw, updated_at: new Date().toISOString() })
      .eq('id', id).eq('tenant_id', tenantId);
    if (upd.error && /purchase_id/.test(upd.error.message)) {
      upd = await db.from('received_documents')
        .update({ kind: 'compra', raw: newRaw, updated_at: new Date().toISOString() })
        .eq('id', id).eq('tenant_id', tenantId);
    }

    return ok(c, { ok: true, purchase_id: purchaseId, purchase_number: purchaseNumber, updated: totUpdated, created: totCreated, items: purchaseItems.length, total: totalReg, messages }, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /received/credit-note — acepta una NOTA DE CRÉDITO del proveedor.
//
// Una NC no ingresa mercadería: o devuelve plata (descuento posterior) o devuelve
// PRODUCTO. En el segundo caso el stock que entró con la factura original tiene
// que salir, porque físicamente ya no está.
//
// `restock: false` es para la NC que es solo descuento —el precio bajó, la
// mercadería se quedó—: ahí restar existencias inventaría un faltante que no
// existe. Por eso se pregunta en vez de asumir.
//
// body: { id, restock?: boolean }
hacienda.post('/received/credit-note', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId = c.get('userId');
    const body = await c.req.json().catch(() => ({} as any));
    const id = String(body?.id ?? '');
    const restock = body?.restock !== false;   // por defecto sí devuelve producto
    if (!id) return fail(c, 'Falta el id', 422);

    const { data: doc } = await db.from('received_documents')
      .select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!doc) return fail(c, 'Comprobante no encontrado', 404);
    const d = doc as any;

    const tipo = String(d.document_type ?? '') || String(d.clave ?? '').slice(29, 31);
    if (tipo !== '03') {
      return fail(c, 'Este comprobante no es una nota de crédito.', 409);
    }

    const messages: string[] = [];
    const applied: any[] = [];

    if (restock) {
      // Se emparejan las líneas igual que en una compra: por código comercial,
      // nombre y —solo si es único— CABYS. Lo que no calce se informa en vez de
      // inventarse un producto: crear catálogo desde una devolución no tiene
      // ningún sentido, y devolverle existencias al artículo equivocado menos.
      const matched = await matchLines(tenantId, linesFromDoc(d));
      for (const m of matched as any[]) {
        const qty = Number(m.quantity) || 0;
        if (!m.product_id || qty <= 0) {
          if (qty > 0) messages.push(`⚠️ Sin producto que coincida: "${m.detail}" (${qty})`);
          continue;
        }
        const { data: p } = await db.from('products')
          .select('stock_quantity, tracks_stock, name, cost_price')
          .eq('id', m.product_id).eq('tenant_id', tenantId).maybeSingle();
        if (!p) continue;
        if ((p as any).tracks_stock === false) {
          messages.push(`∞ ${(p as any).name}: sin control de stock, no se descuenta.`);
          continue;
        }
        const before = Number((p as any).stock_quantity ?? 0);
        const after = before - qty;

        // La bitácora primero: si no se puede registrar el porqué, no se mueve
        // el inventario. Un faltante sin motivo aparece después como varianza.
        const { error: aErr } = await insertarAjustes([{
          tenant_id: tenantId, product_id: m.product_id, user_id: userId ?? null,
          type: 'return', quantity: -qty, stock_before: before, stock_after: after,
          source: 'supplier_nc',
          reason: 'Nota de crédito de proveedor',
          notes: `${d.issuer_name ?? ''} · Clave ${d.clave ?? ''}`.trim(),
        }]);
        if (aErr) { messages.push(`⚠️ No se pudo registrar ${(p as any).name}: ${aErr.message}`); continue; }

        await db.from('products')
          .update({ stock_quantity: after, updated_at: new Date().toISOString() })
          .eq('id', m.product_id).eq('tenant_id', tenantId);
        applied.push({ product_id: m.product_id, name: (p as any).name, quantity: qty });
      }
    }

    await db.from('received_documents')
      .update({ kind: 'compra', updated_at: new Date().toISOString() })
      .eq('id', id).eq('tenant_id', tenantId);

    messages.unshift(restock
      ? `↩ Nota de crédito aceptada · ${applied.length} producto(s) devuelto(s) al proveedor.`
      : '↩ Nota de crédito aceptada como descuento: no se tocó el inventario.');
    messages.push(`💸 Resta ₡${Number(d.total ?? 0).toLocaleString('es-CR')} del crédito fiscal del período.`);

    return ok(c, { ok: true, restocked: applied.length, items: applied, messages });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /received/upload — registra un recibido a partir del XML del proveedor.
// body: { xml: string }  (contenido del archivo .xml de la factura del proveedor)
hacienda.post('/received/upload', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const cfg = await loadFEConfig(tenantId);
    if (cfg.fe_provider !== 'alanube') return fail(c, 'La recepción de comprobantes está disponible con Alanube.', 409);
    const { xml } = await c.req.json().catch(() => ({}));
    if (!xml || typeof xml !== 'string') return fail(c, 'Falta el contenido del XML', 422);

    // Extracción por etiqueta (FE CR v4.4). Las etiquetas no llevan prefijo de ns.
    const tag = (src: string, name: string): string => {
      const m = src.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i'));
      return m ? m[1].trim() : '';
    };
    const clave = tag(xml, 'Clave').replace(/\D/g, '');
    if (clave.length !== 50) return fail(c, 'El XML no tiene una Clave válida de 50 dígitos. ¿Es un comprobante electrónico de Hacienda?', 422);

    const emisor = tag(xml, 'Emisor');
    const emisorNombre = tag(emisor, 'Nombre');
    const emisorId = tag(tag(emisor, 'Identificacion'), 'Numero').replace(/\D/g, '');
    const resumen = tag(xml, 'ResumenFactura');
    const total = Number(tag(resumen, 'TotalComprobante') || tag(xml, 'TotalComprobante') || 0) || 0;
    const tax = Number(tag(resumen, 'TotalImpuesto') || tag(xml, 'TotalImpuesto') || 0) || 0;
    const fecha = tag(xml, 'FechaEmision') || new Date().toISOString();

    // Artículos comprados: cada <LineaDetalle> del <DetalleServicio>.
    const items: any[] = [];
    const lineRe = /<LineaDetalle[^>]*>([\s\S]*?)<\/LineaDetalle>/gi;
    let lm: RegExpExecArray | null;
    while ((lm = lineRe.exec(xml)) !== null) {
      const l = lm[1];
      /**
       * EL IMPUESTO DE LA LÍNEA, APARTE.
       *
       * Antes solo se guardaban el precio unitario y `MontoTotalLinea`. El
       * problema es que esos dos no son comparables: el precio es NETO y el
       * total de línea lleva el impuesto adentro. Quien después quisiera saber
       * cuánto costó de verdad el producto tenía que adivinarlo, y la pantalla
       * de recepción lo adivinaba mal —al no cuadrar `precio × cantidad` con el
       * total, se caía a `total ÷ cantidad` y el costo entraba CON IVA sin que
       * nadie lo hubiera pedido, pero solo en las líneas gravadas—.
       *
       * Con el subtotal y el impuesto guardados por separado, el costo se puede
       * decidir: neto, o neto más IVA. Es una decisión del negocio —si recupera
       * el IVA o no— y ahora se puede tomar en vez de heredarla de un redondeo.
       */
      const imp = (l.match(/<Impuesto>([\s\S]*?)<\/Impuesto>/i) ?? [])[1] ?? '';
      items.push({
        detail: tag(l, 'Detalle'),
        quantity: Number(tag(l, 'Cantidad') || 0) || 0,
        unit: tag(l, 'UnidadMedida') || null,
        cabys: tag(l, 'CodigoCABYS') || tag(l, 'Codigo') || null,
        unit_price: Number(tag(l, 'PrecioUnitario') || 0) || 0,
        total: Number(tag(l, 'MontoTotalLinea') || tag(l, 'SubTotal') || tag(l, 'MontoTotal') || 0) || 0,
        /** Base gravable de la línea, SIN impuesto y ya con descuentos. */
        subtotal: Number(tag(l, 'SubTotal') || 0) || 0,
        /** Impuesto de la línea en colones. `ImpuestoNeto` descuenta exoneraciones. */
        iva_amount: Number(tag(l, 'ImpuestoNeto') || (imp ? tag(imp, 'Monto') : '') || 0) || 0,
        /** Tarifa en porcentaje (13, 4, 2, 1, 0). */
        iva_rate: Number(imp ? tag(imp, 'Tarifa') : 0) || 0,
      });
    }

    const { data, error } = await db.from('received_documents').upsert({
      tenant_id: tenantId,
      clave,
      issuer_name: emisorNombre || null,
      issuer_id: emisorId || null,
      document_type: clave.slice(29, 31),   // tipo embebido en la clave
      doc_date: fecha,
      total, tax,
      items: items.length ? items : null,
      ack_status: 'pending',
      raw: { xml: xml.slice(0, 20000) },
    }, { onConflict: 'tenant_id,clave' }).select().maybeSingle();
    if (error) throw new Error(error.message);
    return ok(c, data, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /resend-email — reenvía la info del comprobante a OTRO correo.
// body: { invoice_id, email }
// Baja de Alanube el XML del comprobante, el XML de respuesta de Hacienda y el
// PDF, y arma los adjuntos del correo. Tolerante a fallos (devuelve lo que haya).
// Baja el contenido de una URL (XML/PDF que Alanube entrega como enlace) y lo
// devuelve en base64. null si falla.
async function fetchToBase64(url: string): Promise<string | null> {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length ? buf.toString('base64') : null;
  } catch { return null; }
}

// Convierte un valor del comprobante a base64: URL → se descarga; XML crudo →
// base64; ya-base64 → tal cual. El BOM se quita: un XML que empieza con él se
// tomaba por base64 y el adjunto llegaba corrupto.
async function toB64(v: any): Promise<string | null> {
  if (!v || typeof v !== 'string') return null;
  const s = v.replace(/^﻿/, '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return await fetchToBase64(s);
  return s.startsWith('<') ? Buffer.from(s, 'utf8').toString('base64') : s;
}

/**
 * Baja de Alanube el XML firmado y el XML de respuesta de Hacienda.
 *
 * Dos detalles que hacían que llegara solo el PDF:
 *  · `idCompany` es OBLIGATORIO para las empresas 'associated'. Sin él, Alanube
 *    contesta "document not found" y el XML se perdía en silencio — el PDF sí
 *    llegaba porque su endpoint siempre lo mandaba.
 *  · el separador de `documents` no es el mismo en todas las cuentas, así que se
 *    prueban las dos formas antes de darse por vencido.
 */
export async function alanubeXmlFiles(
  cfg: any, docId: string, kind: any, companyId?: string | null,
): Promise<{ xml: string | null; xmlHacienda: string | null }> {
  const client = alanube.forTenant(cfg);
  /**
   * Los valores que Alanube acepta, separados por GUIONES.
   *
   * Con comas responde 400 —lo dice su propio mensaje de error— y ese intento
   * fallido se hacía en CADA descarga: además de perder el viaje, cada 400 hace
   * que se prueben los cuatro tipos de documento antes de seguir. Se quitó.
   *
   * El segundo intento pide solo el XML firmado: mientras Hacienda no responda,
   * el de respuesta no existe todavía, y pedir los dos juntos vuelve vacío.
   */
  for (const documents of ['xml-xmlHacienda', 'xml']) {
    try {
      const resp: any = await client.getDocument(String(docId), {
        kind, documents, companyId: companyId ? String(companyId) : undefined,
      });
      const d = resp?.invoice ?? resp?.ticket ?? resp?.creditNote ?? resp?.debitNote
        ?? resp?.document ?? resp?.data ?? resp;
      const xml = await toB64(d?.xml ?? deepFind(resp, /^xml$/i, 8_000_000));
      const xmlHacienda = await toB64(
        d?.xmlHacienda ?? d?.xmlResponse ?? deepFind(resp, /xml_?hacienda|xmlresponse/i, 8_000_000));
      if (xml || xmlHacienda) return { xml, xmlHacienda };
    } catch (e: any) { console.warn(`[FE xml] ${documents}:`, e?.message); }
  }
  return { xml: null, xmlHacienda: null };
}

async function alanubeAttachments(cfg: any, docId: string | null | undefined, kind: any, clave: string, companyId?: string | null): Promise<Array<{ filename: string; content: string }>> {
  const out: Array<{ filename: string; content: string }> = [];
  if (!docId) return out;
  const client = alanube.forTenant(cfg);
  const base = String(clave || docId);

  // 1) XML firmado + XML de respuesta de Hacienda. Son los que valen ante
  //    Hacienda: el PDF es solo la representación gráfica.
  const { xml, xmlHacienda } = await alanubeXmlFiles(cfg, String(docId), kind, companyId);
  if (xml) out.push({ filename: `${base}.xml`, content: xml });
  if (xmlHacienda) out.push({ filename: `${base}-respuesta-hacienda.xml`, content: xmlHacienda });

  // 2) PDF por el endpoint dedicado (base64). Requiere idCompany y el tipo de
  //    documento tal como lo nombra Alanube ('invoice', 'ticket', 'credit-note',
  //    'debit-note'). Un tipo mal escrito no da error: devuelve vacío, y el
  //    correo sale sin PDF sin que nada lo explique.
  if (!companyId) {
    console.warn(`[FE email] sin idCompany: no se puede pedir el PDF de ${base}`);
  } else {
    try {
      const r: any = await client.getDocumentPdf(String(docId), String(kind), String(companyId));
      const pdf = await toB64(r?.pdf ?? deepFind(r, /^pdf$/i, 12_000_000));
      if (pdf) out.push({ filename: `${base}.pdf`, content: pdf });
      else console.warn(`[FE email] Alanube no devolvió PDF de ${base} (tipo "${kind}", doc ${docId})`);
    } catch (e: any) {
      console.warn(`[FE email] PDF no disponible de ${base} (tipo "${kind}"):`, e?.message);
    }
  }

  return out;
}

/**
 * Arma y envía el correo del comprobante electrónico con XML/PDF adjuntos.
 *
 * Devuelve si el correo llevó XML. Sin él no es un comprobante entregado, y
 * quien llama no debe marcarlo como enviado: si lo marca, la bitácora dice que
 * el cliente ya lo tiene y nadie lo vuelve a mandar.
 */
/**
 * Datos del negocio y de la venta para armar el correo del comprobante.
 *
 * Nunca rompe el envío: si algo no se puede leer (un logo que no está, líneas
 * de una factura importada sin detalle), el correo sale con lo que haya.
 */
async function datosParaCorreo(tenantId: string, invoiceId: string): Promise<{
  negocio: DatosCorreoComprobante['negocio'];
  fecha: string | null; nota: string | null; subtotal: number | null; impuesto: number | null;
  lineas: DatosCorreoComprobante['lineas'];
}> {
  const vacio = { negocio: { nombre: 'Comprobante electrónico' }, fecha: null, nota: null, subtotal: null, impuesto: null, lineas: [] };
  try {
    const [cfg, recibo, general, venta] = await Promise.all([
      loadFEConfig(tenantId),
      db.from('settings').select('config').eq('tenant_id', tenantId).eq('type', 'receipt').maybeSingle(),
      db.from('settings').select('config').eq('tenant_id', tenantId).eq('type', 'general').maybeSingle(),
      db.from('invoices').select('issued_at, created_at, subtotal, tax_amount, notes, invoice_items(*)')
        .eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle(),
    ]);
    const rc = ((recibo as any)?.data?.config ?? {}) as any;
    const gc = ((general as any)?.data?.config ?? {}) as any;
    const v = ((venta as any)?.data ?? {}) as any;

    const razonSocial = String(cfg.emisor_name ?? '').trim() || null;
    const comercial = String(cfg.emisor_commercial_name ?? '').trim() || null;
    return {
      negocio: {
        nombre: comercial || razonSocial || String(gc.businessName ?? '').trim() || 'Comprobante electrónico',
        razonSocial,
        cedula: String(cfg.emisor_identification ?? '').trim() || null,
        telefono: String(cfg.emisor_phone ?? gc.phone ?? '').trim() || null,
        correo: String(cfg.emisor_email ?? gc.email ?? '').trim() || null,
        direccion: String(cfg.emisor_address ?? gc.address ?? '').trim() || null,
        logoUrl: String(rc.logoUrl ?? '').trim() || null,
      },
      fecha: v.issued_at ?? v.created_at ?? null,
      /**
       * La NOTA de la factura, para que el cliente la vea.
       *
       * El PDF lo genera Alanube y su plantilla no tiene dónde ponerla, así que
       * la nota («entrega el jueves», «orden de compra 4471») no le llegaba al
       * cliente por ningún lado: ni en el PDF, ni en el correo, ni en el XML.
       * En el XML ya va (bloque `Otros`); el correo lo escribimos nosotros, y
       * es el único de los tres que seguro se lee.
       */
      nota: String(v.notes ?? '').trim() || null,
      subtotal: v.subtotal != null ? Number(v.subtotal) : null,
      impuesto: v.tax_amount != null ? Number(v.tax_amount) : null,
      lineas: ((v.invoice_items ?? []) as any[]).map(it => ({
        nombre: String(it.product_name ?? 'Producto'),
        cantidad: Number(it.quantity ?? 0),
        precio: Number(it.unit_price ?? 0),
        importe: Number(it.subtotal ?? 0),
      })),
    };
  } catch (e: any) {
    console.warn('[FE email] datos del correo:', e?.message);
    return vacio;
  }
}

async function sendComprobanteEmail(to: string, i: {
  invoice_number: string; fe_clave: string; fe_consecutivo?: string | null;
  fe_status?: string | null; total?: number | null; customer_name?: string | null; fe_xml?: string | null;
  fe_xml_hacienda?: string | null;
}, attachments?: Array<{ filename: string; content: string }>,
  ctx?: { tenantId: string; invoiceId: string }): Promise<{ hasXml: boolean; hasRespuesta: boolean }> {
  // Adjuntos de Alanube. Si el XML no vino, se adjunta el `fe_xml` guardado:
  // al cliente le sirve igual y es el que Hacienda reconoce. Un correo con solo
  // el PDF no es un comprobante entregado.
  const atts = [...(attachments ?? [])];
  const esRespuesta = (f: string) => /respuesta-hacienda\.xml$/i.test(f);
  if (!atts.some(a => a.filename.toLowerCase().endsWith('.xml') && !esRespuesta(a.filename))) {
    // `fe_xml` puede estar en XML plano o, en filas viejas, en base64.
    const saved = await toB64(i.fe_xml);
    if (saved) atts.push({ filename: `${i.fe_clave}.xml`, content: saved });
  }
  /**
   * LA ACEPTACIÓN DE HACIENDA VA SIEMPRE QUE EXISTA.
   *
   * Si el proveedor no la devolvió en este momento —se cayó, o todavía no la
   * publicó— se usa la que quedó guardada en la factura. El portal del cliente
   * no da por recibida una factura sin ella, y depender de que el proveedor
   * esté en pie cada vez que se manda un correo es lo que hacía que llegara a
   * medias.
   */
  if (!atts.some(a => esRespuesta(a.filename))) {
    const guardada = await toB64(i.fe_xml_hacienda);
    if (guardada) atts.push({ filename: `${i.fe_clave}-respuesta-hacienda.xml`, content: guardada });
  }
  const extra = ctx ? await datosParaCorreo(ctx.tenantId, ctx.invoiceId)
    : { negocio: { nombre: 'Comprobante electrónico' }, fecha: null, nota: null, subtotal: null, impuesto: null, lineas: [] };

  const datos: DatosCorreoComprobante = {
    negocio: extra.negocio,
    numero: i.invoice_number,
    clave: i.fe_clave,
    estado: i.fe_status ?? null,
    cliente: i.customer_name ?? null,
    fecha: extra.fecha,
    nota: extra.nota,
    subtotal: extra.subtotal,
    impuesto: extra.impuesto,
    total: Number(i.total ?? 0),
    lineas: extra.lineas,
  };

  /**
   * EL PDF LO HACEMOS NOSOTROS.
   *
   * El que adjuntábamos lo generaba Alanube, y su plantilla no tiene dónde
   * mostrar la NOTA de la factura: lo que el negocio le escribe al cliente
   * —«entrega el jueves», una orden de compra— no llegaba a ninguna parte, y no
   * se podía arreglar de nuestro lado porque esa plantilla es de ellos.
   *
   * El nuestro tiene la forma del tiquete, la misma del correo, y lleva todo lo
   * que la representación impresa necesita. El comprobante con validez legal
   * sigue siendo el XML, que va adjunto en el mismo correo.
   *
   * Si fallara, se deja el de Alanube: antes un PDF de ellos que ninguno.
   */
  try {
    const { comprobantePdfBase64 } = await import('../services/comprobantePdf.js');
    const propio = await comprobantePdfBase64(datos);
    if (propio) {
      // Fuera el PDF de Alanube: dos PDF en el mismo correo solo confunden.
      // (`i` acá arriba es la factura: el índice se llama distinto a propósito.)
      for (let k = atts.length - 1; k >= 0; k--) {
        if (atts[k].filename.toLowerCase().endsWith('.pdf')) atts.splice(k, 1);
      }
      atts.push({ filename: `${i.fe_clave}.pdf`, content: propio });
    }
  } catch (e: any) {
    console.warn('[FE email] no se pudo generar nuestro PDF, va el de Alanube:', e?.message);
  }

  // Después de resolver el PDF: el aviso de adjuntos tiene que decir lo que de
  // verdad se está mandando.
  const nombres = atts.map(a => a.filename.toLowerCase());
  datos.adjuntos = {
    xml: nombres.some(f => f.endsWith('.xml') && !f.includes('respuesta')),
    respuesta: nombres.some(f => f.includes('respuesta') && f.endsWith('.xml')),
    pdf: nombres.some(f => f.endsWith('.pdf')),
  };

  await sendEmail({
    to,
    /* Para el contador de consumo de Resend: este es el correo de más volumen
       del sistema, y sin el negocio no se sabe a quién se le va la cuota. */
    tenantId: ctx?.tenantId ?? null, kind: 'comprobante',
    subject: comprobanteEmailAsunto(datos),
    html: comprobanteEmailHtml(datos),
    // Si el cliente responde, que le llegue al negocio y no a la cuenta del sistema.
    replyTo: datos.negocio.correo && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(datos.negocio.correo)
      ? datos.negocio.correo : undefined,
    attachments: atts.length ? atts : undefined,
  });
  return {
    hasXml: atts.some(a => a.filename.toLowerCase().endsWith('.xml') && !esRespuesta(a.filename)),
    hasRespuesta: atts.some(a => esRespuesta(a.filename)),
  };
}

/**
 * Guarda en la factura el XML firmado que entregó Alanube, si aún no estaba.
 *
 * `fe_xml` es el respaldo del correo cuando Alanube no responde, pero solo se
 * llenaba al descargar el XML desde la bitácora: en el primer envío casi nunca
 * estaba. Ahora se guarda la primera vez que se baja para mandarlo.
 */
async function saveFeXml(
  tenantId: string, invoiceId: string, clave: string,
  attachments: Array<{ filename: string; content: string }> | undefined, current: string | null | undefined,
  currentHacienda?: string | null,
): Promise<void> {
  const aTexto = (b64: string | undefined): string | null => {
    if (!b64) return null;
    const plain = Buffer.from(b64, 'base64').toString('utf8');
    return plain.replace(/^\ufeff/, '').trimStart().startsWith('<') ? plain : null;
  };

  const patch: Record<string, string> = {};

  if (!current) {
    const x = aTexto(attachments?.find(x => x.filename === `${clave}.xml`)?.content);
    if (x) patch.fe_xml = x;
  }

  /**
   * EL XML DE RESPUESTA DE HACIENDA, guardado también.
   *
   * Un comprobante entregado son DOS archivos: la factura firmada y la
   * ACEPTACIÓN. Los portales de proveedores grandes no dan por recibida una
   * factura hasta tener la aceptación —la marcan «SIN RECIBIR» aunque Hacienda
   * ya la haya aceptado—. Antes se le pedía al proveedor justo al mandar el
   * correo: si Hacienda todavía no había contestado, el correo salía sin ella y
   * el comprobante quedaba marcado como enviado para siempre.
   */
  if (!currentHacienda) {
    const r = aTexto(attachments?.find(x => /respuesta-hacienda\.xml$/i.test(x.filename))?.content);
    if (r) patch.fe_xml_hacienda = r;
  }

  if (Object.keys(patch).length === 0) return;
  let upd = await db.from('invoices').update(patch)
    .eq('id', invoiceId).eq('tenant_id', tenantId);
  /* La columna es de la migración 147: sin ella se guarda al menos el XML de
     la factura, que es lo que ya funcionaba. */
  if (upd.error && /fe_xml_hacienda/.test(upd.error.message ?? '')) {
    const { fe_xml_hacienda: _r, ...resto } = patch;
    if (Object.keys(resto).length > 0) {
      await db.from('invoices').update(resto)
        .eq('id', invoiceId).eq('tenant_id', tenantId).then(() => {}, () => {});
    }
  }
}

/**
 * Correo de destino del comprobante: primero el de la factura, luego el de la
 * ficha del cliente. null si no hay o está mal escrito.
 *
 * Al cobrar se le pide el correo a quien no está registrado —el que llega una
 * vez y pide factura— y ese dato queda en la factura, no en una ficha. Manda el
 * de la factura: es el que dio para ESTA compra.
 */
async function customerEmailOf(inv: { customer_email?: string | null; customer_id?: string | null; invoice_number?: string | null }): Promise<string | null> {
  let email: string | null = String(inv.customer_email ?? '').trim() || null;
  if (!email && inv.customer_id) {
    const { data: cust } = await db.from('customers').select('email').eq('id', inv.customer_id).maybeSingle();
    email = String((cust as any)?.email ?? '').trim() || null;
  }
  // Correo mal escrito: mejor no intentarlo y dejarlo dicho, porque el envío
  // fallido se pierde en el log y nadie se entera de que el cliente no recibió.
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.warn(`[FE email] correo inválido en la factura ${inv.invoice_number}: ${email}`);
    return null;
  }
  return email;
}

// Envía AUTOMÁTICAMENTE el comprobante COMPLETO (XML + respuesta de Hacienda +
// PDF) al correo del cliente. Se llama al ACEPTARSE la factura. Marca la factura
// para no reenviar (fe_emailed) en cada refresco.
/**
 * Guarda el XML firmado del comprobante en la factura, SIN depender del correo.
 *
 * Antes el XML solo se guardaba como efecto de mandar el correo al cliente. Si
 * el cliente no tenía correo —el caso de casi todos los tiquetes—, el envío se
 * cortaba antes y el XML nunca quedaba guardado: el negocio no tenía copia del
 * documento que vale ante Hacienda, y dependía de que Alanube lo conservara.
 *
 * Solo pide el XML (no el PDF, que es lento y no hace falta guardar). Nunca
 * rompe a quien la llama: devuelve si quedó guardado.
 */
export async function guardarXmlDelComprobante(
  tenantId: string, invoiceId: string, opts: { plazoMs?: number } = {},
): Promise<boolean> {
  try {
    const { data: inv } = await db.from('invoices')
      .select('fe_clave, fe_consecutivo, fe_xml, document_type')
      .eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
    const i = inv as any;
    if (!i) return false;
    if (i.fe_xml) return true;                      // ya estaba guardado
    if (!i.fe_consecutivo || !i.fe_clave) return false;

    const cfg = await loadFEConfig(tenantId);
    const plazo = Math.max(1_000, opts.plazoMs ?? 12_000);
    const archivos = await Promise.race([
      alanubeXmlFiles(cfg, String(i.fe_consecutivo), feKindOf(i.document_type), feCompanyId(cfg)),
      new Promise<null>(res => setTimeout(() => res(null), plazo)),
    ]);
    if (!archivos?.xml) return false;               // todavía no está publicado

    await saveFeXml(tenantId, invoiceId, String(i.fe_clave),
      [{ filename: `${i.fe_clave}.xml`, content: archivos.xml }], null);
    return true;
  } catch (e: any) {
    console.warn('[FE xml] no se pudo guardar:', e?.message);
    return false;
  }
}

/** Qué pasó con un envío automático: lo usa el barrido de reintentos. */
/**
 * Intento a partir del cual el correo sale CON LO QUE HAYA.
 *
 * El barrido reintenta hasta 6 veces esperando 20 minutos: son unas dos horas
 * de margen para que Hacienda conteste y el proveedor publique la aceptación.
 * Pasado eso, mandar la factura sin la aceptación es mejor que no mandar nada.
 */
const ULTIMO_INTENTO_CORREO = 5;

export type ResultadoEnvio =
  | 'enviado' | 'ya_enviado' | 'sin_correo' | 'sin_xml' | 'error'
  /** Aceptada, pero el XML de aceptación todavía no está: se espera y se reintenta. */
  | 'sin_respuesta';

export async function autoSendComprobanteToCustomer(
  tenantId: string, invoiceId: string,
  opts: { soloConXml?: boolean } = {},
): Promise<ResultadoEnvio> {
  try {
    const cfg = await loadFEConfig(tenantId);
    /* `fe_xml_hacienda` es de la migración 147. Si no corrió, PostgREST falla
       la consulta ENTERA y la factura se leería como inexistente: dejaría de
       salir TODO correo de comprobante hasta que alguien corra la migración.
       Por eso se reintenta sin esa columna. */
    const campos = 'invoice_number, fe_clave, fe_consecutivo, fe_status, fe_xml, total,'
      + ' customer_name, customer_id, customer_email, document_type, fe_emailed, fe_email_attempts';
    let q: any = await db.from('invoices').select(`${campos}, fe_xml_hacienda`)
      .eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
    let sinColumna147 = false;
    if (q.error && /fe_xml_hacienda/.test(q.error.message ?? '')) {
      sinColumna147 = true;
      q = await db.from('invoices').select(campos)
        .eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
    }
    const inv = q.data;
    if (!inv || (inv as any).fe_emailed) return 'ya_enviado';

    const email = await customerEmailOf(inv as any);
    if (!email) {
      console.log(`[FE email] la factura ${(inv as any).invoice_number} no tiene correo de destino`);
      // Que no haya a quién mandarlo no quiere decir que no haya que guardarlo.
      await guardarXmlDelComprobante(tenantId, invoiceId);
      return 'sin_correo';
    }
    const atts = cfg.fe_provider === 'alanube'
      ? await alanubeAttachments(cfg, (inv as any).fe_consecutivo, feKindOf((inv as any).document_type), (inv as any).fe_clave, feCompanyId(cfg))
      : undefined;
    /**
     * Al emitir se manda SOLO si el XML ya está.
     *
     * Un comprobante sin XML no le sirve al cliente para nada, y mandarlo igual
     * obligaría a mandar un segundo correo cuando el XML aparezca. Si todavía no
     * está, no se hace nada acá: el envío al aceptarse lo toma.
     */
    if (opts.soloConXml) {
      const hayXml = !!(inv as any).fe_xml
        || (atts ?? []).some((a: any) => String(a?.filename ?? '').toLowerCase().endsWith('.xml'));
      if (!hayXml) return 'sin_xml';
    }
    await saveFeXml(tenantId, invoiceId, (inv as any).fe_clave, atts,
      (inv as any).fe_xml, (inv as any).fe_xml_hacienda);

    /**
     * ACEPTADA SIN SU XML DE ACEPTACIÓN: SE ESPERA, NO SE MANDA A MEDIAS.
     *
     * El portal del cliente no da por recibida una factura sin la aceptación
     * —la marca «SIN RECIBIR» aunque Hacienda ya la haya aceptado—, así que un
     * correo sin ella no resuelve nada y además gasta el único aviso que el
     * cliente va a leer. Hacienda suele tardar segundos; el reintento la toma
     * más tarde con todo adjunto.
     *
     * Pero NO para siempre: en el último intento sale con lo que haya. Que el
     * cliente reciba la factura tarde y sin la aceptación es malo; que no la
     * reciba nunca es peor, y el negocio no se entera.
     */
    const aceptada = String((inv as any).fe_status ?? '') === 'accepted';
    const intentos = Number((inv as any).fe_email_attempts ?? 0);
    const hayRespuesta = !!(inv as any).fe_xml_hacienda
      || (atts ?? []).some((a: any) => /respuesta-hacienda\.xml$/i.test(String(a?.filename ?? '')));
    /* Sin la migración 147 no hay dónde guardar la aceptación, así que esperar
       a tenerla sería esperar a algo que no puede llegar: el comprobante se
       quedaría dos horas sin salir en cada venta. Se manda como antes. */
    if (!sinColumna147 && aceptada && !hayRespuesta && intentos < ULTIMO_INTENTO_CORREO) {
      console.log(`[FE email] la factura ${(inv as any).invoice_number} espera el XML de aceptación (intento ${intentos})`);
      return 'sin_respuesta';
    }

    const { hasXml, hasRespuesta } = await sendComprobanteEmail(email, inv as any, atts, { tenantId, invoiceId });
    if (!hasXml) {
      // Sale lo que hay (el PDF), pero sin marcarla: en la bitácora queda como
      // no enviada para que se reenvíe cuando Alanube publique el XML.
      console.warn(`[FE email] la factura ${(inv as any).invoice_number} se envió SIN XML: no se marca como enviada`);
      return 'sin_xml';
    }
    if (aceptada && !hasRespuesta) {
      console.warn(`[FE email] la factura ${(inv as any).invoice_number} se envió SIN la aceptación de Hacienda`);
    }
    await db.from('invoices').update({ fe_emailed: true }).eq('id', invoiceId).eq('tenant_id', tenantId).then(() => {}, () => {});
    return 'enviado';
  } catch (e: any) {
    console.warn('[FE email auto-accept] no se pudo enviar:', e?.message);
    return 'error';
  }
}

/**
 * REINTENTA los correos de comprobantes aceptados que nunca salieron.
 *
 * El envío automático ocurre una sola vez, al aceptarse. Si falló —el XML
 * todavía no estaba, el correo no respondió— nada lo volvía a intentar y el
 * cliente se quedaba sin su comprobante sin que nadie lo supiera.
 *
 * Reglas para no martillar:
 *   · Solo los de los últimos 10 días: más atrás ya no es un fallo pasajero.
 *   · Máximo 6 intentos por comprobante, con 20 minutos entre uno y otro.
 *   · Primero los que nunca se reintentaron; así uno que falla siempre no
 *     tapa a los demás.
 *   · Con tiempo límite: termina bien aunque queden pendientes.
 *
 * Funciona aunque la migración 111 no se haya corrido: sin las columnas de
 * intentos, reintenta igual, solo que sin tope.
 */
export async function reintentarCorreosPendientes(opts: {
  tenantId?: string; limite?: number; presupuestoMs?: number;
} = {}): Promise<{ revisados: number; enviados: number; sin_correo: number; sin_xml: number; errores: number; cortado_por_tiempo: boolean }> {
  const limite = Math.max(1, Math.min(50, opts.limite ?? 20));
  const presupuesto = Math.max(2_000, opts.presupuestoMs ?? 20_000);
  const arranque = Date.now();
  const res = { revisados: 0, enviados: 0, sin_correo: 0, sin_xml: 0, errores: 0, cortado_por_tiempo: false };

  const desde = new Date(Date.now() - 10 * 86400000).toISOString();
  const esperaAntes = new Date(Date.now() - 20 * 60000).toISOString();

  const armar = (conIntentos: boolean) => {
    let q = db.from('invoices')
      .select('id, tenant_id')
      .eq('fe_status', 'accepted')
      .not('fe_clave', 'is', null)
      // Los comprobantes de DEMO quedan fuera: no existe XML que adjuntar y el
      // reintento los tomaría una y otra vez para siempre.
      .or(`fe_environment.is.null,fe_environment.neq.${AMBIENTE_DEMO}`)
      // Nulo en las filas anteriores a la columna: también cuenta como no enviado.
      .or('fe_emailed.is.null,fe_emailed.eq.false')
      .gte('issued_at', desde);
    if (opts.tenantId) q = q.eq('tenant_id', opts.tenantId);
    if (conIntentos) {
      q = q.lt('fe_email_attempts', 6)
        .or(`fe_email_last_attempt.is.null,fe_email_last_attempt.lt.${esperaAntes}`)
        .order('fe_email_last_attempt', { ascending: true, nullsFirst: true });
    } else {
      q = q.order('issued_at', { ascending: false });
    }
    return q.limit(limite);
  };

  let conIntentos = true;
  let { data, error } = await armar(true);
  if (error && /fe_email_attempts|fe_email_last_attempt/.test(error.message)) {
    conIntentos = false;                                // migración 111 sin correr
    ({ data, error } = await armar(false));
  }
  if (error) throw new Error(error.message);

  for (const row of (data ?? []) as any[]) {
    if (Date.now() - arranque > presupuesto) { res.cortado_por_tiempo = true; break; }
    res.revisados++;

    // El intento se anota ANTES de enviar: si la función muere a mitad, el
    // próximo barrido igual respeta la espera y no lo repite de inmediato.
    if (conIntentos) {
      const { data: actual } = await db.from('invoices')
        .select('fe_email_attempts').eq('id', row.id).maybeSingle();
      await db.from('invoices').update({
        fe_email_attempts: Number((actual as any)?.fe_email_attempts ?? 0) + 1,
        fe_email_last_attempt: new Date().toISOString(),
      }).eq('id', row.id).then(() => {}, () => {});
    }

    const r = await autoSendComprobanteToCustomer(row.tenant_id, row.id);
    if (r === 'enviado') res.enviados++;
    else if (r === 'sin_correo') res.sin_correo++;
    /* «Sin la aceptación» se cuenta junto a «sin XML»: las dos son lo mismo
       para quien mira el resumen —un comprobante que todavía no salió porque
       le falta un archivo— y separarlas obligaría a tocar la forma que ya leen
       las pantallas. El log sí distingue cuál de los dos falta. */
    else if (r === 'sin_xml' || r === 'sin_respuesta') res.sin_xml++;
    else if (r === 'error') res.errores++;
  }
  return res;
}

/**
 * Manda el comprobante electrónico de una factura a un correo.
 *
 * Es lo mismo que hace «reenviar» desde la bitácora, pero como función, para que
 * otras pantallas —la caja, por ejemplo— manden el comprobante DE VERDAD (XML
 * firmado + respuesta de Hacienda + PDF) en vez de un resumen en HTML.
 */
export async function sendComprobanteToCustomer(
  tenantId: string, invoiceId: string, to: string,
): Promise<{ hasXml: boolean }> {
  const campos = 'invoice_number, fe_clave, fe_consecutivo, fe_status, fe_xml, total, customer_name, document_type';
  let q: any = await db.from('invoices').select(`${campos}, fe_xml_hacienda`)
    .eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
  // Sin la migración 147 se reenvía igual, con lo que el proveedor devuelva.
  if (q.error && /fe_xml_hacienda/.test(q.error.message ?? '')) {
    q = await db.from('invoices').select(campos)
      .eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
  }
  const i = q.data as any;
  if (!i?.fe_clave) throw new Error('La factura no fue emitida electrónicamente');

  const cfg = await loadFEConfig(tenantId);
  const attachments = cfg.fe_provider === 'alanube'
    ? await alanubeAttachments(cfg, i.fe_consecutivo, feKindOf(i.document_type), i.fe_clave, feCompanyId(cfg))
    : undefined;

  await saveFeXml(tenantId, invoiceId, i.fe_clave, attachments, i.fe_xml, i.fe_xml_hacienda);
  const { hasXml, hasRespuesta } = await sendComprobanteEmail(to, i, attachments, { tenantId, invoiceId });
  /* El reenvío a mano SÍ sale siempre —lo pidió una persona, ahora— pero solo
     se marca como entregado si llevó la aceptación: si no, el barrido lo
     vuelve a mandar completo cuando el XML aparezca. */
  if (hasXml && (String(i.fe_status ?? '') !== 'accepted' || hasRespuesta)) {
    await db.from('invoices').update({ fe_emailed: true })
      .eq('id', invoiceId).eq('tenant_id', tenantId).then(() => {}, () => {});
  }
  return { hasXml };
}

// POST /resend-email — reenvía un comprobante por correo.
//
// body: { invoice_id, email, kind?: 'invoice' | 'nc' | 'nd' }
//
// `kind` decide QUÉ documento se manda. Antes siempre iba la factura, así que
// una nota de crédito no se podía reenviar nunca: el cliente que anulaba una
// compra se quedaba sin el comprobante que la respalda ante Hacienda, y desde la
// bitácora no había forma de mandárselo.
/**
 * Envía la NOTA al cliente cuando Hacienda la ACEPTA.
 *
 * La factura ya se enviaba sola al aceptarse; la nota de crédito no, así que el
 * cliente al que se le anulaba una compra nunca recibía el comprobante que la
 * respalda. Para él eso importa tanto como la factura: es lo que sustenta que ya
 * no debe ese IVA.
 *
 * La marca de «ya enviado» usa una columna propia si existe y, si no, se envía
 * igual: duplicar un correo es molesto, pero no mandarlo le deja al cliente un
 * hueco en su contabilidad.
 */
export async function autoSendNotaToCustomer(
  tenantId: string, invoiceId: string, kind: 'nc' | 'nd',
): Promise<void> {
  try {
    const claveCol = kind === 'nc' ? 'fe_nc_clave' : 'fe_nd_clave';
    const docCol   = kind === 'nc' ? 'fe_nc_doc_id' : 'fe_nd_doc_id';
    const sentCol  = kind === 'nc' ? 'fe_nc_emailed' : 'fe_nd_emailed';

    const { data: inv } = await db.from('invoices')
      .select(`invoice_number, total, customer_name, customer_id, customer_email, document_type, ${claveCol}, ${docCol}`)
      .eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
    const i = inv as any;
    if (!i?.[claveCol]) return;

    // Si la columna de "ya enviado" existe y está marcada, no se repite.
    try {
      const { data: sent } = await db.from('invoices').select(sentCol).eq('id', invoiceId).maybeSingle();
      if ((sent as any)?.[sentCol]) return;
    } catch { /* la columna no existe: se envía igual */ }

    // Mismo criterio que la factura: el correo que dio en la compra, y si no,
    // el de su ficha. Antes solo se miraba la ficha, así que al cliente de paso
    // nunca le llegaba la nota.
    const email = await customerEmailOf(i);
    if (!email) return;   // sin correo del cliente no hay a dónde mandarlo

    const cfg = await loadFEConfig(tenantId);
    const label = kind === 'nc' ? 'Nota de crédito' : 'Nota de débito';
    const atts = cfg.fe_provider === 'alanube'
      ? await alanubeAttachments(cfg, i[docCol] ?? i[claveCol],
          (kind === 'nc' ? 'credit-note' : 'debit-note') as any, i[claveCol], feCompanyId(cfg))
      : undefined;

    const { hasXml } = await sendComprobanteEmail(email, {
      ...i,
      fe_clave: i[claveCol],
      invoice_number: `${label} · ${i.invoice_number}`,
      fe_xml: null,   // el XML guardado es el de la factura, no el de la nota
    } as any, atts, { tenantId, invoiceId });
    if (!hasXml) {
      console.warn(`[FE email nota] ${label} de ${i.invoice_number} se envió SIN XML: no se marca como enviada`);
      return;
    }

    await db.from('invoices').update({ [sentCol]: true })
      .eq('id', invoiceId).eq('tenant_id', tenantId).then(() => {}, () => {});
  } catch (e: any) {
    console.warn('[FE email nota] no se pudo enviar:', e?.message);
  }
}

/** Error con código HTTP, para que la ruta que llama responda con el correcto. */
function conEstado(mensaje: string, status: number): Error {
  return Object.assign(new Error(mensaje), { status });
}

/**
 * Reenvía por correo un comprobante (factura, nota de crédito o de débito).
 *
 * Es la misma lógica para el negocio (FE Facturas) y para el panel admin
 * (Bitácora FE). Tenerla en un solo lugar evita que las dos pantallas terminen
 * mandando correos distintos para el mismo comprobante.
 *
 * `emailIndicado` vacío = el correo del cliente.
 */
export async function reenviarComprobante(
  tenantId: string, invoice_id: string, emailIndicado: string | null | undefined,
  kind?: string | null,
) {
    const which: 'invoice' | 'nc' | 'nd' =
      kind === 'nc' || kind === 'nd' ? kind : 'invoice';

    const { data: inv } = await db.from('invoices')
      .select('invoice_number, fe_clave, fe_consecutivo, fe_status, fe_xml, total, customer_name, customer_email, customer_id, document_type, '
        + 'fe_nc_clave, fe_nc_doc_id, fe_nd_clave, fe_nd_doc_id')
      .eq('id', invoice_id).eq('tenant_id', tenantId).maybeSingle();
    if (!inv) throw conEstado('Factura no encontrada', 404);
    const i = inv as any;

    // Sin correo indicado se usa el del cliente: el de la compra, o el de su
    // ficha. Desde la bitácora casi siempre se quiere reenviar al mismo cliente.
    const email = String(emailIndicado ?? '').trim() || await customerEmailOf(i);
    if (!email) {
      throw conEstado('Este cliente no tiene correo registrado: escribí a qué correo mandarlo.', 422);
    }

    // Documento a mandar: clave, id de Alanube y cómo llamarlo en el correo.
    const doc = which === 'nc'
      ? { clave: i.fe_nc_clave, docId: i.fe_nc_doc_id ?? i.fe_nc_clave, kind: 'credit-note', label: 'Nota de crédito' }
      : which === 'nd'
        ? { clave: i.fe_nd_clave, docId: i.fe_nd_doc_id ?? i.fe_nd_clave, kind: 'debit-note', label: 'Nota de débito' }
        : { clave: i.fe_clave, docId: i.fe_consecutivo, kind: feKindOf(i.document_type), label: null as string | null };

    if (!doc.clave) {
      throw conEstado(which === 'invoice'
        ? 'La factura no fue emitida electrónicamente'
        : `Esta factura no tiene ${which === 'nc' ? 'nota de crédito' : 'nota de débito'} emitida.`, 422);
    }

    // Con Alanube, bajamos XML + respuesta de Hacienda + PDF para adjuntar.
    const cfg = await loadFEConfig(tenantId);
    const attachments = cfg.fe_provider === 'alanube'
      ? await alanubeAttachments(cfg, doc.docId, doc.kind as any, doc.clave, feCompanyId(cfg))
      : undefined;
    if (which === 'invoice') await saveFeXml(tenantId, invoice_id, doc.clave, attachments, i.fe_xml);

    // El correo se arma con la clave y el número del documento que se manda: si
    // fuera con los de la factura, el cliente recibiría una nota de crédito
    // rotulada como factura y no sabría qué guardar.
    const { hasXml } = await sendComprobanteEmail(email, {
      ...i,
      fe_clave: doc.clave,
      invoice_number: doc.label ? `${doc.label} · ${i.invoice_number}` : i.invoice_number,
      // El XML guardado es el de la FACTURA: no sirve para la nota.
      fe_xml: which === 'invoice' ? i.fe_xml : null,
    }, attachments, { tenantId, invoiceId: invoice_id });

    // Solo la factura marca `fe_emailed`: ese check de la bitácora significa
    // «el comprobante de venta ya se envió», y una nota no lo reemplaza. Y solo
    // si llevó el XML: sin él no es un comprobante entregado.
    if (which === 'invoice' && hasXml) {
      await db.from('invoices').update({ fe_emailed: true }).eq('id', invoice_id).eq('tenant_id', tenantId).then(() => {}, () => {});
    }
    const hasPdf = (attachments ?? []).some(a => a.filename.toLowerCase().endsWith('.pdf'));
    return {
      ok: true, kind: which, attachments: attachments?.length ?? 0, pdf: hasPdf, xml: hasXml,
      // Se avisa en vez de fallar: el correo ya salió con lo que había. Sin PDF
      // sigue siendo un comprobante; sin XML no, y hay que reenviarlo después.
      warning: !hasXml
        ? 'Se envió SIN XML: Alanube no lo devolvió todavía. Reenviá el comprobante más tarde.'
        : hasPdf ? null : 'Se envió sin PDF: Alanube no lo devolvió para este documento.',
    };
}

hacienda.post('/resend-email', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { invoice_id, email, kind } = await c.req.json().catch(() => ({}));
    if (!invoice_id || !email) return fail(c, 'Falta invoice_id o email', 422);
    return ok(c, await reenviarComprobante(tenantId, invoice_id, email, kind));
  } catch (err: any) { return fail(c, err.message, err?.status ?? 500); }
});

// GET /fe-xml/:id — XML firmado y respuesta de Hacienda, en base64, para
// descargarlos desde la bitácora. El XML es el comprobante de verdad: el
// contribuyente tiene que poder guardarlo, no solo ver el PDF.
/**
 * XML firmado y respuesta de Hacienda de un comprobante, en base64.
 *
 * Compartida entre FE Facturas (el negocio) y la Bitácora FE (el panel), para
 * que las dos descarguen exactamente lo mismo. Sirve también para las notas de
 * crédito y débito, que tienen su propio documento en Alanube.
 */
export async function obtenerXmlDelComprobante(
  tenantId: string, invoiceId: string, kind: 'invoice' | 'nc' | 'nd' = 'invoice',
) {
  const { data: inv } = await db.from('invoices')
    .select('fe_consecutivo, fe_clave, fe_xml, document_type, fe_nc_clave, fe_nc_doc_id, fe_nd_clave, fe_nd_doc_id')
    .eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
  if (!inv) throw conEstado('Factura no encontrada', 404);
  const i = inv as any;

  const doc = kind === 'nc'
    ? { clave: i.fe_nc_clave, docId: i.fe_nc_doc_id, tipo: 'credit-note', guardado: null as string | null }
    : kind === 'nd'
      ? { clave: i.fe_nd_clave, docId: i.fe_nd_doc_id, tipo: 'debit-note', guardado: null as string | null }
      : { clave: i.fe_clave, docId: i.fe_consecutivo, tipo: feKindOf(i.document_type), guardado: i.fe_xml as string | null };
  if (!doc.clave) throw conEstado('Este comprobante no fue emitido electrónicamente.', 422);
  const base = String(doc.clave);

  const cfg = await loadFEConfig(tenantId);
  let xml: string | null = null;
  let xmlHacienda: string | null = null;
  if (doc.docId) {
    ({ xml, xmlHacienda } = await alanubeXmlFiles(cfg, String(doc.docId), doc.tipo, feCompanyId(cfg)));
  }

  // Si Alanube no responde, sirve el XML guardado al emitir.
  if (!xml && doc.guardado) xml = await toB64(doc.guardado);
  else if (xml && kind === 'invoice' && !doc.guardado) {
    // Se guarda la primera vez que se baja: así sigue descargable aunque
    // después Alanube no responda.
    const plain = Buffer.from(xml, 'base64').toString('utf8');
    if (plain.trimStart().startsWith('<')) {
      await db.from('invoices').update({ fe_xml: plain })
        .eq('id', invoiceId).eq('tenant_id', tenantId).then(() => {}, () => {});
    }
  }

  if (!xml && !xmlHacienda) {
    throw conEstado(!doc.docId
      ? 'Este comprobante no tiene el id de Alanube guardado, así que no se puede pedir su XML. '
        + 'Si se importó por clave, cargá el «Consecutivo de Alanube» del correo.'
      : 'Alanube todavía no publica el XML de este comprobante. Probá de nuevo en unos minutos.', 404);
  }
  return {
    xml, xmlHacienda,
    filename: `${base}.xml`,
    filename_hacienda: `${base}-respuesta-hacienda.xml`,
  };
}

hacienda.get('/fe-xml/:id', async (c) => {
  try {
    const kind = c.req.query('kind');
    return ok(c, await obtenerXmlDelComprobante(
      c.get('tenantId'), c.req.param('id'),
      kind === 'nc' || kind === 'nd' ? kind : 'invoice'));
  } catch (err: any) { return fail(c, err.message, err?.status ?? 500); }
});

// GET /fe-pdf/:id — devuelve el PDF que genera ALANUBE (en base64) para abrirlo
// tal cual desde el botón "PDF". Solo aplica a comprobantes emitidos con Alanube.
/**
 * CONSOLIDADO de XML: los comprobantes de un período, EN TANDAS.
 *
 * El contribuyente tiene que guardar el XML de cada comprobante y el contador
 * los pide todos juntos al cerrar el mes. Bajarlos de a uno desde la bitácora
 * —cientos de tiquetes— no es trabajo de nadie.
 *
 * Va por tandas a propósito: los XML que no están guardados hay que pedírselos
 * a Alanube uno por uno, y el servidor muere a los 30 segundos. Con tandas
 * chicas cada llamada termina rápido, la pantalla puede mostrar cuánto lleva, y
 * un período grande deja de ser «esperar sin saber» o un error a los 30s.
 *
 * ?from=&to= (AAAA-MM-DD) · ?tipo=todos|factura|tiquete · ?desde_fila= · ?cantidad=
 */
hacienda.get('/fe-xml-lote', async (c) => {
  const tenantId = c.get('tenantId');
  try {
    const desde = c.req.query('from');
    const hasta = c.req.query('to');
    const tipo = String(c.req.query('tipo') ?? 'todos');
    const inicio = Math.max(0, parseInt(String(c.req.query('desde_fila') ?? '0'), 10) || 0);
    const cantidad = Math.min(50, Math.max(1, parseInt(String(c.req.query('cantidad') ?? '15'), 10) || 15));

    let q = db.from('invoices')
      .select('id, invoice_number, issued_at, document_type, total, customer_name, status,'
        + ' fe_clave, fe_consecutivo, fe_status, fe_xml, fe_nc_clave, fe_nc_doc_id, fe_nd_clave, fe_nd_doc_id',
        { count: 'exact' })
      .eq('tenant_id', tenantId).not('fe_clave', 'is', null)
      .order('issued_at', { ascending: true })
      .range(inicio, inicio + cantidad - 1);
    if (desde) q = q.gte('issued_at', `${desde}T00:00:00`);
    if (hasta) q = q.lte('issued_at', endOfDay(hasta) ?? `${hasta}T23:59:59`);
    if (tipo === 'factura') q = q.eq('document_type', 'factura_electronica');
    if (tipo === 'tiquete') q = q.eq('document_type', 'tiquete_electronico');

    const { data, error, count } = await q;
    if (error) throw new Error(error.message);
    const filas = (data ?? []) as any[];

    const cfg = await loadFEConfig(tenantId);
    const tipoLabel = (d: string) => d === 'factura_electronica' ? 'Factura' : 'Tiquete';
    const archivos: Array<{ ruta: string; xml_base64: string }> = [];
    const resumen: Array<Record<string, any>> = [];

    for (const f of filas) {
      const fecha = String(f.issued_at ?? '').slice(0, 10);
      const carpeta = fecha.slice(0, 7) || 'sin-fecha';
      const clave = String(f.fe_clave ?? '');

      let xml: string | null = f.fe_xml ?? null;
      let motivo: string | null = null;
      if (!xml && f.fe_consecutivo) {
        try {
          const r = await alanubeXmlFiles(cfg, String(f.fe_consecutivo), feKindOf(f.document_type), feCompanyId(cfg));
          if (r.xml) {
            xml = Buffer.from(r.xml, 'base64').toString('utf8');
            // Queda guardado: la próxima vez sale de la base, sin esperar.
            await db.from('invoices').update({ fe_xml: xml })
              .eq('id', f.id).eq('tenant_id', tenantId).then(() => {}, () => {});
          } else motivo = 'el proveedor no devolvió el XML';
        } catch (e: any) { motivo = e?.message ?? 'no se pudo pedir al proveedor'; }
      } else if (!xml) {
        motivo = 'sin id del proveedor guardado';
      }

      if (xml) {
        archivos.push({
          ruta: `${carpeta}/${tipoLabel(f.document_type)}-${f.invoice_number ?? ''}-${clave}.xml`,
          xml_base64: Buffer.from(xml, 'utf8').toString('base64'),
        });
      }
      resumen.push({
        fecha, tipo: tipoLabel(f.document_type), consecutivo: f.invoice_number, clave,
        cliente: f.customer_name, monto: Number(f.total ?? 0),
        estado: f.status === 'cancelled' ? 'ANULADA' : (f.fe_status ?? ''),
        xml: xml ? 'incluido' : `no disponible (${motivo ?? 'sin XML'})`,
      });

      // Notas de crédito y débito del mismo comprobante.
      for (const [claveNota, docId, etiqueta, kind] of [
        [f.fe_nc_clave, f.fe_nc_doc_id, 'NotaCredito', 'credit-note'],
        [f.fe_nd_clave, f.fe_nd_doc_id, 'NotaDebito', 'debit-note'],
      ] as const) {
        if (!claveNota || !docId) continue;
        try {
          const r = await alanubeXmlFiles(cfg, String(docId), kind as any, feCompanyId(cfg));
          if (r.xml) {
            archivos.push({
              ruta: `${carpeta}/${etiqueta}-${claveNota}.xml`,
              xml_base64: Buffer.from(Buffer.from(r.xml, 'base64').toString('utf8'), 'utf8').toString('base64'),
            });
            resumen.push({
              fecha, tipo: etiqueta, consecutivo: f.invoice_number, clave: claveNota,
              cliente: f.customer_name, monto: '', estado: '', xml: 'incluido',
            });
          }
        } catch { /* la nota queda fuera; el comprobante ya está */ }
      }
    }

    return ok(c, {
      total: count ?? filas.length,
      desde_fila: inicio,
      procesados: filas.length,
      hay_mas: inicio + filas.length < (count ?? 0),
      archivos,
      resumen,
    });
  } catch (err: any) { return fail(c, err.message, err?.status ?? 500); }
});

/**
 * EL PDF DEL COMPROBANTE, como lo dibuja Alanube.
 *
 * Es la representación gráfica: lo que el cliente entiende. El que VALE ante
 * Hacienda es el XML —eso no cambia— pero cuando un negocio reclama «mandame la
 * factura», lo que quiere es el papel, y hasta ahora desde el panel solo se
 * podía bajar el XML, que un cliente no sabe abrir.
 *
 * Sale del mismo sitio que el adjunto del correo (`getDocumentPdf`), así que es
 * exactamente el mismo archivo que ya recibe el cliente por correo.
 *
 * Atiende también las notas de crédito y débito, que en la bitácora son filas
 * propias: son documentos distintos ante Hacienda y cada uno tiene su PDF.
 */
export async function obtenerPdfDelComprobante(
  tenantId: string, invoiceId: string, kind: 'invoice' | 'nc' | 'nd' = 'invoice',
) {
  const { data: inv } = await db.from('invoices')
    .select('fe_consecutivo, fe_clave, document_type, fe_nc_clave, fe_nc_doc_id, fe_nd_clave, fe_nd_doc_id')
    .eq('id', invoiceId).eq('tenant_id', tenantId).maybeSingle();
  if (!inv) throw conEstado('Factura no encontrada', 404);
  const i = inv as any;

  const doc = kind === 'nc'
    ? { clave: i.fe_nc_clave, docId: i.fe_nc_doc_id, tipo: 'credit-note' }
    : kind === 'nd'
      ? { clave: i.fe_nd_clave, docId: i.fe_nd_doc_id, tipo: 'debit-note' }
      : { clave: i.fe_clave, docId: i.fe_consecutivo, tipo: feKindOf(i.document_type) };

  if (!doc.clave) throw conEstado('Este comprobante no fue emitido electrónicamente.', 422);
  if (!doc.docId) {
    throw conEstado(
      'Este comprobante no tiene el id de Alanube guardado, así que no se puede pedir su PDF. '
      + 'Si se importó por clave, cargá el «Consecutivo de Alanube» del correo.', 404);
  }

  const cfg = await loadFEConfig(tenantId);
  const companyId = feCompanyId(cfg);
  if (!companyId) throw conEstado('La empresa no está registrada en Alanube', 422);

  const resp: any = await alanube.forTenant(cfg)
    .getDocumentPdf(String(doc.docId), String(doc.tipo), String(companyId));
  const pdf = await toB64(resp?.pdf ?? deepFind(resp, /^pdf$/i, 12_000_000));
  if (!pdf) throw conEstado('Alanube todavía no publica el PDF de este comprobante. Probá en unos minutos.', 404);

  return { pdf, filename: `${doc.clave || invoiceId}.pdf` };
}

hacienda.get('/fe-pdf/:id', async (c) => {
  try {
    const kind = c.req.query('kind');
    return ok(c, await obtenerPdfDelComprobante(
      c.get('tenantId'), c.req.param('id'),
      kind === 'nc' || kind === 'nd' ? kind : 'invoice'));
  } catch (err: any) { return fail(c, err.message, err?.status ?? 500); }
});

// GET /consecutivo-audit?from=&to= — TRAZABILIDAD de la numeración.
//
// Para qué existe: al compartir un solo contador, cada serie quedó con huecos.
// Los huecos no provocan rechazo, pero en una fiscalización aparece la pregunta
// «¿dónde están los comprobantes faltantes?». Este reporte la contesta número por
// número: por cada hueco dice qué comprobante —de otra serie— consumió ese
// número, con su clave y su fecha. Deja de ser una laguna y pasa a ser un
// desglose verificable contra el ATV.
hacienda.get('/consecutivo-audit', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const from = c.req.query('from');
    const to = c.req.query('to');

    let q = db.from('invoices')
      .select('id, invoice_number, issued_at, created_at, total, document_type, '
        + 'fe_clave, fe_status, fe_nc_clave, fe_nc_status, fe_nd_clave, fe_nd_status')
      .eq('tenant_id', tenantId);
    if (from) q = q.gte('created_at', from);
    if (to) q = q.lte('created_at', endOfDay(to));
    const { data, error } = await q;
    if (error) throw new Error(error.message);

    const TIPO_LABEL: Record<string, string> = {
      '01': 'Factura', '02': 'Nota de débito', '03': 'Nota de crédito', '04': 'Tiquete',
    };

    /** El consecutivo de 20 díg va EMBEBIDO en la clave de 50: posiciones 21–40. */
    const parseClave = (clave: any) => {
      const k = String(clave ?? '').replace(/\D/g, '');
      if (k.length < 41) return null;
      const cons = k.slice(21, 41);
      return {
        consecutivo: cons,
        sucursal: cons.slice(0, 3),
        terminal: cons.slice(3, 8),
        tipo: cons.slice(8, 10),
        numero: parseInt(cons.slice(10), 10),
      };
    };

    interface Doc {
      serie: string; tipo: string; tipo_label: string; numero: number;
      consecutivo: string; clave: string; fecha: string; total: number;
      estado: string; factura: string;
    }
    const docs: Doc[] = [];
    const push = (clave: any, estado: any, r: any) => {
      const p = parseClave(clave);
      if (!p || !Number.isFinite(p.numero)) return;
      docs.push({
        serie: `${p.sucursal}-${p.terminal}`,
        tipo: p.tipo, tipo_label: TIPO_LABEL[p.tipo] ?? p.tipo,
        numero: p.numero, consecutivo: p.consecutivo,
        clave: String(clave), fecha: r.issued_at ?? r.created_at ?? '',
        total: Number(r.total ?? 0), estado: String(estado ?? ''),
        factura: String(r.invoice_number ?? ''),
      });
    };
    for (const r of (data ?? []) as any[]) {
      push(r.fe_clave, r.fe_status, r);
      push(r.fe_nc_clave, r.fe_nc_status, r);
      push(r.fe_nd_clave, r.fe_nd_status, r);
    }

    // Índice número → documentos que lo usaron (en cualquier serie/tipo).
    const byNumber = new Map<number, Doc[]>();
    for (const d of docs) {
      const arr = byNumber.get(d.numero) ?? [];
      arr.push(d);
      byNumber.set(d.numero, arr);
    }

    // Agrupar por serie+tipo y detectar huecos y repetidos.
    const groups = new Map<string, Doc[]>();
    for (const d of docs) {
      const k = `${d.serie}|${d.tipo}`;
      groups.set(k, [...(groups.get(k) ?? []), d]);
    }

    const series = [...groups.entries()].map(([key, list]) => {
      const [serie, tipo] = key.split('|');
      list.sort((a, b) => a.numero - b.numero);
      const nums = list.map(d => d.numero);
      const min = nums[0], max = nums[nums.length - 1];

      // Repetidos: ESTO sí es un problema real y hay que verlo de primero.
      const seen = new Map<number, number>();
      for (const n of nums) seen.set(n, (seen.get(n) ?? 0) + 1);
      const repetidos = [...seen.entries()].filter(([, n]) => n > 1).map(([num]) => num);

      // Huecos, cada uno con su explicación.
      const present = new Set(nums);
      const huecos: any[] = [];
      for (let n = min; n <= max; n++) {
        if (present.has(n)) continue;
        const usadoPor = (byNumber.get(n) ?? []).filter(d => d.tipo !== tipo);
        huecos.push({
          numero: n,
          explicado: usadoPor.length > 0,
          usado_por: usadoPor.map(d => ({
            tipo: d.tipo_label, consecutivo: d.consecutivo, clave: d.clave,
            fecha: d.fecha, total: d.total,
          })),
        });
      }

      return {
        serie, tipo, tipo_label: TIPO_LABEL[tipo] ?? tipo,
        emitidos: list.length, desde: min, hasta: max,
        huecos_total: huecos.length,
        huecos_explicados: huecos.filter(h => h.explicado).length,
        huecos_sin_explicar: huecos.filter(h => !h.explicado).length,
        repetidos,
        huecos,
        documentos: list,
      };
    }).sort((a, b) => a.serie.localeCompare(b.serie) || a.tipo.localeCompare(b.tipo));

    return ok(c, {
      generado: new Date().toISOString(),
      desde: from ?? null, hasta: to ?? null,
      total_documentos: docs.length,
      series,
      // Resumen para leer de un vistazo.
      resumen: {
        huecos_sin_explicar: series.reduce((s, x) => s + x.huecos_sin_explicar, 0),
        repetidos: series.reduce((s, x) => s + x.repetidos.length, 0),
      },
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * Mira en qué número va la serie SIN consumirlo.
 *
 * Es lo contrario de `reserveConsecutivo`: acá no se incrementa nada. Se usa en
 * la prueba en seco, donde reservar un número dejaría un hueco por haber
 * ensayado.
 */
async function peekConsecutivo(
  tenantId: string, tipo: string, floor: number, sucursal: string, terminal: string,
): Promise<string> {
  try {
    const suc = String(sucursal).replace(/\D/g, '').padStart(3, '0').slice(-3);
    const ter = String(terminal).replace(/\D/g, '').padStart(5, '0').slice(-5);
    const { data } = await db.from('fe_consecutivos')
      .select('last_number').eq('tenant_id', tenantId)
      .eq('sucursal', suc).eq('terminal', ter).eq('tipo', tipo).maybeSingle();
    const last = Number((data as any)?.last_number ?? 0);
    return String(Math.max(last + 1, floor, 1)).padStart(10, '0');
  } catch { return String(Math.max(floor, 1)).padStart(10, '0'); }
}

/**
 * Qué le falta al comprobante para poder salir.
 *
 * La prueba tiene que decir QUÉ está mal, no solo que algo lo está: Hacienda
 * responde con códigos que no le sirven a nadie en la caja.
 */
function previewChecks(
  cfg: any, emisor: any, receptor: any, lines: any[], tipoDoc: string,
): string[] {
  const f: string[] = [];
  if (!String(emisor?.identification ?? '').trim()) f.push('Falta la cédula del emisor.');
  if (!String(emisor?.name ?? '').trim()) f.push('Falta el nombre / razón social del emisor.');
  if (!String(emisor?.economic_activity_code ?? '').trim()) f.push('Falta la actividad económica del emisor.');
  if (!String(emisor?.email ?? '').trim()) f.push('Falta el correo del emisor.');
  if (tipoDoc === '01') {
    if (!receptor?.identification) f.push('Factura electrónica sin cédula del cliente.');
    if (!receptor?.email) f.push('El cliente no tiene correo: no se le podrá enviar el comprobante.');
  }
  lines.forEach((l: any, i: number) => {
    const cabys = String(l.cabys_code ?? l.cabys ?? '').replace(/\D/g, '');
    if (!cabys) f.push(`Línea ${i + 1} (${l.name ?? l.detail ?? '—'}): sin código CABYS.`);
    else if (cabys.length !== 13) f.push(`Línea ${i + 1}: CABYS de ${cabys.length} dígitos (deben ser 13).`);
    if (!(Number(l.quantity) > 0)) f.push(`Línea ${i + 1}: cantidad en cero.`);
  });
  if (String(cfg?.environment ?? 'production') === 'sandbox') {
    f.push('Ambiente de PRUEBAS (sandbox): lo que se emita acá no tiene validez fiscal.');
  }
  return f;
}

/**
 * Reserva el SIGUIENTE consecutivo de Hacienda para un tipo de comprobante.
 *
 * Cada tipo lleva su propia numeración (01 factura, 02 ND, 03 NC, 04 tiquete) y
 * tiene que ser consecutiva y sin repetir. La reserva se hace con una función
 * atómica en la base: con un SELECT-y-después-UPDATE, dos cajas facturando en el
 * mismo segundo se llevan el mismo número.
 *
 * Si la migración 83 todavía no corrió, cae a calcularlo desde `invoices` para
 * ese tipo. Ese respaldo NO es seguro entre cajas simultáneas — es solo para que
 * el negocio no se quede sin poder facturar mientras se corre la migración.
 */
export async function reserveConsecutivo(
  tenantId: string, tipo: string, floor: number,
  sucursal: string, terminal: string,
): Promise<string> {
  try {
    const { data, error } = await db.rpc('next_fe_consecutivo', {
      p_tenant: tenantId, p_tipo: tipo, p_floor: floor,
      p_sucursal: sucursal, p_terminal: terminal,
    });
    if (error) throw new Error(error.message);
    const n = Number(Array.isArray(data) ? data[0] : data);
    if (Number.isFinite(n) && n > 0) return String(n).padStart(10, '0');
    throw new Error('respuesta vacía');
  } catch (e: any) {
    console.warn('[fe] next_fe_consecutivo no disponible, usando respaldo:', e?.message);
    const docTypes = tipo === '01' ? ['factura_electronica']
      : tipo === '04' ? ['tiquete_electronico']
      : null;
    let max = 0;
    try {
      if (docTypes) {
        const { data } = await db.from('invoices')
          .select('invoice_number').eq('tenant_id', tenantId)
          .in('document_type', docTypes).not('fe_clave', 'is', null);
        for (const r of (data ?? []) as any[]) {
          const v = parseInt(String(r.invoice_number ?? '').replace(/\D/g, ''), 10);
          if (Number.isFinite(v)) max = Math.max(max, v);
        }
      } else {
        // NC/ND: sin columna propia, se parte del mayor número emitido en general
        // para no repetir ninguno de los que ya salieron con el número heredado.
        const { data } = await db.from('invoices')
          .select('invoice_number').eq('tenant_id', tenantId);
        for (const r of (data ?? []) as any[]) {
          const v = parseInt(String(r.invoice_number ?? '').replace(/\D/g, ''), 10);
          if (Number.isFinite(v)) max = Math.max(max, v);
        }
      }
    } catch { /* se usa el piso */ }
    return String(Math.max(max + 1, floor, 1)).padStart(10, '0');
  }
}

/**
 * Fuerza UN consecutivo concreto (re-emisión desde el panel admin).
 *
 * Existe porque el contador puede quedarse atrás de la realidad de Hacienda: si
 * el negocio emitió antes con otro sistema, o si un envío llegó a Hacienda pero
 * la respuesta se perdió, el sistema cree que el número está libre y Hacienda lo
 * rechaza con «numeration was already used». Ahí no hay nada que calcular: hay
 * que poder decirle «usá el 000260» y seguir.
 *
 * Además de devolver el número, ADELANTA el contador hasta él. Sin eso, la
 * siguiente venta normal volvería a intentar el número quemado y chocaría otra
 * vez. Nunca lo retrocede: bajar el contador sería garantizar el choque.
 */
export async function forceConsecutivo(
  tenantId: string, tipo: string, value: number,
  sucursal: string, terminal: string,
): Promise<string> {
  const n = Math.floor(value);
  try {
    const { data } = await db.from('fe_consecutivos')
      .select('last_number')
      .eq('tenant_id', tenantId).eq('sucursal', sucursal).eq('terminal', terminal).eq('tipo', tipo)
      .maybeSingle();
    const current = Number((data as any)?.last_number ?? 0);
    await db.from('fe_consecutivos').upsert({
      tenant_id: tenantId, sucursal, terminal, tipo,
      last_number: Math.max(current, n), updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,sucursal,terminal,tipo' });
  } catch (e: any) {
    // Si la tabla no existe todavía (migración 83 sin correr), igual se emite con
    // el número pedido: es justo lo que el admin quiso.
    console.warn('[fe] no se pudo adelantar el contador:', e?.message);
  }
  return String(n).padStart(10, '0');
}

/** Consecutivo configurado en Datos de FE ("Próx. …") según el tipo de documento.
 *  Es el SIGUIENTE número a emitir (0 si no está configurado). */
export function configuredNextConsecutivo(cfg: any, docType: string): number {
  // La nota de débito tiene su propio campo; si no se configuró, cae al de NC
  // por compatibilidad con lo que ya estaba guardado.
  const raw = docType === 'factura_electronica' ? cfg?.consecutivo_factura
    : docType === 'tiquete_electronico' ? cfg?.consecutivo_tiquete
    : docType === 'nota_debito' ? (cfg?.consecutivo_nd ?? cfg?.consecutivo_nc)
    : docType === 'nota_credito' ? cfg?.consecutivo_nc
    : null;
  const n = parseInt(String(raw ?? '').replace(/\D/g, ''), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Próximo consecutivo (000001…). Respeta `floor` = consecutivo inicial
 *  configurado en Datos de FE (migración desde otro sistema): el resultado nunca
 *  es menor que ese número. */
export async function nextInvoiceNumber(tenantId: string, offset = 0, floor = 0): Promise<string> {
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
      if (/^\d{1,10}$/.test(s)) maxSeq = Math.max(maxSeq, parseInt(s, 10));
    }
    if (chunk.length < PAGE) break;
  }
  // El próximo número es el mayor entre (máximo existente + 1) y el piso configurado.
  const next = Math.max(maxSeq + 1, floor) + offset;
  return String(next).padStart(6, '0');
}

// POST /emit-direct — crea la factura desde el carrito (con precio e IVA por
// línea editables) y la emite a Hacienda en un solo paso. Para el POS de FE.
// body: { document_type, payment_method, session_id?, notes?, customer?, lines[] }
//   lines[]: { product_id, name, sku?, quantity, unit_price, iva_rate, cabys_code?, unit? }
hacienda.post('/emit-direct', async (c) => {
  const tenantId = c.get('tenantId');
  try {
    const b = await c.req.json().catch(() => ({}));
    const rawLines: any[] = Array.isArray(b.lines) ? b.lines : [];
    if (rawLines.length === 0) return fail(c, 'No hay líneas para facturar', 422);

    /**
     * PRUEBA EN SECO (`preview`).
     *
     * Arma el comprobante exactamente igual que una emisión real —mismos datos
     * del emisor, del cliente, los mismos productos y los mismos cálculos— pero:
     *   · NO crea la factura en la base,
     *   · NO consume un consecutivo (usa uno imaginario),
     *   · NO envía nada a Hacienda ni a Alanube.
     *
     * Sirve para ver qué saldría antes de quemar un consecutivo. Pasa por el
     * MISMO camino de código a propósito: una prueba que corre por otro lado no
     * prueba nada.
     */
    const preview = b.preview === true;
    const FAKE_CONSECUTIVO = '9999999999';

    const cfg = await loadFEConfig(tenantId);
    /**
     * DEMO: comprobantes ficticios, ilimitados.
     *
     * Una demo no tiene cédula, ni certificado, ni empresa en el proveedor —no
     * puede tenerlos—, así que las dos validaciones de abajo la frenaban en el
     * primer clic y el POS electrónico, que es la función que hay que mostrar
     * para vender, no arrancaba nunca. Acá la venta se crea igual y el
     * comprobante se SIMULA (ver `services/feDemo.ts`).
     */
    const demo = await esTenantDemo(tenantId);
    const provider = 'alanube';
    const alanubeCompanyId = (String(cfg.environment ?? 'production') === 'sandbox'
      ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id;
    if (!demo) {
      if (!cfg.enabled) return fail(c, 'La facturación electrónica no está activada', 409);
      if (provider === 'alanube' && !alanubeCompanyId) return fail(c, 'La empresa no está dada de alta en Alanube.', 422);
    }
    const env = cfg.environment === 'sandbox' ? 'sandbox' : 'production'; // default producción
    const defaultCabys = String(cfg.default_cabys ?? '').replace(/\D/g, '') || null;

    // Productos marcados "no enviar a Hacienda" (ver `fueraDelComprobante`).
    const linePids = [...new Set(rawLines.map((l: any) => l.product_id).filter(Boolean))];
    const excludedFe = new Set<string>();
    if (linePids.length > 0) {
      const { data: exProds } = await db.from('products')
        .select('id, exclude_from_fe').in('id', linePids as string[]);
      for (const p of (exProds ?? []) as any[]) if (p.exclude_from_fe) excludedFe.add(p.id);
    }

    /**
     * Neto de la línea, ya con sus descuentos.
     *
     * El POS electrónico manda el `subtotal` que calculó con el descuento de la
     * línea y su parte del descuento general. Se usa tal cual —igual que en el
     * POS normal, donde el comprobante declara el precio efectivo— pero nunca
     * por encima del bruto ni por debajo de cero: un monto fuera de rango no
     * puede terminar en el comprobante. Sin `subtotal`, es cantidad × precio.
     */
    const netoDe = (l: any): number => {
      const bruto = Math.round((Number(l.quantity) || 0) * (Number(l.unit_price) || 0) * 100) / 100;
      const pedido = Number(l.subtotal);
      if (l.subtotal == null || !Number.isFinite(pedido)) return bruto;
      return Math.round(Math.min(bruto, Math.max(0, pedido)) * 100) / 100;
    };

    /* La marca «no enviar a Hacienda» solo saca líneas que no se cobraron: ver
       `services/feExclusion`. */
    const feRawLines = rawLines.filter((l: any) => Number(l.unit_price) > 0
      && !fueraDelComprobante(netoDe(l), !!l.product_id && excludedFe.has(l.product_id)));

    // Normalizar líneas + totales.
    const lines: FELine[] = feRawLines.map((l: any) => {
      const qty = Number(l.quantity) || 0;
      const price = Number(l.unit_price) || 0;
      const sub = netoDe(l);
      return {
        product_name: l.name ?? 'Producto',
        sku: l.sku ?? null,
        quantity: qty,
        unit_price: price,
        subtotal: sub,
        cabys_code: (l.cabys_code ? String(l.cabys_code).replace(/\D/g, '') : '') || defaultCabys,
        iva_rate: Number(l.iva_rate ?? 0),
        unit: l.unit ?? 'Unid',
      };
    }).filter((l: FELine) => l.quantity > 0);
    if (lines.length === 0) return fail(c, 'No hay líneas válidas', 422);

    const sinCabys = lines.filter(l => !l.cabys_code);
    // En una DEMO se rellena en vez de frenar: ver `CABYS_DEMO`.
    if (demo) for (const l of sinCabys) (l as any).cabys_code = CABYS_DEMO;
    if (sinCabys.length > 0) {
      const nombres = [...new Set(sinCabys.map(l => l.product_name))].join(', ');
      if (!demo) return fail(c, `Estos productos no tienen código CABYS: ${nombres}. Asignáselo en el producto.`, 422);
    }

    /**
     * LOS TOTALES DE LA FACTURA SON LOS DE LA VENTA, NO LOS DEL COMPROBANTE.
     *
     * Se calculaban de `lines` —las líneas que van a Hacienda—, así que
     * cualquier línea que el comprobante dejara fuera desaparecía también del
     * total guardado: la venta quedaba registrada por menos de lo que se cobró,
     * y con ella la caja, el cierre y los reportes. Acá se suman las líneas que
     * de verdad se vendieron, las mismas que se guardan en `invoice_items`.
     */
    const vendidas = rawLines.filter((l: any) =>
      Number(l.quantity) > 0 && Number(l.unit_price) >= 0);
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const subtotal = r2(vendidas.reduce((s: number, l: any) => s + netoDe(l), 0));
    // Lo que se rebajó en total (bruto − neto de cada línea vendida).
    const discountTotal = r2(vendidas.reduce(
      (s: number, l: any) => s + ((Number(l.quantity) || 0) * (Number(l.unit_price) || 0) - netoDe(l)), 0));

    // Receptor.
    const receptor = b.customer && (b.customer.identification || b.customer.name)
      ? {
          name: b.customer.name, identification_type: b.customer.identification_type,
          identification: b.customer.identification, email: b.customer.email,
          province_code: b.customer.province_code, canton_code: b.customer.canton_code,
          district_code: b.customer.district_code, address: b.customer.address,
        }
      : null;
    const receptorConCedula = !!(receptor?.identification && receptor?.identification_type);
    /* El tipo pedido, si es uno de los que se sabe emitir. */
    const pedido = TIPOS_COMPROBANTE[String(b.document_type ?? '')]
      ?? TIPOS_COMPROBANTE.tiquete_electronico;
    const tipoDoc = pedido.tipo;
    const docType = Object.keys(TIPOS_COMPROBANTE).find(k => TIPOS_COMPROBANTE[k].tipo === tipoDoc)!;
    /**
     * Quién tiene que estar identificado.
     *
     * La factura (01) y la de compra (08) necesitan al otro con cédula: la 01
     * porque el cliente la usa para su declaración, y la 08 porque el
     * «receptor» es el proveedor al que se le está autofacturando —sin su
     * cédula no hay a quién atribuir la compra—. La exportación (09) admite un
     * receptor del extranjero, que no tiene cédula de acá sino identificación
     * foránea; el tiquete (04) no necesita a nadie.
     */
    if ((tipoDoc === '01' || tipoDoc === '08') && !receptorConCedula) {
      return fail(c, tipoDoc === '08'
        ? 'La factura de compra necesita la cédula del proveedor al que se le autofactura.'
        : 'Para Factura Electrónica el cliente debe tener cédula. Seleccioná un cliente con identificación o emití como tiquete.', 422);
    }
    if (tipoDoc === '09' && !receptorConCedula && !String(b.customer?.foreign_identification ?? '').trim()) {
      return fail(c, 'La factura de exportación necesita identificar al cliente del extranjero: '
        + 'su cédula si la tiene, o su identificación foránea (pasaporte o tax id).', 422);
    }
    const payment: string = ['cash', 'card', 'sinpe', 'credit', 'check', 'transfer', 'third_party', 'digital', 'other'].includes(b.payment_method) ? b.payment_method : 'cash';

    /**
     * LA EXONERACIÓN SALE DE LA BASE, NUNCA DEL CUERPO DEL PEDIDO.
     *
     * Es el único dato de esta ruta que decide cuánto impuesto se cobra, así
     * que no puede venir del navegador: un pedido armado a mano podría
     * exonerarse el IVA de cualquier venta. Se lee del cliente guardado, por su
     * id, y si está incompleta o vencida NO se aplica y se dice por qué —
     * aplicarla a medias sería un impuesto rebajado sin el documento que lo
     * autoriza.
     */
    const { exoneracion, faltantes: exoFaltantes, creditDays } =
      await exoneracionDelCliente(tenantId, b.customer?.id ?? null);
    /* Otros cargos (servicio 10%, timbres) y los medios de pago del cobro. */
    const cargos = cargosDelComprobante(b.other_charges);
    const cargosTotal = cargos.reduce((t, x) => t + x.amount, 0);
    const pagos = mediosDePago(b.payments, payment);

    /**
     * EL IMPUESTO DE LA FACTURA ES EL QUE SE COBRÓ, no el de tarifa plena.
     *
     * Con un cliente exonerado, el comprobante declara menos impuesto; si la
     * factura guardada siguiera con el IVA completo, la venta quedaría
     * registrada por más de lo que el cliente pagó —y con ella la caja, el
     * cierre y los reportes—. Es el mismo error que ya cometimos una vez con la
     * marca «no enviar a Hacienda», en sentido contrario: los totales que se
     * guardan y los que se declaran tienen que salir de la misma cuenta.
     */
    const impuestoDe = (l: any) => aplicarExoneracion(
      netoDe(l), Number(l.iva_rate ?? 0), exoneracion?.porcentaje ?? 0);
    const taxAmount = vendidas.reduce((s: number, l: any) => s + r2(impuestoDe(l).impuesto), 0);
    /* Lo que se dejó de cobrar: va en la factura para que el contador lo vea. */
    const exoneradoTotal = r2(vendidas.reduce(
      (s: number, l: any) => s + impuestoDe(l).impuestoExonerado, 0));
    /* Los otros cargos suman al total: el servicio 10% lo paga el cliente. */
    const total = r2(subtotal + taxAmount + cargosTotal);

    /**
     * MONEDA y columnas de la migración 155, aparte.
     *
     * Si esa migración todavía no corrió, el insert fallaría por una columna
     * que no existe y el negocio no podría facturar. Se intenta con ellas y, si
     * la base se queja de una, se reintenta sin el bloque: se pierde el detalle
     * guardado, no la venta.
     */
    const moneda = String(b.currency ?? 'CRC').trim().toUpperCase() || 'CRC';
    const tipoCambio = Number(b.exchange_rate);
    if (moneda !== 'CRC' && !(Number.isFinite(tipoCambio) && tipoCambio > 0)) {
      return fail(c, `El comprobante va en ${moneda} pero no trae tipo de cambio. `
        + 'Hacienda los pide juntos: sin el tipo de cambio el monto no se puede convertir a colones.', 422);
    }
    const colsOpcionales: Record<string, any> = {
      currency: moneda,
      exchange_rate: moneda !== 'CRC' ? tipoCambio : null,
      ...(exoneradoTotal > 0 ? { exoneration_amount: exoneradoTotal, exoneration_detail: exoneracion } : {}),
      ...(cargosTotal > 0 ? { other_charges: cargos, other_charges_total: cargosTotal } : {}),
    };

    // Crear factura (consecutivo único). El piso = consecutivo inicial configurado
    // en Datos de FE (para continuar la numeración migrada de otro sistema).
    const consecFloor = configuredNextConsecutivo(cfg, docType);
    let inv: any = null, invErr: any = null, finalNumber = await nextInvoiceNumber(tenantId, 0, consecFloor);
    if (preview) {
      // Factura de mentira, solo para armar el documento. Nada se guarda.
      inv = {
        id: null, invoice_number: FAKE_CONSECUTIVO,
        issued_at: b.issued_at ?? new Date(Date.now() - 6 * 3600 * 1000).toISOString().replace('Z', ''),
      };
    }
    for (let attempt = 0; !preview && attempt < 8; attempt++) {
      const res = await db.from('invoices').insert({
        tenant_id: tenantId,
        cash_session_id: b.session_id ?? null,
        invoice_number: finalNumber,
        subtotal, discount_amount: Math.max(0, discountTotal), tax_amount: taxAmount, total,
        payment_method: payment,
        /* Pago dividido: se guardan los pagos para que el cierre reparta por
           método lo que de verdad entró por cada uno. */
        payments: pagos.length > 0 ? pagos : null,
        customer_id: b.customer?.id ?? null,
        customer_name: b.customer?.name ?? null,
        document_type: docType,
        notes: b.notes ?? null,
        ...colsOpcionales,
        // Hora de Costa Rica como "wall clock" (sin zona), igual que el POS, para
        // que la bitácora/FE facturas la muestren en hora CR (no UTC +6h).
        issued_at: b.issued_at ?? new Date(Date.now() - 6 * 3600 * 1000).toISOString().replace('Z', ''),
      }).select().single();
      if (!res.error) { inv = res.data; break; }
      invErr = res.error;
      /* Columna que no existe (migración 155 sin correr): se reintenta sin el
         detalle de exoneración y cargos. La venta vale más que el detalle. */
      if (/exoneration_|other_charges/.test(invErr?.message ?? '')) {
        for (const k of ['exoneration_amount', 'exoneration_detail', 'other_charges', 'other_charges_total']) {
          delete colsOpcionales[k];
        }
        console.warn('[fe-pos] sin migración 155: la factura se guarda sin el detalle de exoneración/cargos');
        continue;
      }
      if (!(String(invErr?.code) === '23505' || /duplicate/i.test(invErr?.message ?? ''))) break;
      finalNumber = await nextInvoiceNumber(tenantId, attempt + 1, consecFloor);
    }
    if (!inv) throw new Error(invErr?.message ?? 'No se pudo crear la factura');

    const itemRowsFe = vendidas
      .map((l: any) => ({
        invoice_id: inv.id, product_id: l.product_id ?? null,
        product_name: l.name ?? 'Producto',   // snapshot: sobrevive si se borra el producto
        quantity: Number(l.quantity),
        unit_price: Number(l.unit_price) || 0,
        discount_percent: Math.min(100, Math.max(0, Number(l.discount_percent) || 0)),
        // Todo lo rebajado de la línea: su descuento y su parte del general.
        discount_amount: Math.round(((Number(l.quantity) || 0) * (Number(l.unit_price) || 0) - netoDe(l)) * 100) / 100,
        subtotal: netoDe(l),
      }));
    let { error: feItemErr } = preview
      ? { error: null } as any
      : await db.from('invoice_items').insert(itemRowsFe);
    if (feItemErr && /product_name/i.test(feItemErr.message)) {
      const stripped = itemRowsFe.map(({ product_name, ...r }: any) => r);
      ({ error: feItemErr } = await db.from('invoice_items').insert(stripped));
    }
    /**
     * Sin líneas guardadas NO se emite.
     *
     * Antes esto era solo una advertencia en el log: el comprobante salía a
     * Hacienda con sus líneas —que se arman del carrito, no de la base— pero en
     * la base quedaba una factura sin detalle. Esa factura no se puede re-emitir
     * («no tiene líneas de detalle»), no se puede reimprimir completa y no hay
     * con qué probar qué se vendió. Es preferible cortar acá, borrar la factura
     * a medias y que el cajero la vuelva a cobrar.
     */
    if (feItemErr) {
      if (inv?.id) {
        await db.from('invoice_items').delete().eq('invoice_id', inv.id);
        await db.from('invoices').delete().eq('id', inv.id).eq('tenant_id', tenantId);
      }
      return fail(c,
        'No se pudieron guardar las líneas de la factura, así que no se emitió nada '
        + `y la factura se deshizo. Volvé a cobrarla.\n\nDetalle: ${feItemErr.message}`, 500);
    }
    if (!preview && itemRowsFe.length === 0) {
      if (inv?.id) await db.from('invoices').delete().eq('id', inv.id).eq('tenant_id', tenantId);
      return fail(c, 'Ninguna línea del carrito tiene cantidad válida: no hay nada que facturar.', 422);
    }

    /**
     * PUNTOS Y SELLOS, también acá.
     *
     * El POS electrónico crea la factura por su cuenta —no pasa por
     * `/invoices`—, que es exactamente por lo que durante un tiempo tampoco
     * descontaba inventario. Un cliente que compra con factura electrónica
     * gana lo mismo que uno que compra con tiquete: si no, el programa
     * depende de con qué comprobante se cobró, que al cliente no le importa.
     *
     * La venta suma UNA sola vez aunque pase por los dos caminos: lo garantiza
     * el índice único sobre (tarjeta, factura).
     */
    let puntosGanados: { sumado: number; saldo: number } | null = null;
    if (!preview && inv?.id) {
      puntosGanados = await acumularPorVenta(tenantId, {
        id: inv.id, total, customer_id: b.customer?.id ?? null,
      });
    }

    /**
     * INVENTARIO. El POS electrónico vendía SIN TOCARLO.
     *
     * Esta ruta crea la factura por su cuenta —no pasa por `/invoices`—, y el
     * descuento de existencias vivía allá adentro. Resultado: un negocio que
     * facturaba electrónicamente veía su inventario intacto después de vender
     * todo el día, y el conteo del mes no cuadraba con nada.
     *
     * Se usa el mismo servicio que la caja normal, así que respeta lo mismo:
     * recetas (bajan los ingredientes), kits (bajan los componentes), productos
     * de stock infinito (no bajan) y los productos sueltos del carrito, que no
     * están en el catálogo y no tienen nada que descontar.
     *
     * Un fallo acá no tumba la venta: el comprobante ya existe y el cliente ya
     * pagó. Queda en el registro del servidor.
     */
    if (!preview && inv?.id) {
      try {
        const paraStock = itemRowsFe
          .filter((r: any) => r.product_id)
          .map((r: any) => ({ product_id: r.product_id, quantity: Number(r.quantity) }));
        if (paraStock.length) {
          const { costByProduct } = await descontarVenta(tenantId, inv.id, paraStock);
          // El costo de la venta se congela acá mismo: recalcularlo después con
          // el costo de hoy convierte el histórico de ganancias en ficción.
          try { await snapshotItemCosts(tenantId, inv.id, paraStock as any[], costByProduct); }
          catch (e: any) { console.warn('[fe-pos] no se pudo congelar el costo:', e?.message); }
        }
      } catch (e: any) { console.warn('[fe-pos] no se pudo descontar el inventario:', e?.message); }
    }

    // Emitir a Hacienda.
    const emisor = {
      identification_type: cfg.emisor_identification_type ?? '02', identification: cfg.emisor_identification ?? '',
      name: cfg.emisor_name ?? '', commercial_name: cfg.emisor_commercial_name ?? '',
      province_code: cfg.emisor_province_code ?? '', canton_code: cfg.emisor_canton_code ?? '',
      district_code: cfg.emisor_district_code ?? '', address: cfg.emisor_address ?? '',
      phone: cfg.emisor_phone ?? '', email: cfg.emisor_email ?? '',
      economic_activity_code: cfg.economic_activity_code ?? '',
      proveedor_sistemas: (await globalProveedorSistemas()) || cfg.proveedor_sistemas || '',
    };
    const invForDoc = {
      invoice_number: inv.invoice_number, issued_at: inv.issued_at,
      payment_method: payment, document_type: docType, total,
      /* Lo nuevo del comprobante: pago dividido, moneda, plazo real del
         cliente, condición de venta y otros cargos. */
      payments: pagos.length > 0 ? pagos : null,
      currency: moneda,
      exchange_rate: moneda !== 'CRC' ? tipoCambio : null,
      credit_days: creditDays,
      sale_condition: String(b.sale_condition ?? '').trim() || null,
      other_charges: cargos,
      notes: b.notes ?? null,
    };

    // ── Proveedor ALANUBE ─────────────────────────────────────────────────────
    if (provider === 'alanube') {
      const kind = pedido.kind;
      // El consecutivo se resuelve ANTES de armar el documento porque también lo
      // necesita la clave del comprobante simulado de la demo.
      const consecReservado = preview ? FAKE_CONSECUTIVO : await reserveConsecutivo(
        tenantId, tipoDoc, consecFloor, String(cfg.sucursal ?? '1'), terminalOf(c, cfg));
      /* El receptor va con SU exoneración: vale para todas sus líneas gravadas. */
      const receptorDoc = receptor
        ? {
            ...receptor,
            exoneracion,
            foreign_identification: b.customer?.foreign_identification ?? null,
          }
        : null;
      const savedExo = Number(cfg.alanube_exemption_shape ?? 0) || 0;
      const armar = (exoIdx: number) => buildAlanubeDocument(emisor, invForDoc as any, lines, receptorDoc as any, {
        tipoDoc,
        exemptionShape: exoIdx,
        headquarters: cfg.sucursal, terminal: terminalOf(c, cfg),
        // En la prueba se usa un consecutivo imaginario: reservar uno de verdad
        // lo quemaría y dejaría un hueco en la numeración por haber ensayado.
        numberOfDocument: consecReservado,
        // Empresa emisora del tenant (si no, Alanube usa la 'main' de la cuenta).
        senderId: (String(cfg.environment ?? 'production') === 'sandbox'
          ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id,
      });
      let doc = armar(savedExo);

      if (preview) {
        return ok(c, {
          ok: true, preview: true, provider: 'alanube', tipo: tipoDoc,
          document_type: docType,
          consecutivo_imaginario: `${String(cfg.sucursal ?? '1').padStart(3, '0')}`
            + `${terminalOf(c, cfg).padStart(5, '0')}${tipoDoc}${FAKE_CONSECUTIVO}`,
          proximo_consecutivo_real: await peekConsecutivo(
            tenantId, tipoDoc, consecFloor, String(cfg.sucursal ?? '1'), terminalOf(c, cfg)),
          ambiente: env,
          totales: { subtotal, iva: taxAmount, total },
          lineas: lines.length,
          faltantes: [
          ...previewChecks(cfg, emisor, receptor, lines, tipoDoc),
          /* La exoneración a medias NO se aplica, y quien factura tiene que
             saberlo ANTES de cobrar: si no, ve el IVA completo sin explicación
             y el cliente exonerado reclama con razón. */
          ...exoFaltantes.map(x => `Exoneración del cliente: ${x} Se emitirá con el IVA completo.`),
        ],
        exoneracion: exoneracion
          ? { porcentaje: exoneracion.porcentaje, impuesto_exonerado: exoneradoTotal }
          : null,
          documento: doc,
        });
      }

      /**
       * Demo: se marca como emitido y aceptado SIN tocar Hacienda.
       *
       * No se guarda XML ni se le manda correo a nadie: no existe comprobante
       * que mandar, y mandarle a un cliente de mentira un documento que parece
       * fiscal sería lo peor que podríamos hacer en una demostración.
       */
      if (demo) {
        const { clave, consecutivo } = await marcarComprobanteDemo(tenantId, inv.id, {
          tipoDoc, consecutivo: consecReservado,
          cedula: cfg.emisor_identification, sucursal: cfg.sucursal, terminal: terminalOf(c, cfg),
          documento: doc,
        });
        return ok(c, {
          ok: true, demo: true, provider: 'demo', invoice_id: inv.id,
          invoice_number: inv.invoice_number, clave, consecutivo, tipo: tipoDoc,
          aviso: 'Comprobante de demostración: no se envió a Hacienda',
          ...(puntosGanados ? { puntos: puntosGanados } : {}),
        });
      }

      try {
        /**
         * EMISIÓN, reintentando la forma del bloque de exoneración.
         *
         * El nombre camelCase de ese bloque en Alanube no está publicado (ver
         * `EXEMPTION_SHAPES`). Un 400 de validación significa que el documento
         * NO se creó, así que se puede volver a intentar con otra forma sin
         * duplicar nada ni quemar numeración —el consecutivo ya está reservado
         * y es el mismo en todos los intentos—.
         *
         * Sin exoneración no hay reintento: el documento sale igual que siempre.
         */
        const formas = exoneracion
          ? [savedExo, ...EXEMPTION_SHAPES.map((_, i) => i).filter(i => i !== savedExo)]
          : [savedExo];
        let resp: any = null, ultimo: any = null;
        for (let i = 0; i < formas.length; i++) {
          doc = armar(formas[i]);
          try {
            resp = await alanube.forTenant(cfg).emitDocument(kind, doc, feCompanyId(cfg), { asCompany: cfg.alanube_company_type === 'associated' });
            if (formas[i] !== savedExo) {
              /* Se recuerda la que funcionó, para que la próxima salga de una. */
              await db.from('settings').update({
                config: { ...cfg, alanube_exemption_shape: formas[i] },
                updated_at: new Date().toISOString(),
              }).eq('tenant_id', tenantId).eq('type', 'electronic-invoice').then(() => {}, () => {});
            }
            ultimo = null;
            break;
          } catch (e: any) {
            ultimo = e;
            const msg = e instanceof AlanubeError ? e.message : (e?.message ?? '');
            if (exoneracion && isExemptionShapeError(msg) && i + 1 < formas.length) continue;
            break;
          }
        }
        if (ultimo) throw ultimo;
        const docObj = resp?.ticket ?? resp?.invoice ?? resp?.document ?? resp?.data ?? resp;
        const docId = docObj?.id ?? deepFind(resp, /(^id$|_id$|documentId$)/i, 10) ?? null;
        const clave = docObj?.key ?? docObj?.clave ?? deepFind(resp, /(clave|^key$)/i, 40) ?? null;
        const alanubeStatus = docObj?.status ?? null;
        await db.from('invoices').update({
          fe_clave: clave ?? docId, fe_consecutivo: docId, fe_status: 'sent', fe_situacion: '1', fe_environment: env, fe_error: null,
          fe_request: doc, fe_response: resp,
          updated_at: new Date().toISOString(),
        }).eq('id', inv.id).eq('tenant_id', tenantId);
        // Consecutivo REAL de Hacienda (20 díg) embebido en la clave (pos 22-41).
        const claveDig = String(clave ?? '').replace(/\D/g, '');
        const consecutivo = claveDig.length === 50 ? claveDig.slice(21, 41) : null;
        // El XML firmado se guarda ya, con plazo corto: el cajero espera esto.
        await guardarXmlDelComprobante(tenantId, inv.id, { plazoMs: 3_500 });
        // Y el correo al cliente sale AL EMITIR, igual que en el POS normal (si
        // el XML todavía no está, lo toma el envío al aceptarse).
        void autoSendComprobanteToCustomer(tenantId, inv.id, { soloConXml: true }).catch(() => {});
        return ok(c, { ok: true, provider: 'alanube', invoice_id: inv.id, invoice_number: inv.invoice_number, clave, consecutivo, alanube_doc_id: docId, alanube_status: alanubeStatus, tipo: tipoDoc, ...(puntosGanados ? { puntos: puntosGanados } : {}) });
      } catch (emitErr: any) {
        const msg = emitErr instanceof AlanubeError ? friendlyAlanubeError(emitErr.message) : (emitErr?.message ?? 'Error emitiendo con Alanube');
        await db.from('invoices').update({ fe_status: 'error', fe_error: msg }).eq('id', inv.id).eq('tenant_id', tenantId);
        return fail(c, msg, 422);
      }
    }

  } catch (err: any) {
    return fail(c, friendlyFEError(err.message), 500);
  }
});

// Alias legado.
hacienda.post('/cancel', (c: any) => c.json({ data: null, error: 'Usá /credit-note' }, 400));

export default hacienda;
