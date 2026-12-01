/**
 * LAS REGLAS DEL PROGRAMA DE PUNTOS Y SELLOS.
 *
 * Todo lo que decide cuánto gana alguien y si puede canjear vive acá, en
 * funciones puras: es la parte que si se equivoca, se equivoca con la plata de
 * un cliente que está parado en la caja mirando. Separada de la base y de las
 * rutas para poder probarla sola.
 *
 * Dos modos, y el negocio elige uno:
 *
 *  · **Sellos** — una casilla por compra. Es la tarjeta de cartón de toda la
 *    vida, y la gente ya sabe cómo funciona sin que nadie le explique.
 *  · **Puntos** — según el monto. Sirve donde los tiquetes son muy distintos
 *    entre sí y un sello por una compra de ₡500 al lado de una de ₡80.000
 *    sería un regalo.
 */

export type ModoPrograma = 'sellos' | 'puntos';

export interface Programa {
  mode: ModoPrograma;
  stamps_goal: number;
  min_purchase: number;
  colones_per_point: number;
  points_goal: number;
  reward_text?: string | null;
  expires_days?: number | null;
}

export interface Tarjeta {
  stamps: number;
  points: number;
  last_activity?: string | null;
}

/** La meta del programa, en la unidad que use. */
export const metaDe = (p: Programa): number =>
  p.mode === 'sellos' ? Math.max(1, Number(p.stamps_goal) || 10)
    : Math.max(1, Number(p.points_goal) || 100);

/** El saldo de la tarjeta, en la unidad del programa. */
export const saldoDe = (p: Programa, t: Tarjeta): number =>
  Math.max(0, Number(p.mode === 'sellos' ? t.stamps : t.points) || 0);

/** Cómo se llama lo que se gana, para los textos de la pantalla. */
export const unidadDe = (p: Programa, n: number): string =>
  p.mode === 'sellos' ? (n === 1 ? 'sello' : 'sellos') : (n === 1 ? 'punto' : 'puntos');

/**
 * CUÁNTO GANA ESTA COMPRA.
 *
 * En sellos: uno, si la compra llega al mínimo. No se dan dos sellos por una
 * compra grande — la tarjeta de sellos premia la VISITA, no el monto, y si se
 * pudieran acumular, alguien llena la tarjeta en una sola compra y el programa
 * no hizo lo que tenía que hacer.
 *
 * En puntos: la división entera del monto entre lo que vale un punto. Entera a
 * propósito: medio punto no se puede ni dibujar ni explicar.
 *
 * Una devolución o una venta en ₡0 no gana nada. Un monto negativo tampoco:
 * restarle sellos a alguien por una nota de crédito es una decisión del
 * negocio, no un efecto automático.
 */
export function ganaPorCompra(p: Programa, montoVenta: number): number {
  const monto = Number(montoVenta);
  if (!Number.isFinite(monto) || monto <= 0) return 0;

  if (p.mode === 'sellos') {
    const minimo = Math.max(0, Number(p.min_purchase) || 0);
    return monto >= minimo ? 1 : 0;
  }

  const porPunto = Number(p.colones_per_point);
  if (!Number.isFinite(porPunto) || porPunto <= 0) return 0;
  return Math.floor(monto / porPunto);
}

/** ¿Llegó a la meta y puede canjear el premio? */
export function puedeCanjear(p: Programa, t: Tarjeta): boolean {
  return saldoDe(p, t) >= metaDe(p);
}

/**
 * CUÁNTO SE LE DESCUENTA AL CANJEAR.
 *
 * Exactamente la meta, ni más ni menos. Lo que sobra se queda en la tarjeta:
 * quien junta 240 puntos con una meta de 100 canjea dos premios y se queda con
 * 40, no vuelve a cero. Poner el saldo en cero al canjear es la forma más
 * rápida de que alguien deje de juntar puntos.
 */
export function costoDelCanje(p: Programa): number {
  return metaDe(p);
}

/** Cuántos premios enteros tiene disponibles ahora mismo. */
export function premiosDisponibles(p: Programa, t: Tarjeta): number {
  const meta = metaDe(p);
  return meta > 0 ? Math.floor(saldoDe(p, t) / meta) : 0;
}

