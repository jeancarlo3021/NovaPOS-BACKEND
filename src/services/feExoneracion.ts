/**
 * EXONERACIÓN DEL IVA, según Hacienda (FE v4.4).
 *
 * Hay clientes que por ley no pagan IVA, o pagan una parte: una institución
 * pública, una empresa de zona franca, un diplomático, un proyecto con
 * exención del Ministerio de Hacienda. No es un descuento —el precio no baja—:
 * lo que baja es el IMPUESTO, y el comprobante tiene que decir con qué
 * documento se autorizó, quién lo emitió y cuándo, porque ese documento es lo
 * que respalda ante Tributación que el impuesto no se cobró.
 *
 * Hasta ahora el sistema no tenía NADA de esto. A un cliente exonerado había
 * que cobrarle el IVA completo (y el cliente lo reclama, con razón) o ponerle
 * el producto en tarifa 0, que declara una venta EXENTA —otra cosa— y deja la
 * exoneración sin respaldo en el comprobante.
 *
 * ── Las dos cifras que se llaman «monto» ──────────────────────────────────
 *
 * Es la trampa de este nodo, y confundirlas descuadra el resumen:
 *
 *  · `Exoneracion/MontoExoneracion` (en la línea) es el **IMPUESTO** que se
 *    dejó de cobrar: base × tarifa × porcentaje.
 *  · `TotalExonerado` (en el resumen) es la **VENTA** exonerada: la parte de
 *    la base que quedó sin impuesto, base × porcentaje.
 *
 * Con una exoneración PARCIAL la línea se parte en dos: la porción exonerada
 * va al balde de exonerado y la otra al de gravado, y el impuesto se calcula
 * solo sobre la segunda. Así `impuesto = base × (1 − p) × tarifa` cuadra con
 * `gravado + exonerado = base`, que es lo que Hacienda valida.
 */

/** Lo que el cliente trae autorizado. Es lo que se guarda en `customers`. */
export interface ExoneracionCliente {
  /** Tipo de documento de exoneración (catálogo de Hacienda). */
  tipo?: string | null;
  /** Número del documento autorizado. */
  numero?: string | null;
  /** Institución que lo emitió (código del catálogo). */
  institucion?: string | null;
  /** Nombre de la institución cuando el código es «99 Otros». */
  institucion_otros?: string | null;
  /** Fecha de emisión del documento (ISO `YYYY-MM-DD`). */
  fecha?: string | null;
  /** Porcentaje exonerado (1–100). */
  porcentaje?: number | null;
  /** Artículo y/o inciso de la ley, cuando aplica. */
  articulo?: string | null;
  /** Hasta cuándo vale. No es de Hacienda: es para no usar una vencida. */
  vence?: string | null;
}

/**
 * TIPOS DE DOCUMENTO DE EXONERACIÓN (Hacienda v4.4).
 *
 * El `01` es el habitual: la autorización de compra que emite Hacienda. El `99`
 * obliga a escribir el tipo a mano, así que se deja al final.
 */
export const TIPOS_EXONERACION: Array<{ code: string; label: string }> = [
  { code: '01', label: 'Compras autorizadas por la DGT' },
  { code: '02', label: 'Ventas exentas a diplomáticos' },
  { code: '03', label: 'Autorizado por Ley especial' },
  { code: '04', label: 'Exenciones Dirección General de Hacienda' },
  { code: '05', label: 'Transitorio V' },
  { code: '06', label: 'Transitorio IX' },
  { code: '07', label: 'Transitorio XVII' },
  { code: '08', label: 'Zona Franca' },
  { code: '09', label: 'Servicios turísticos inscritos ante el ICT' },
  { code: '10', label: 'Órdenes especiales de exención' },
  { code: '11', label: 'Exenciones a instituciones públicas' },
  { code: '99', label: 'Otros' },
];

