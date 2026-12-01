import { db } from '../db/client.js';

/**
 * QUÉ HAY CARGADO EN ESTE MÓDULO, DE ESTE NEGOCIO.
 *
 * La guía de cada pantalla explica cómo se usa. Lo que no puede explicar es el
 * caso de quien está mirando: a alguien que entra a Inventario con el catálogo
 * vacío, «tocá el producto y poné el CAByS» no le dice nada, porque no hay
 * producto que tocar. Y en una demo es peor: el que la abre no sabe si la
 * pantalla está vacía porque el sistema no hace nada o porque todavía no se
 * cargó nada.
 *
 * Así que el asistente suma dos o tres hechos de la base —cuántos productos,
 * cuántas ventas, qué falta— y, con eso, qué conviene probar primero. Son
 * números reales: es lo único que convierte una guía en una respuesta.
 *
 * Reglas:
 *  · Solo `count`, nunca filas. Esto se pide al abrir un panel de ayuda y no
 *    puede costar más que la pantalla que explica.
 *  · Cada consulta va protegida. Un módulo cuya tabla no existe en este
 *    despliegue devuelve menos hechos, no un panel roto: la guía vale igual
 *    sin los números.
 */
export interface EstadoModulo {
  /** Dos o tres hechos del negocio, una línea cada uno. */
  estado: string[];
  /** Qué conviene probar primero, según lo que de verdad hay. */
  probar: string[];
}

const cant = (n: unknown) => Number(n ?? 0).toLocaleString('es-CR');

/** Cuántas filas, o null si la tabla no existe o la consulta falla. */
async function contar(
  tabla: string, tenantId: string, afinar?: (q: any) => any,
): Promise<number | null> {
  try {
    let q: any = db.from(tabla).select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId);
    if (afinar) q = afinar(q);
    const { count, error } = await q;
    return error ? null : Number(count ?? 0);
  } catch { return null; }
}

/** El primer día del mes en curso, en hora de Costa Rica. */
function desdeEsteMes(): string {
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Costa_Rica' });
  return `${hoy.slice(0, 7)}-01T00:00:00`;
}

type Revisor = (tenantId: string) => Promise<EstadoModulo>;