/** Cuánto le falta para el siguiente premio. */
export function faltaPara(p: Programa, t: Tarjeta): number {
  const meta = metaDe(p);
  const saldo = saldoDe(p, t);
  const resto = saldo % meta;
  return saldo >= meta && resto === 0 ? 0 : meta - resto;
}

/**
 * ¿La tarjeta venció por no usarse?
 *
 * `expires_days` cuenta desde la ÚLTIMA actividad, no desde que se dio de
 * alta: un cliente que vuelve cada mes nunca pierde lo que juntó, y uno que
 * desapareció medio año sí. Sin `expires_days` no vence nunca.
 *
 * `hoy` entra por parámetro para poder probarlo.
 */
export function estaVencida(p: Programa, t: Tarjeta, hoy: Date = new Date()): boolean {
  const dias = Number(p.expires_days);
  if (!Number.isFinite(dias) || dias <= 0) return false;
  if (!t.last_activity) return false;
  const ultima = new Date(t.last_activity).getTime();
  if (!Number.isFinite(ultima)) return false;
  return hoy.getTime() - ultima > dias * 86_400_000;
}

/**
 * EL CÓDIGO DE LA TARJETA.
 *
 * Tiene que poder DICTARSE por teléfono y teclearse en una caja con fila.
 *
 * El problema no se arregla adivinando después lo que alguien quiso teclear
 * —¿esa O era una D, una Q o un cero?—, se arregla ANTES: los símbolos que se
 * confunden al leerlos no existen en los códigos. Fuera la O y el 0, la I y el
 * 1, la S y el 5, la B y el 8, y la Z. Quedan 28 símbolos; con seis posiciones
 * son 482 millones de combinaciones, de sobra para un negocio.
 *
 * Así, si alguien teclea una O, el código simplemente no existe y la pantalla
 * lo dice, en vez de encontrar la tarjeta de otra persona.
 */
const ALFABETO = 'ACDEFGHJKLMNPQRTUVWXY2346789';

export function nuevoCodigo(largo = 6): string {
  let s = '';
  for (let i = 0; i < largo; i++) {
    s += ALFABETO[Math.floor(Math.random() * ALFABETO.length)];
  }
  return s;
}

/**
 * Lo que alguien tecleó, listo para buscar.
 *
 * Solo mayúsculas y sin separadores: la gente escribe en minúscula y le pone
 * guiones o espacios a lo que lee («a3f-9kq»). Nada más que eso — inventar
 * correcciones de símbolos parecidos llevaría a encontrar la tarjeta
 * equivocada, que es peor que no encontrar ninguna.
 */
export function normalizarCodigo(entrada: unknown): string {
  return String(entrada ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** ¿Este código PUEDE existir? Sirve para decir «revisá» antes de ir a la base. */
export function codigoPosible(codigo: string): boolean {
  const c = normalizarCodigo(codigo);
  return c.length >= 4 && [...c].every(ch => ALFABETO.includes(ch));
}

/** El estado de una tarjeta, resumido para una pantalla. */
export interface EstadoTarjeta {
  modo: ModoPrograma;
  saldo: number;
  meta: number;
  falta: number;
  premios: number;
  unidad: string;
  /** Para dibujar los sellos: una casilla por cada uno de la meta. */
  casillas: boolean[];
  texto: string;
}

export function estadoDeTarjeta(p: Programa, t: Tarjeta): EstadoTarjeta {
  const meta = metaDe(p);
  const saldo = saldoDe(p, t);
  const premios = premiosDisponibles(p, t);
  const falta = faltaPara(p, t);
  /* Las casillas muestran el AVANCE hacia el próximo premio, no el acumulado:
     con 23 de 10 se dibujan 3 llenas y 7 vacías, más «2 premios listos». */
  const avance = premios > 0 && falta === 0 ? meta : saldo % meta;
  return {
    modo: p.mode,
    saldo, meta, falta, premios,
    unidad: unidadDe(p, saldo),
    casillas: Array.from({ length: meta }, (_, i) => i < avance),
    texto: premios > 0
      ? `¡Tenés ${premios} premio${premios === 1 ? '' : 's'} listo${premios === 1 ? '' : 's'}!`
      : `Te falta${falta === 1 ? '' : 'n'} ${falta} ${unidadDe(p, falta)}`,
  };
}