/** INSTITUCIONES que emiten la exoneración (catálogo v4.4). */
export const INSTITUCIONES_EXONERACION: Array<{ code: string; label: string }> = [
  { code: '01', label: 'Ministerio de Hacienda' },
  { code: '02', label: 'Ministerio de Relaciones Exteriores y Culto' },
  { code: '03', label: 'Ministerio de Agricultura y Ganadería' },
  { code: '04', label: 'Ministerio de Economía, Industria y Comercio' },
  { code: '05', label: 'Instituto Costarricense de Turismo' },
  { code: '06', label: 'Promotora de Comercio Exterior (PROCOMER)' },
  { code: '99', label: 'Otros' },
];

export const etiquetaTipoExoneracion = (code?: string | null) =>
  TIPOS_EXONERACION.find(t => t.code === String(code ?? ''))?.label ?? String(code ?? '');
export const etiquetaInstitucion = (code?: string | null) =>
  INSTITUCIONES_EXONERACION.find(t => t.code === String(code ?? ''))?.label ?? String(code ?? '');

/** Exoneración ya validada y lista para el comprobante. */
export interface ExoneracionAplicable {
  tipo: string;
  numero: string;
  institucion: string;
  institucion_otros: string | null;
  fecha: string;
  porcentaje: number;
  articulo: string | null;
}

const pct = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
};

