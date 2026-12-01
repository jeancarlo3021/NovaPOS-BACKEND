/**
 * LO QUE ENTRA AL COMPROBANTE DESDE AFUERA, revisado.
 *
 * El POS manda las líneas, el cliente, los pagos y los cargos. Casi todo eso
 * es lo que el cajero vio en pantalla y se puede usar tal cual. Dos cosas no:
 *
 *  · **La exoneración**, que decide cuánto impuesto se cobra. Si viniera en el
 *    cuerpo del pedido, un pedido armado a mano podría exonerarle el IVA a
 *    cualquier venta. Se lee de la base, por el id del cliente.
 *  · **Los montos de los cargos y los pagos**, que suman al total del
 *    comprobante: un número en texto, negativo o infinito no puede terminar en
 *    un documento fiscal.
 *
 * Vive aparte de la ruta porque se prueba: estas reglas son la frontera entre
 * lo que alguien puede pedir y lo que el negocio declara, y una frontera sin
 * pruebas es una frontera de palabra.
 */
import { db } from '../db/client.js';
import { revisarExoneracion, type ExoneracionAplicable } from './feExoneracion.js';

/** Columnas de exoneración del cliente (migración 155). */
const COLS_EXO = 'exoneration_type, exoneration_number, exoneration_institution, '
  + 'exoneration_institution_other, exoneration_date, exoneration_percent, '
  + 'exoneration_article, exoneration_expires_on, credit_days';

export interface ExoneracionDelCliente {
  exoneracion: ExoneracionAplicable | null;
  /** Qué le falta para poder aplicarse. Vacío si no es exonerado o si está lista. */
  faltantes: string[];
  /** Días de plazo de sus ventas a crédito, si los tiene configurados. */
  creditDays: number | null;
}

/**
 * La exoneración del cliente, leída de la base.
 *
 * Sin `customerId` no hay exoneración: una venta de contado al público no la
 * tiene, y es el caso de la enorme mayoría de los tiquetes.
 *
 * Si la migración 155 todavía no corrió, se sigue sin exoneración en vez de
 * fallar: un negocio no puede quedarse sin poder facturar porque le falte una
 * columna para una función que no está usando.
 */
export async function exoneracionDelCliente(
  tenantId: string, customerId: string | null,
): Promise<ExoneracionDelCliente> {
  const vacio: ExoneracionDelCliente = { exoneracion: null, faltantes: [], creditDays: null };
  if (!customerId) return vacio;
  try {
    const { data, error } = await db.from('customers')
      .select(COLS_EXO).eq('id', customerId).eq('tenant_id', tenantId).maybeSingle();
    if (error) {
      if (/exoneration|credit_days/.test(error.message ?? '')) return vacio;   // sin migración 155
      throw new Error(error.message);
    }
    const r = (data ?? {}) as any;
    const { aplica, faltantes } = revisarExoneracion({
      tipo: r.exoneration_type, numero: r.exoneration_number,
      institucion: r.exoneration_institution,
      institucion_otros: r.exoneration_institution_other,
      fecha: r.exoneration_date, porcentaje: r.exoneration_percent,
      articulo: r.exoneration_article, vence: r.exoneration_expires_on,
    });
    const dias = Number(r.credit_days);
    return {
      exoneracion: aplica, faltantes,
      creditDays: Number.isFinite(dias) && dias > 0 ? Math.round(dias) : null,
    };
  } catch (e: any) {
    /* Un fallo leyendo esto no puede tumbar la venta: se emite sin exoneración
       y queda dicho en el registro del servidor. */
    console.warn('[fe] no se pudo leer la exoneración del cliente:', e?.message);
    return vacio;
  }
}

/** Un cargo del comprobante, ya con su monto revisado. */
export interface CargoRevisado {
  type: string;
  detail: string;
  amount: number;
  percent: number | null;
  third_party_id: string | null;
  third_party_name: string | null;
}

/**
 * TIPOS DE OTROS CARGOS (catálogo de Hacienda).
 *
 * El 05 —el impuesto de servicio del 10%— es el de todos los días en Costa
 * Rica: el restaurante lo cobra y no es una venta suya.
 */
export const TIPOS_OTROS_CARGOS: Array<{ code: string; label: string }> = [
  { code: '05', label: 'Impuesto de servicio 10%' },
  { code: '04', label: 'Costo de transporte' },
  { code: '02', label: 'Timbre de la Cruz Roja' },
  { code: '03', label: 'Timbre del Benemérito Cuerpo de Bomberos' },
  { code: '06', label: 'Timbre de colegios profesionales' },
  { code: '01', label: 'Contribución parafiscal' },
  { code: '99', label: 'Otros cargos' },
];
const CODIGOS_CARGO = new Set(TIPOS_OTROS_CARGOS.map(t => t.code));

const monto = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 1e5) / 1e5;
};

/**
 * Los otros cargos del comprobante, revisados.
 *
 * Se descarta lo que no suma plata y lo que no tiene un tipo del catálogo: un
 * código inventado lo rechaza Hacienda DESPUÉS de emitir, y ahí la factura ya
 * salió mal. Hasta cuatro: es lo que admite el comprobante.
 */
export function cargosDelComprobante(entrada: unknown): CargoRevisado[] {
  if (!Array.isArray(entrada)) return [];
  return entrada
    .map((x: any) => {
      const code = String(x?.type ?? '05');
      return {
        type: CODIGOS_CARGO.has(code) ? code : '99',
        detail: String(x?.detail ?? '').trim().slice(0, 160)
          || (TIPOS_OTROS_CARGOS.find(t => t.code === code)?.label ?? 'Otros cargos'),
        amount: monto(x?.amount),
        percent: Number.isFinite(Number(x?.percent)) && Number(x?.percent) > 0
          ? Math.round(Number(x.percent) * 100) / 100 : null,
        third_party_id: String(x?.third_party_id ?? '').replace(/\D/g, '') || null,
        third_party_name: String(x?.third_party_name ?? '').trim().slice(0, 100) || null,
      };
    })
    .filter(x => x.amount > 0)
    .slice(0, 4);
}

/** Un pago del cobro, ya revisado. */
export interface PagoRevisado { method: string; amount: number }

const MEDIOS_VALIDOS = new Set([
  'cash', 'card', 'sinpe', 'credit', 'check', 'transfer', 'third_party', 'digital', 'other',
]);

/**
 * Los medios de pago del cobro.
 *
 * Hacienda admite hasta CUATRO en un comprobante. Un cobro mitad efectivo y
 * mitad tarjeta se declaraba entero por el primero, que dice que entró a la
 * caja plata que entró por la tarjeta.
 *
 * Con un solo pago se devuelve vacío A PROPÓSITO: el comprobante ya sabe
 * declarar un medio único desde `payment_method`, y mandar un arreglo de uno
 * cambiaría la forma de todas las facturas de todos los días para no arreglar
 * nada.
 */
export function mediosDePago(entrada: unknown, fallback: string): PagoRevisado[] {
  if (!Array.isArray(entrada)) return [];
  const limpios = entrada
    .map((p: any) => ({
      method: MEDIOS_VALIDOS.has(String(p?.method)) ? String(p.method) : fallback,
      amount: monto(p?.amount),
    }))
    .filter(p => p.amount > 0)
    .slice(0, 4);
  /* Un solo medio no es un pago dividido. */
  return new Set(limpios.map(p => p.method)).size > 1 ? limpios : [];
}
