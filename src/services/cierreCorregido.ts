/**
 * CORREGIR EL ARQUEO DE UN CIERRE, SIN PERDER EL ORIGINAL.
 *
 * Esto no vuelve a hacer el cierre: toma el que se guardó y le cambia SOLO lo
 * que el admin autorizó —lo contado y el fondo—, recalculando lo que depende de
 * eso. Lo que el cajero no puede cambiar nunca es lo que el sistema midió: las
 * ventas del turno, los medios de pago, las anuladas. Si el cajero pudiera
 * mover también eso, el arqueo dejaría de comparar dos cosas independientes y
 * no comprobaría nada.
 *
 * Vive aparte de la ruta por una razón: es la única parte con aritmética, y la
 * aritmética de un arqueo se prueba. La ruta se encarga del permiso.
 */

/** Lo que el cajero puede corregir. Lo que no venga, se queda como estaba. */
export interface CorreccionArqueo {
  /** Efectivo contado en la gaveta. */
  cash?: number;
  /** Lo que marcó el datáfono. */
  card?: number;
  /** Lo recibido por SINPE. */
  sinpe?: number;
  /** Dólares contados (en dólares, no en colones). */
  closing_usd?: number;
  /** El fondo con que se abrió. */
  opening_amount?: number;
  opening_usd?: number;
}

export interface ResultadoCorreccion {
  /** El `cierre_detalle` nuevo, listo para guardar. */
  detalle: Record<string, any>;
  /** Las columnas de `cash_sessions` que cambian. */
  columnas: { closing_amount: number; closing_usd: number; opening_amount: number; opening_usd: number };
  /** Qué cambió, en palabras, para el rastro y para el WhatsApp del admin. */
  cambios: Array<{ campo: string; etiqueta: string; antes: number; despues: number }>;
}

const num = (v: any): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Los campos corregibles, con el nombre que el admin va a leer. */
const CAMPOS: Array<{ llave: keyof CorreccionArqueo; etiqueta: string; enDetalle: string }> = [
  { llave: 'cash',           etiqueta: 'Efectivo contado',  enDetalle: 'cash_total' },
  { llave: 'card',           etiqueta: 'Datáfono contado',  enDetalle: 'card_total' },
  { llave: 'sinpe',          etiqueta: 'SINPE contado',     enDetalle: 'sinpe_total' },
  { llave: 'closing_usd',    etiqueta: 'Dólares contados',  enDetalle: 'closing_usd' },
  { llave: 'opening_amount', etiqueta: 'Fondo de apertura', enDetalle: 'opening_amount' },
  { llave: 'opening_usd',    etiqueta: 'Fondo en dólares',  enDetalle: 'opening_usd' },
];

/**
 * ¿Es una corrección válida?
 *
 * Se revisa acá y no en la pantalla porque la pantalla se puede saltar, y esto
 * cambia un arqueo archivado. Un monto negativo o absurdo no es un error de
 * tecleo que haya que adivinar: es algo que no se aplica.
 */
export function validarCorreccion(c: CorreccionArqueo): string | null {
  const dados = CAMPOS.filter(f => c[f.llave] !== undefined);
  if (dados.length === 0) return 'No se indicó ningún monto que corregir';
  for (const f of dados) {
    const v = Number(c[f.llave]);
    if (!Number.isFinite(v)) return `${f.etiqueta}: no es un monto`;
    if (v < 0) return `${f.etiqueta}: no puede ser negativo`;
    /* Un tope alto, solo para atajar el cero de más y el dedo en la tecla:
       mil millones de colones en una gaveta no es un arqueo. */
    if (v > 1_000_000_000) return `${f.etiqueta}: el monto es imposible`;
  }
  return null;
}

/**
 * Aplica la corrección al cierre guardado.
 *
 * `esperado` NO se recalcula a partir de las ventas: se toma el que firmó el
 * cierre y se le suma lo que cambió del fondo. El esperado original ya tenía
 * dentro los gastos del cajón, los abonos, los apartados y los dólares; volver
 * a derivarlo acá con la mitad de esos datos daría un número distinto al del
 * papel que se archivó, y la corrección terminaría «arreglando» un arqueo con
 * una cuenta peor que la original.
 */
export function corregirArqueo(
  detalleOriginal: Record<string, any> | null,
  c: CorreccionArqueo,
): ResultadoCorreccion {
  const d = { ...(detalleOriginal ?? {}) };

  const cambios: ResultadoCorreccion['cambios'] = [];
  for (const f of CAMPOS) {
    if (c[f.llave] === undefined) continue;
    const antes = num(d[f.enDetalle]);
    const despues = f.llave === 'closing_usd' || f.llave === 'opening_usd'
      ? Number(c[f.llave])            // los dólares llevan decimales
      : Math.round(Number(c[f.llave]));
    if (antes === despues) continue;  // no es un cambio: no se registra
    d[f.enDetalle] = despues;
    cambios.push({ campo: String(f.llave), etiqueta: f.etiqueta, antes, despues });
  }

  /* El contado es la suma de los tres medios que se cuentan. Es la misma
     definición que usa el cierre original (`closing_amount` incluye datáfono y
     SINPE, no solo el efectivo de la gaveta). */
  const contado = num(d.cash_total) + num(d.card_total) + num(d.sinpe_total);

  /* El esperado se mueve SOLO por el fondo: el resto de lo que lo compone
     —ventas, gastos, abonos— no es corregible acá. */
  const fondoAntes = num(detalleOriginal?.opening_amount);
  const fondoDespues = num(d.opening_amount);
  const esperado = num(detalleOriginal?.expected_amount) + (fondoDespues - fondoAntes);

  d.closing_amount = contado;
  d.expected_amount = esperado;
  d.difference = contado - esperado;

  /* Lo mismo con los dólares, que llevan su propio arqueo. */
  const usdFondoAntes = num(detalleOriginal?.opening_usd);
  const usdFondoDespues = num(d.opening_usd);
  d.expected_usd = num(detalleOriginal?.expected_usd) + (usdFondoDespues - usdFondoAntes);

  /* La marca que viaja al papel: un arqueo corregido no puede verse igual que
     uno firmado la noche que se contó. */
  d.corregido = true;

  return {
    detalle: d,
    columnas: {
      closing_amount: contado,
      closing_usd: num(d.closing_usd),
      opening_amount: fondoDespues,
      opening_usd: usdFondoDespues,
    },
    cambios,
  };
}

/** El cambio en palabras, que es lo que el admin lee en el WhatsApp. */
export function describirCambios(cambios: ResultadoCorreccion['cambios']): string {
  const plata = (n: number) => `${Math.round(n).toLocaleString('es-CR')}`;
  return cambios
    .map(c => `${c.etiqueta}: ${plata(c.antes)} -> ${plata(c.despues)}`)
    .join('\n');
}

export default corregirArqueo;