/** La fecha, en `YYYY-MM-DD`, o null si no se entiende. */
function soloFecha(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/**
 * ¿Esta exoneración se puede usar HOY, y por qué no?
 *
 * Devuelve la exoneración lista, o la lista de lo que falta. Los dos juntos:
 * una exoneración incompleta no se aplica a medias —sería un comprobante con
 * un impuesto rebajado y sin el respaldo que lo justifica—, y quien factura
 * tiene derecho a saber qué dato le falta al cliente en vez de ver que el IVA
 * salió completo sin explicación.
 *
 * `hoy` entra por parámetro porque esto se prueba: una función que lee el reloj
 * por su cuenta no se puede probar con una exoneración que vence mañana.
 */
export function revisarExoneracion(
  ex: ExoneracionCliente | null | undefined,
  hoy: string = new Date().toISOString().slice(0, 10),
): { aplica: ExoneracionAplicable | null; faltantes: string[] } {
  const faltantes: string[] = [];
  if (!ex) return { aplica: null, faltantes };

  const tipo = String(ex.tipo ?? '').trim();
  const numero = String(ex.numero ?? '').trim();
  const institucion = String(ex.institucion ?? '').trim();
  const fecha = soloFecha(ex.fecha);
  const porcentaje = pct(ex.porcentaje);

  /* Sin NINGÚN dato no hay exoneración y no hay nada que reclamar: el cliente
     simplemente no es exonerado. Solo se avisa si empezó a llenarse. */
  const algo = tipo || numero || institucion || fecha || porcentaje > 0;
  if (!algo) return { aplica: null, faltantes };

  if (!tipo) faltantes.push('Falta el tipo de documento de exoneración.');
  if (!numero) faltantes.push('Falta el número del documento de exoneración.');
  if (!institucion) faltantes.push('Falta la institución que emitió la exoneración.');
  if (!fecha) faltantes.push('Falta la fecha de emisión de la exoneración.');
  if (!(porcentaje > 0)) faltantes.push('El porcentaje de exoneración está en cero.');
  /* «99 Otros» no dice nada por sí solo: Hacienda pide el nombre escrito. */
  if (institucion === '99' && !String(ex.institucion_otros ?? '').trim()) {
    faltantes.push('La institución es «Otros»: hay que escribir cuál.');
  }
  const vence = soloFecha(ex.vence);
  if (vence && vence < hoy) {
    faltantes.push(`La exoneración venció el ${vence}: no se puede aplicar.`);
  }

  if (faltantes.length > 0) return { aplica: null, faltantes };
  return {
    aplica: {
      tipo, numero, institucion,
      institucion_otros: institucion === '99' ? String(ex.institucion_otros ?? '').trim() : null,
      fecha: fecha!, porcentaje,
      articulo: String(ex.articulo ?? '').trim() || null,
    },
    faltantes,
  };
}

/** Cómo queda UNA línea con la exoneración aplicada. */
export interface LineaExonerada {
  /** Base de la línea (lo que se cobra, sin impuesto). */
  base: number;
  /** Parte de la base que queda exonerada → `TotalExonerado` del resumen. */
  baseExonerada: number;
  /** Parte de la base que sigue gravada. */
  baseGravada: number;
  /** Impuesto que SÍ se cobra. */
  impuesto: number;
  /** Impuesto que se dejó de cobrar → `MontoExoneracion` de la línea. */
  impuestoExonerado: number;
}

const r5 = (n: number) => Math.round(Number(n || 0) * 1e5) / 1e5;

/**
 * El reparto de una línea entre exonerado y gravado.
 *
 * Con tarifa 0 no hay nada que exonerar: una línea exenta ya no paga impuesto,
 * y marcarla como exonerada diría que se dejó de cobrar algo que no se debía.
 * Se devuelve sin exoneración a propósito.
 */
export function aplicarExoneracion(
  base: number, tarifa: number, porcentaje: number,
): LineaExonerada {
  const b = r5(base);
  const t = Number(tarifa) || 0;
  const p = t > 0 ? pct(porcentaje) : 0;
  const baseExonerada = r5(b * (p / 100));
  const baseGravada = r5(b - baseExonerada);
  return {
    base: b, baseExonerada, baseGravada,
    impuesto: r5(baseGravada * (t / 100)),
    impuestoExonerado: r5(baseExonerada * (t / 100)),
  };
}

/**
 * FORMAS CONOCIDAS del bloque de exoneración en Alanube CRI.
 *
 * Igual que con el descuento y las notas: Hacienda lo llama `Exoneracion` con
 * `TipoDocumento`, `NumeroDocumento`, `NombreInstitucion`, `FechaEmision`,
 * `PorcentajeExoneracion` y `MontoExoneracion`; cómo lo nombra Alanube en
 * camelCase no está publicado en la referencia. Se prueban en orden hasta que
 * el documento pase, y se recuerda la que funcionó.
 *
 * Acá NO hay una última forma «sin exoneración», al contrario que en las notas.
 * Una nota es un comentario y se puede sacrificar; una exoneración cambia el
 * impuesto. Emitir sin ella sería declarar un impuesto rebajado sin el
 * documento que lo autoriza, y eso es peor que no emitir.
 */
export const EXEMPTION_SHAPES: Array<(ex: ExoneracionAplicable, montoImpuesto: string) => Record<string, any>> = [
  (ex, monto) => ({
    exemption: {
      documentType: ex.tipo,
      documentNumber: ex.numero,
      institutionName: ex.institucion,
      ...(ex.institucion_otros ? { institutionNameOthers: ex.institucion_otros } : {}),
      ...(ex.articulo ? { exemptionArticle: ex.articulo } : {}),
      issueDate: `${ex.fecha}T00:00:00-06:00`,
      exemptionPercentage: Number(ex.porcentaje),
      exemptionAmount: monto,
    },
  }),
  (ex, monto) => ({
    exoneration: {
      documentType: ex.tipo, documentNumber: ex.numero,
      institutionName: ex.institucion, issueDate: `${ex.fecha}T00:00:00-06:00`,
      exonerationPercentage: Number(ex.porcentaje), exonerationAmount: monto,
    },
  }),
  (ex, monto) => ({
    exemption: {
      typeDocument: ex.tipo, numberDocument: ex.numero,
      nameInstitution: ex.institucion, dateIssue: `${ex.fecha}T00:00:00-06:00`,
      percentageExemption: Number(ex.porcentaje), amountExemption: monto,
    },
  }),
];

/** ¿El error de Alanube se queja del bloque de exoneración? */
export function isExemptionShapeError(msg: string): boolean {
  const m = String(msg ?? '').toLowerCase();
  return /exempt|exoner/.test(m);
}
