/**
 * FACTURAS PROGRAMADAS: lo que se cobra todos los meses igual.
 *
 * El alquiler de un local, el mantenimiento, la cuota de un servicio, el
 * contrato de una ruta. Hoy alguien se acuerda el día 1, abre el POS, arma la
 * misma venta que armó el mes pasado y la emite. Cuando se olvida, no se
 * factura; cuando se acuerda tarde, la factura queda con fecha de otro mes.
 *
 * ── Las reglas que hacen que esto no sea peligroso ─────────────────────────
 *
 * Una factura electrónica que sale sola es irreversible: se anula con nota de
 * crédito, no con un botón de deshacer. Así que:
 *
 *  · **Una por vuelta, nunca un lote.** Si el cron no corrió en tres días, no
 *    salen tres facturas de golpe: sale la que tocaba y la fecha avanza un
 *    período. La vuelta siguiente saca la que sigue, si todavía corresponde.
 *    Un negocio que abre el lunes y se encuentra con seis facturas emitidas no
 *    vuelve a confiar en esto.
 *
 *  · **Atraso con tope.** Si una programación quedó muchos períodos atrás —el
 *    negocio estuvo suspendido, alguien la dejó pausada— no se pone a recuperar
 *    el tiempo perdido: se marca y se dice, para que una persona decida.
 *
 *  · **Emitir es opcional.** `auto_emit` en falso crea la factura y la deja sin
 *    enviar, para que alguien la revise. Es lo que querría cualquiera el primer
 *    mes, y lo que hay que ofrecer antes de que una equivocación en el monto se
 *    convierta en una nota de crédito.
 */

/** Cada cuánto se repite. */
export type Frecuencia = 'semanal' | 'quincenal' | 'mensual' | 'bimensual' | 'trimestral' | 'anual';

export const FRECUENCIAS: Array<{ id: Frecuencia; label: string; dias?: number; meses?: number }> = [
  { id: 'semanal', label: 'Cada semana', dias: 7 },
  { id: 'quincenal', label: 'Cada quince días', dias: 14 },
  { id: 'mensual', label: 'Cada mes', meses: 1 },
  { id: 'bimensual', label: 'Cada dos meses', meses: 2 },
  { id: 'trimestral', label: 'Cada tres meses', meses: 3 },
  { id: 'anual', label: 'Cada año', meses: 12 },
];

const DIAS_DEL_MES = (año: number, mes1a12: number) =>
  new Date(Date.UTC(año, mes1a12, 0)).getUTCDate();

/**
 * EL SIGUIENTE DÍA DE COBRO.
 *
 * `dia` es el día del mes en que toca (1–31, o 0 = «el último día del mes»).
 * Solo aplica a las frecuencias por mes: en una semanal, el día lo fija la
 * fecha de arranque.
 *
 * El caso que rompe todo lo demás: **el día 31 en un mes de 30**. Avanzar un
 * mes con aritmética de fechas convierte el 31 de enero en el 2 o 3 de marzo
 * —JavaScript desborda al mes siguiente— y a partir de ahí la programación se
 * corre para siempre. Y peor: quien puso 31 quiso decir «el último día», no «el
 * 31 si existe». Así que el día se RECORTA al último del mes y la cuenta
 * siempre se hace sobre el mes, nunca sobre el día.
 */
export function siguienteFecha(
  freq: Frecuencia, desde: string, dia?: number | null,
): string {
  const f = FRECUENCIAS.find(x => x.id === freq) ?? FRECUENCIAS[2];
  const base = String(desde).slice(0, 10);
  const [a, m, d] = base.split('-').map(Number);

  if (f.dias) {
    /* Semanal y quincenal: días corridos desde la última. El día del mes no
       entra —una semanal no cae el mismo número todos los meses—. */
    const t = Date.UTC(a, m - 1, d) + f.dias * 86_400_000;
    return new Date(t).toISOString().slice(0, 10);
  }

  const meses = f.meses ?? 1;
  /* Se avanzan los meses sobre el AÑO y el MES, y el día se decide después. */
  const total = (a * 12 + (m - 1)) + meses;
  const añoN = Math.floor(total / 12);
  const mesN = (total % 12) + 1;
  const ultimo = DIAS_DEL_MES(añoN, mesN);
  /* `dia` 0 o nulo = el último día del mes; cualquier otro, recortado. */
  const pedido = dia == null || dia === 0 ? ultimo : Math.max(1, Math.min(31, dia));
  const diaN = Math.min(pedido, ultimo);
  return `${añoN}-${String(mesN).padStart(2, '0')}-${String(diaN).padStart(2, '0')}`;
}