const REVISORES: Record<string, Revisor> = {
  pos: async (t) => {
    const [ventas, vendibles, caja] = await Promise.all([
      contar('invoices', t, (q: any) => q.neq('status', 'cancelled').gte('issued_at', desdeEsteMes())),
      contar('products', t, (q: any) => q.is('deleted_at', null).gt('unit_price', 0)),
      contar('cash_sessions', t, (q: any) => q.eq('status', 'open')),
    ]);
    const estado: string[] = [];
    if (ventas != null) estado.push(`${cant(ventas)} venta(s) registradas este mes.`);
    if (vendibles != null) estado.push(`${cant(vendibles)} producto(s) con precio, listos para cobrar.`);
    if (caja != null) estado.push(caja > 0 ? 'Hay una caja abierta ahora mismo.' : 'No hay ninguna caja abierta.');
    const probar: string[] = [];
    if (caja === 0) probar.push('Abrí la caja con el fondo que tengas; sin caja abierta no se puede cobrar.');
    if (vendibles === 0) probar.push('Cargá un producto con precio en Inventario: sin precio no se puede vender.');
    else probar.push('Tocá un producto, poné cantidad y cobrá con F12. Mirá cómo sale el tiquete.');
    return { estado, probar };
  },

  inventory: async (t) => {
    const [total, sinCabys, sinPrecio] = await Promise.all([
      contar('products', t, (q: any) => q.is('deleted_at', null)),
      contar('products', t, (q: any) => q.is('deleted_at', null).or('cabys_code.is.null,cabys_code.eq.')),
      contar('products', t, (q: any) => q.is('deleted_at', null).lte('unit_price', 0)),
    ]);
    const estado: string[] = [];
    if (total != null) estado.push(`${cant(total)} producto(s) en el catálogo.`);
    if (sinCabys) estado.push(`${cant(sinCabys)} sin código CAByS: esos no se pueden facturar electrónicamente.`);
    if (sinPrecio) estado.push(`${cant(sinPrecio)} en ₡0: no se pueden vender hasta ponerles precio.`);
    const probar = total === 0
      ? ['Creá un producto con nombre, precio y existencia. Con uno alcanza para probar el POS.']
      : ['Abrí un producto y mirá el buscador de CAByS: escribí el nombre y te propone el código con su IVA.'];
    return { estado, probar };
  },

  customers: async (t) => {
    const [total, credito] = await Promise.all([
      contar('customers', t, (q: any) => q.eq('is_active', true)),
      contar('customers', t, (q: any) => q.eq('credit_enabled', true)),
    ]);
    const estado: string[] = [];
    if (total != null) estado.push(`${cant(total)} cliente(s) activos.`);
    if (credito) estado.push(`${cant(credito)} con crédito habilitado.`);
    return {
      estado,
      probar: total === 0
        ? ['Creá un cliente con cédula: es lo que hace falta para emitirle una factura electrónica.']
        : ['Elegí un cliente en el POS y cobrale: fijate que el comprobante sale con su cédula y su correo.'],
    };
  },

  electronic_invoice: async (t) => {
    const [aceptadas, rechazadas, pendientes] = await Promise.all([
      contar('invoices', t, (q: any) => q.eq('fe_status', 'accepted')),
      contar('invoices', t, (q: any) => q.in('fe_status', ['rejected', 'error'])),
      contar('invoices', t, (q: any) => q.in('fe_status', ['sent', 'pending'])),
    ]);
    const estado: string[] = [];
    if (aceptadas != null) estado.push(`${cant(aceptadas)} comprobante(s) aceptados por Hacienda.`);
    if (rechazadas) estado.push(`${cant(rechazadas)} rechazados o con error: se ven en FE → Facturas, con el motivo.`);
    if (pendientes) estado.push(`${cant(pendientes)} esperando respuesta.`);
    return {
      estado,
      probar: ['Cobrá una venta como Factura Electrónica con un cliente con cédula, y seguila en FE → Facturas hasta que diga ACEPTADA.'],
    };
  },

  accounts_receivable: async (t) => {
    const abiertas = await contar('accounts_receivable', t);
    return {
      estado: abiertas != null ? [`${cant(abiertas)} cuenta(s) por cobrar registradas.`] : [],
      probar: abiertas === 0
        ? ['Cobrá una venta con el medio «Crédito» y un cliente seleccionado: la cuenta por cobrar se crea sola.']
        : ['Abrí una cuenta y aboná una parte: fijate que el saldo baja y queda el recibo del abono.'],
    };
  },

  /* Los que siguen van con el conteo nomás: alcanza para saber si la pantalla
     está vacía porque falta cargar o porque el módulo no se ha usado. */
  expenses: async (t) => {
    const n = await contar('expenses', t, (q: any) => q.gte('created_at', desdeEsteMes()));
    return {
      estado: n != null ? [`${cant(n)} gasto(s) registrados este mes.`] : [],
      probar: ['Registrá un gasto con su categoría y mirá cómo entra en el reporte de ganancias.'],
    };
  },
  purchases: async (t) => {
    const n = await contar('purchases', t);
    return {
      estado: n != null ? [`${cant(n)} compra(s) a proveedores.`] : [],
      probar: ['Armá una compra y recibila: fijate que la existencia de los productos sube sola.'],
    };
  },
  promotions: async (t) => {
    const n = await contar('promotions', t);
    return {
      estado: n != null ? [`${cant(n)} promoción(es) creadas.`] : [],
      probar: ['Creá un 2×1 sobre un producto y agregalo dos veces en el POS: el descuento se aplica solo.'],
    };
  },
  proformas: async (t) => {
    const n = await contar('proformas', t);
    return {
      estado: n != null ? [`${cant(n)} proforma(s) guardadas.`] : [],
      probar: ['Armá una cotización, guardala, y después pasala a venta: va con su cliente y sus descuentos.'],
    };
  },
  recipes: async (t) => {
    const n = await contar('recipes', t);
    return {
      estado: n != null ? [`${cant(n)} receta(s) cargadas.`] : [],
      probar: ['Abrí una receta y mirá el costo del plato: sale de los ingredientes y su precio de compra.'],
    };
  },
  reservations: async (t) => {
    const n = await contar('reservations', t);
    return {
      estado: n != null ? [`${cant(n)} apartado(s) registrados.`] : [],
      probar: ['Separá mercadería con un abono: el saldo queda pendiente y el abono entra al arqueo del turno.'],
    };
  },
  warranties: async (t) => {
    const n = await contar('warranties', t);
    return {
      estado: n != null ? [`${cant(n)} garantía(s) registradas.`] : [],
      probar: ['Registrá una garantía sobre una venta y mirá cómo queda la fecha de vencimiento.'],
    };
  },
  hr: async (t) => {
    const n = await contar('employees', t);
    return {
      estado: n != null ? [`${cant(n)} empleado(s) en planilla.`] : [],
      probar: ['Abrí un empleado y mirá el desglose de la planilla: CCSS, renta y deducciones.'],
    };
  },
  reports: async (t) => {
    const ventas = await contar('invoices', t, (q: any) =>
      q.neq('status', 'cancelled').gte('issued_at', desdeEsteMes()));
    return {
      estado: ventas != null ? [`${cant(ventas)} venta(s) este mes con qué armar los reportes.`] : [],
      probar: ventas === 0
        ? ['Cobrá un par de ventas en el POS y volvé: los reportes se arman de las ventas.']
        : ['Mirá Reportes → Ganancias: compara lo vendido contra el costo y los gastos del período.'],
    };
  },
};

export async function estadoDelModulo(tenantId: string, modulo: string): Promise<EstadoModulo> {
  const revisor = REVISORES[modulo];
  if (!revisor) return { estado: [], probar: [] };
  try { return await revisor(tenantId); }
  catch { return { estado: [], probar: [] }; }
}

/** Los módulos que saben decir su estado. Sirve para no pedirlo en vano. */
export const MODULOS_CON_ESTADO = Object.keys(REVISORES);