/**
 * La PRIMERA fecha de cobro de una programación nueva.
 *
 * Si el día ya pasó este mes, la primera cae el mes que viene: una
 * programación que se crea el 20 con cobro el día 5 no debe facturar el día 5
 * que ya pasó. Y si cae hoy, es hoy: alguien que la crea el día 5 para cobrar
 * el día 5 espera que salga hoy.
 */
export function primeraFecha(
  freq: Frecuencia, hoy: string, dia?: number | null,
): string {
  const f = FRECUENCIAS.find(x => x.id === freq) ?? FRECUENCIAS[2];
  if (f.dias) return String(hoy).slice(0, 10);   // arranca hoy y se repite cada N días
  const [a, m] = String(hoy).slice(0, 10).split('-').map(Number);
  const ultimo = DIAS_DEL_MES(a, m);
  const pedido = dia == null || dia === 0 ? ultimo : Math.max(1, Math.min(31, dia));
  const esteMes = `${a}-${String(m).padStart(2, '0')}-${String(Math.min(pedido, ultimo)).padStart(2, '0')}`;
  return esteMes >= String(hoy).slice(0, 10)
    ? esteMes
    : siguienteFecha(freq, esteMes, dia);
}

/**
 * CUÁNTAS FECHAS DE COBRO QUEDARON EN EL PASADO.
 *
 * «En el pasado» es estrictamente antes de hoy: la de hoy no está atrasada,
 * está por salir. Así, una programación al día da 0 y una que tenía que
 * facturar ayer da 1 —que es lo que hay que poder distinguir para decidir si se
 * recupera sola o la mira una persona—.
 *
 * El tope de 60 vueltas es un seguro: una fecha corrupta en la base (el año
 * 1970, un dato pegado a mano) no puede dejar el cron girando.
 */
export function periodosAtrasados(
  freq: Frecuencia, proxima: string, hoy: string, dia?: number | null,
): number {
  let f = String(proxima).slice(0, 10);
  const limite = String(hoy).slice(0, 10);
  let n = 0;
  while (f < limite && n < 60) { f = siguienteFecha(freq, f, dia); n++; }
  return n;
}

/** Tope de atraso: más que esto y se marca en vez de recuperarse sola. */
export const ATRASO_MAXIMO = 3;

export interface ProgramacionParaCorrer {
  id: string;
  tenant_id: string;
  frequency: Frecuencia;
  day_of_month: number | null;
  next_run: string;
  end_on: string | null;
  max_runs: number | null;
  runs_done: number;
  status: string;
}

export type DecisionProgramada =
  | { accion: 'emitir'; proxima: string; ultima: boolean }
  | { accion: 'esperar'; porque: string }
  | { accion: 'terminar'; porque: string }
  | { accion: 'revisar'; porque: string };

/**
 * ¿Qué hacer con esta programación HOY?
 *
 * Toda la decisión en una función pura, separada de la base y del emisor, para
 * poder probarla: es la que decide si a alguien le sale una factura.
 */
export function queHacerHoy(p: ProgramacionParaCorrer, hoy: string): DecisionProgramada {
  const dia = String(hoy).slice(0, 10);
  if (p.status !== 'active') return { accion: 'esperar', porque: `Está ${p.status}.` };
  if (p.end_on && String(p.end_on).slice(0, 10) < dia) {
    return { accion: 'terminar', porque: `Terminó el ${String(p.end_on).slice(0, 10)}.` };
  }
  if (p.max_runs != null && p.runs_done >= p.max_runs) {
    return { accion: 'terminar', porque: `Ya salieron las ${p.max_runs} facturas programadas.` };
  }
  const proxima = String(p.next_run).slice(0, 10);
  if (proxima > dia) return { accion: 'esperar', porque: `Toca el ${proxima}.` };

  const atraso = periodosAtrasados(p.frequency, proxima, dia, p.day_of_month);
  if (atraso > ATRASO_MAXIMO) {
    return {
      accion: 'revisar',
      porque: `Lleva ${atraso} períodos sin facturar (desde el ${proxima}). `
        + 'No se emiten solas para no sacar un lote de facturas de golpe: '
        + 'revisá cuáles corresponden y corré las que haga falta a mano.',
    };
  }

  const siguiente = siguienteFecha(p.frequency, proxima, p.day_of_month);
  /* ¿Es la última? Se dice de una, para que el aviso lo pueda decir también. */
  const ultima = (p.max_runs != null && p.runs_done + 1 >= p.max_runs)
    || (!!p.end_on && siguiente > String(p.end_on).slice(0, 10));
  return { accion: 'emitir', proxima: siguiente, ultima };
}
