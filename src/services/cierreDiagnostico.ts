/**
 * DÓNDE ESTÁ EL ERROR DE UN FALTANTE O UN SOBRANTE.
 *
 * El cierre dice «Faltante ₡33.100» y ahí se termina. Para quien tiene que
 * cuadrar la caja eso no es una respuesta: es el enunciado del problema. La
 * persona se queda mirando el tiquete sin saber por dónde empezar, y lo que
 * suele pasar es que nadie empieza —se anota el faltante y se sigue—.
 *
 * Este módulo busca el error. No adivina: compara, y cada pista que devuelve
 * trae la EVIDENCIA con la que se comprueba —el número de factura, la hora, el
 * monto del movimiento—, porque una pista sin con qué verificarla es una
 * sospecha, y una sospecha sobre la plata de una caja señala a una persona.
 *
 * Dos cosas que hacen casi todo el trabajo:
 *
 *  1. EL DESVÍO POR MÉTODO. El cierre compara el TOTAL contado contra el total
 *     esperado, así que una venta cobrada en efectivo y registrada como tarjeta
 *     se cancela sola en el total y la diferencia global no la ve. Separando
 *     los métodos aparece al instante: efectivo +₡33.100 y tarjeta −₡33.100 no
 *     es plata que falte, es una venta con el medio equivocado.
 *
 *  2. EL MONTO QUE CALZA EXACTO. Un faltante que es idénticamente el monto de
 *     una venta, de una anulación, de un abono o del fondo de caja casi nunca
 *     es casualidad. Buscarlo es lo primero que hace a mano quien sabe cuadrar
 *     una caja, y es exactamente lo que una computadora hace mejor.
 */

/** Lo que el cierre guardó (`cierre_detalle`) o lo que el rearmado devuelve. */
export interface CierreParaRevisar {
  opening_amount?: number;
  /** Lo que el sistema registró por método. */
  system_cash?: number;
  system_card?: number;
  system_sinpe?: number;
  system_credit?: number;
  system_transfer?: number;
  system_other?: number;
  /** Lo que el cajero contó por método. */
  cash_total?: number;
  card_total?: number;
  sinpe_total?: number;
  closing_amount?: number;
  expected_amount?: number;
  difference?: number;
  /** false en cajas viejas: el conteo por método no se guardó nunca. */
  conteo_recuperado?: boolean;
  sales?: Array<{ number?: string; time?: string; method?: string; total?: number; cliente?: string }>;
  voids?: Array<{ numero?: string | null; cliente?: string | null; amount?: number; motivo?: string | null }>;
  cash_movements?: Array<{ type?: string; amount?: number; reason?: string }>;
  reservations?: Array<{ tipo?: string; numero?: string | null; cliente?: string | null; method?: string; amount?: number }>;
  credits?: Array<{ numero?: string | null; cliente?: string | null; amount?: number; excluida?: boolean; sin_cuenta?: boolean }>;
  opening_usd?: number;
  closing_usd?: number;
  /* El cierre guardado trae bastante más (delivery, excluidas, el conteo por
     denominación…). Esto declara lo que la revisión LEE, no todo lo que hay. */
  [resto: string]: unknown;
}

/** Una pista: qué pudo ser, con qué se comprueba y qué hay que ir a ver. */
export interface Pista {
  titulo: string;
  porque: string;
  revisar: string;
  /** Para ordenar: primero lo que más seguido resulta ser la causa. */
  peso: number;
}

export interface DesvioMetodo {
  metodo: 'efectivo' | 'tarjeta' | 'SINPE';
  esperado: number;
  contado: number;
  desvio: number;
}

export interface RevisionCierre {
  diferencia: number;
  /** 'falta' | 'sobra' | 'cuadra' */
  signo: 'falta' | 'sobra' | 'cuadra';
  porMetodo: DesvioMetodo[];
  /** false → caja vieja sin conteo por método: no se puede separar. */
  porMetodoDisponible: boolean;
  pistas: Pista[];
}

const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const money = (v: number) => `₡${Math.round(v).toLocaleString('es-CR')}`;
/** Medio colón: por debajo de eso es el redondeo de los decimales, no plata. */
const IGUAL = 0.5;
const calza = (a: number, b: number) => Math.abs(a - b) <= IGUAL;
const hora = (t?: string) => {
  const s = String(t ?? '');
  const m = s.match(/(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : null;
};
const nombreMetodo = (m?: string) => ({
  cash: 'efectivo', card: 'tarjeta', sinpe: 'SINPE', credit: 'crédito',
  transfer: 'transferencia', bank_transfer: 'transferencia', check: 'cheque',
}[String(m ?? '')] ?? String(m ?? 'otro'));

/** Cómo se nombra una venta en una pista: «#000221 (Manuel Gonzalez, 16:47)». */
const refVenta = (v: { number?: string; cliente?: string; time?: string }) => {
  const partes = [v.cliente?.trim(), hora(v.time)].filter(Boolean);
  return `#${v.number ?? '?'}${partes.length ? ` (${partes.join(', ')})` : ''}`;
};

/**
 * Los billetes y monedas que circulan en Costa Rica.
 *
 * Sirven para una pista que parece tonta y es la causa más común de todas: un
 * faltante que es exactamente un billete de ₡10.000 casi siempre es un billete
 * de ₡10.000, no un error de registro. Decirlo ahorra la hora que alguien se
 * pasa revisando facturas.
 */
const DENOMINACIONES = [20000, 10000, 5000, 2000, 1000, 500, 100, 50, 25, 10, 5];

/** Cómo se nombra el monto que se está buscando, en una frase. */
const etiqueta = (de: string | null) => de ? `El desvío de ${de}` : 'La diferencia';

function pistaDenominacion(monto: number, falta: boolean, de: string | null): Pista | null {
  for (const d of DENOMINACIONES) {
    if (calza(monto, d)) {
      const pieza = d >= 1000 ? `un billete de ${money(d)}` : `una moneda de ${money(d)}`;
      return {
        titulo: falta ? `Puede ser ${pieza} que no está` : `Puede ser ${pieza} de más`,
        porque: `${etiqueta(de)} es exactamente ${money(d)}, que es una denominación que circula.`,
        revisar: falta
          ? 'Contá otra vez la gaveta, y mirá si quedó un billete en el bolsillo del delantal, debajo de la bandeja o en el sobre del depósito.'
          : 'Contá otra vez la gaveta: lo más probable es que se contara un billete dos veces, o que el fondo del día siguiente ya esté adentro.',
        peso: 70,
      };
    }
    if (d >= 1000 && calza(monto, d * 2)) {
      return {
        titulo: `Pueden ser dos billetes de ${money(d)}`,
        porque: `${etiqueta(de)} es exactamente ${money(d * 2)}, dos billetes de ${money(d)}.`,
        revisar: 'Contá otra vez ese grupo de billetes: de a dos es lo que pasa cuando se cuenta un fajo pegado.',
        peso: 60,
      };
    }
  }
  return null;
}

/** Las ventas (o los pares de ventas) cuyo monto da exactamente la diferencia. */
function ventasQueCalzan(
  sales: NonNullable<CierreParaRevisar['sales']>,
  monto: number,
): { unica: typeof sales; pares: Array<[typeof sales[number], typeof sales[number]]> } {
  const unica = sales.filter(v => calza(n(v.total), monto));
  const pares: Array<[typeof sales[number], typeof sales[number]]> = [];
  /* Solo pares, y solo si no hubo una sola que calzara. Tres sumandos sobre un
     turno de cien ventas encuentra combinaciones por casualidad, y una pista
     que aparece por casualidad es peor que ninguna: manda a revisar ventas que
     no tienen nada. */
  if (unica.length === 0 && sales.length <= 120) {
    for (let i = 0; i < sales.length && pares.length < 3; i++) {
      for (let j = i + 1; j < sales.length && pares.length < 3; j++) {
        if (calza(n(sales[i].total) + n(sales[j].total), monto)) pares.push([sales[i], sales[j]]);
      }
    }
  }
  return { unica, pares };
}

export function revisarCierre(c: CierreParaRevisar): RevisionCierre {
  const movimientos = c.cash_movements ?? [];
  const entradas = movimientos.filter(m => m.type === 'in').reduce((t, m) => t + Math.abs(n(m.amount)), 0);
  const salidas = movimientos.filter(m => m.type === 'out').reduce((t, m) => t + Math.abs(n(m.amount)), 0);

  const contadoTotal = n(c.closing_amount);
  const esperadoTotal = Number.isFinite(Number(c.expected_amount))
    ? n(c.expected_amount)
    : n(c.opening_amount) + n(c.system_cash) + n(c.system_card) + n(c.system_sinpe) + entradas - salidas;
  const diferencia = Number.isFinite(Number(c.difference)) ? n(c.difference) : contadoTotal - esperadoTotal;
  const falta = diferencia < 0;
  const abs = Math.abs(diferencia);
  const signo: RevisionCierre['signo'] = calza(diferencia, 0) ? 'cuadra' : falta ? 'falta' : 'sobra';

  /**
   * EL DESVÍO POR MÉTODO.
   *
   * El efectivo esperado lleva el fondo y los movimientos manuales; la tarjeta
   * y el SINPE no —esa plata no pasa por la gaveta—.
   */
  const porMetodoDisponible = c.conteo_recuperado !== false
    && (c.cash_total != null || c.card_total != null || c.sinpe_total != null);
  const porMetodo: DesvioMetodo[] = [
    { metodo: 'efectivo' as const, esperado: n(c.opening_amount) + n(c.system_cash) + entradas - salidas, contado: n(c.cash_total) },
    { metodo: 'tarjeta' as const, esperado: n(c.system_card), contado: n(c.card_total) },
    { metodo: 'SINPE' as const, esperado: n(c.system_sinpe), contado: n(c.sinpe_total) },
  ].map(m => ({ ...m, desvio: m.contado - m.esperado }));

  const pistas: Pista[] = [];
  if (signo === 'cuadra') {
    return { diferencia, signo, porMetodo, porMetodoDisponible, pistas };
  }

  // ── 1. Dos métodos que se cancelan: el medio de pago está equivocado ──────
  if (porMetodoDisponible) {
    const desviados = porMetodo.filter(m => !calza(m.desvio, 0));
    const sumaDesvios = desviados.reduce((t, m) => t + m.desvio, 0);
    if (desviados.length >= 2 && Math.abs(sumaDesvios) < Math.max(...desviados.map(m => Math.abs(m.desvio))) - IGUAL) {
      const sube = desviados.filter(m => m.desvio > 0).sort((a, b) => b.desvio - a.desvio);
      const baja = desviados.filter(m => m.desvio < 0).sort((a, b) => a.desvio - b.desvio);
      /**
       * EL MONTO A BUSCAR ES CADA DESVÍO, no el más chico de los dos.
       *
       * Decía `Math.min(...)`, y eso solo acierta cuando el cruce de métodos es
       * lo único que pasó. Con un faltante encima —tarjeta −₡33.100 por una
       * venta mal anotada y además ₡5.000 que no están en la gaveta, o sea
       * efectivo +₡28.100— el mínimo es ₡28.100 y la venta que hay que mirar es
       * la de ₡33.100: la pista salía sin señalar nada.
       *
       * Se busca por CADA desvío, y la venta tiene que estar cobrada por uno de
       * los métodos desviados: una venta en SINPE no explica un cruce entre
       * efectivo y tarjeta.
       */
      const metodosDesviados = new Set(desviados.map(m => m.metodo));
      const candidatos = desviados.map(m => Math.abs(m.desvio));
      const senaladas = (c.sales ?? []).filter(v =>
        candidatos.some(x => calza(n(v.total), x))
        && metodosDesviados.has(nombreMetodo(v.method) as DesvioMetodo['metodo']));
      /* Lo que NO se compensa es lo único que de verdad falta o sobra. Decirlo
         evita que alguien salga a buscar ₡33.100 cuando le faltan ₡5.000. */
      const residual = Math.abs(sumaDesvios);
      pistas.push({
        titulo: 'Una venta se cobró por un medio y se registró por otro',
        porque: `Sobra en ${sube.map(m => `${m.metodo} (${money(m.desvio)})`).join(' y ')} `
          + `y falta en ${baja.map(m => `${m.metodo} (${money(Math.abs(m.desvio))})`).join(' y ')}. `
          + 'Que un método suba y el otro baje es plata que entró por una vía y quedó anotada en otra, no plata que falte.'
          + (senaladas.length > 0
            ? ` Calzan ${senaladas.length === 1 ? 'con una venta' : `con ${senaladas.length} ventas`}: `
              + `${senaladas.slice(0, 5).map(v => `${refVenta(v)} por ${money(n(v.total))} en ${nombreMetodo(v.method)}`).join(', ')}.`
            : '')
          + (residual > IGUAL
            ? ` De los dos desvíos, ${money(residual)} no se compensan: eso es lo único que de verdad ${sumaDesvios < 0 ? 'falta' : 'sobra'}.`
            : ''),
        revisar: (senaladas.length > 0
          ? 'Mirá esa venta: si de verdad se pagó con el otro medio, el arqueo está bien y lo que hay que corregir es el medio de pago de la factura.'
          : 'Revisá las ventas del turno por medio de pago; la que esté anotada mal es por el monto de uno de los dos desvíos.')
          + (residual > IGUAL ? ` Después de eso, buscá los ${money(residual)} que quedan.` : ''),
        peso: 100,
      });
    }
  } else {
    pistas.push({
      titulo: 'Esta caja no guardó el conteo por método',
      porque: 'Se cerró antes de que el sistema guardara cuánto se contó de efectivo, de tarjeta y de SINPE por separado, así que solo queda el total. '
        + 'Sin eso no se puede ver si la plata faltó en la gaveta o si una venta quedó anotada con el medio equivocado.',
      revisar: 'En los cierres de ahora en adelante sí queda: el tiquete trae el arqueo método por método.',
      peso: 20,
    });
  }

  /**
   * NO SE BUSCA UN SOLO MONTO: SE BUSCAN TODOS LOS QUE TIENEN SENTIDO.
   *
   * La diferencia global puede ser dos errores a la vez. Una caja con el
   * efectivo ₡2.250 arriba y la tarjeta ₡150 arriba cierra con un sobrante de
   * ₡2.400, y ₡2.400 no es el monto de nada: no hay venta, ni movimiento, ni
   * fondo que dé esa cifra, porque esa cifra no le pasó a nadie. Lo que sí pudo
   * pasarle a una venta son los ₡2.250 del efectivo.
   *
   * Así que se busca contra la diferencia global Y contra el desvío de cada
   * método, y cada pista dice cuál de los dos calzó: mandar a alguien a buscar
   * «₡2.400» cuando lo que hay es un problema de ₡2.250 en la gaveta es
   * mandarlo a buscar algo que no existe.
   */
  const montos: Array<{ monto: number; de: string | null }> = [{ monto: abs, de: null }];
  if (porMetodoDisponible) {
    for (const m of porMetodo) {
      const x = Math.abs(m.desvio);
      if (x > IGUAL && !montos.some(q => calza(q.monto, x))) montos.push({ monto: x, de: m.metodo });
    }
  }
  /** El método donde está casi toda la diferencia, si hay uno. */
  const dondeEsta = porMetodoDisponible
    ? porMetodo.filter(m => Math.abs(m.desvio) > IGUAL).sort((a, b) => Math.abs(b.desvio) - Math.abs(a.desvio))[0] ?? null
    : null;

  /**
   * UNA EVIDENCIA CUYO MÉTODO CUADRA NO EXPLICA EL HUECO.
   *
   * A una caja con ₡20.000 de menos en efectivo y el SINPE cuadrado al colón se
   * le proponía un abono de ₡20.000 cobrado por SINPE, solo porque el monto
   * coincidía. No puede ser: si ese abono estuviera mal, el SINPE no cuadraría.
   * El monto que calza es una pista, no una prueba, y hacer perder media hora
   * revisando algo que ya está bien le quita crédito a las que sí sirven.
   *
   * Así que la pista se degrada —no se borra: la coincidencia sigue siendo real
   * y la persona puede saber algo que el sistema no—.
   */
  const metodoYaCuadra = (metodo: string): boolean => {
    if (!porMetodoDisponible) return false;
    const m = porMetodo.find(x => x.metodo === metodo);
    return !!m && Math.abs(m.desvio) <= IGUAL;
  };
  const castigo = (metodoDeLaLinea: string | undefined) =>
    metodoDeLaLinea && metodoYaCuadra(metodoDeLaLinea) ? 25 : 0;

  /**
   * SE CERRÓ SIN CONTAR: se dice y se termina.
   *
   * Lo contado en cero con un turno entero esperado no es un faltante que haya
   * que investigar, es un cierre que se confirmó sin llenar el conteo. Seguir
   * buscando montos acá solo produce ruido —el desvío de un método coincide con
   * un par de billetes, y la pista manda a contar billetes que nadie contó—.
   */
  if (porMetodoDisponible && calza(contadoTotal, 0) && esperadoTotal > IGUAL) {
    pistas.push({
      titulo: 'Esta caja se cerró sin contar nada',
      porque: `Lo contado quedó en ${money(0)} y lo esperado era ${money(esperadoTotal)}, `
        + 'así que el faltante es exactamente todo el turno. No es plata que se perdió: es un cierre que se confirmó sin llenar el conteo.',
      revisar: 'Si la plata está, el arqueo hay que rehacerlo. De ahora en adelante, no confirmes el cierre con el conteo en cero.',
      peso: 96,
    });
    return { diferencia, signo, porMetodo, porMetodoDisponible, pistas };
  }

  // ── 3. Una venta, o dos, que dan exactamente el monto buscado ────────────
  for (const { monto, de } of montos) {
    const { unica, pares } = ventasQueCalzan(c.sales ?? [], monto);
    for (const v of unica.slice(0, 4)) {
      const m = nombreMetodo(v.method);
      pistas.push({
        titulo: `La venta ${refVenta(v)} es exactamente ${de ? `el desvío de ${de}` : 'la diferencia'}`,
        porque: `Esa venta es de ${money(n(v.total))}, cobrada en ${m}, y ${etiqueta(de).toLowerCase()} es ${money(monto)}.`,
        revisar: falta
          ? (v.method === 'cash'
            ? 'Esa plata tendría que estar en la gaveta. Preguntá si el cliente quedó debiendo, si se le dio vuelto de más, o si se pagó con tarjeta y quedó anotada como efectivo.'
            : `Está anotada en ${m}, así que no debería afectar la gaveta. Si en realidad se pagó en efectivo, lo que falta es el voucher; si se pagó con ${m}, revisá el comprobante.`)
          : (v.method === 'cash'
            ? 'Si esa venta se cobró dos veces, o se registró después de contar, la plata está de más en la gaveta.'
            : `Está anotada en ${m} pero la plata aparece en la gaveta: lo más probable es que el cliente pagara en efectivo y se marcara ${m}.`),
        peso: (de ? 92 : 90) - castigo(m),
      });
    }
    for (const [a, b] of pares) {
      pistas.push({
        titulo: 'Dos ventas suman exactamente la diferencia',
        porque: `${refVenta(a)} por ${money(n(a.total))} y ${refVenta(b)} por ${money(n(b.total))} dan ${money(monto)}`
          + `${de ? `, que es el desvío de ${de}` : ''}.`,
        revisar: 'Puede ser coincidencia; revisalas antes que el resto, pero si las dos están bien seguí con las otras pistas.',
        peso: 55,
      });
    }

    // ── 4. Una anulación ────────────────────────────────────────────────────
    for (const v of (c.voids ?? []).filter(v => calza(n(v.amount), monto)).slice(0, 3)) {
      pistas.push({
        titulo: `La factura anulada #${v.numero ?? '?'} es exactamente ${de ? `el desvío de ${de}` : 'la diferencia'}`,
        porque: `Se anuló una venta de ${money(n(v.amount))}${v.cliente ? ` a ${v.cliente}` : ''}`
          + `${v.motivo ? ` por «${v.motivo}»` : ''}, y ${etiqueta(de).toLowerCase()} es ${money(monto)}.`,
        revisar: falta
          ? 'Si se anuló y se le devolvió la plata al cliente, esa salida tiene que quedar registrada como salida de efectivo; si no, el arqueo la cobra como faltante.'
          : 'Si se anuló la factura pero la plata se quedó en la gaveta, ahí está el sobrante: hay que devolverla o registrar la entrada.',
        peso: 88,
      });
    }

    // ── 5. Un movimiento de efectivo ────────────────────────────────────────
    for (const m of movimientos) {
      const mm = Math.abs(n(m.amount));
      const dir = m.type === 'in' ? 'entrada' : 'salida';
      if (calza(mm, monto)) {
        pistas.push({
          titulo: `Hay una ${dir} de efectivo de exactamente ${money(mm)}`,
          porque: `«${m.reason || 'sin razón anotada'}» por ${money(mm)}, y ${etiqueta(de).toLowerCase()} es ${money(monto)}.`,
          revisar: `Comprobá que esa ${dir} de verdad pasó y que no se registró dos veces. Si el movimiento se anotó pero la plata nunca se movió —o al revés—, ahí está la diferencia.`,
          peso: 80,
        });
      }
      if (calza(mm * 2, monto)) {
        pistas.push({
          titulo: `La ${dir} de ${money(mm)} puede estar al revés`,
          porque: `${etiqueta(de)} es ${money(monto)}, el doble de esa ${dir} («${m.reason || 'sin razón anotada'}»). `
            + 'Registrar una salida como entrada mueve el esperado el doble del monto.',
          revisar: `Mirá si «${m.reason || 'ese movimiento'}» era plata que ENTRÓ o que SALIÓ de la gaveta.`,
          peso: 78,
        });
      }
    }

    // ── 6. El fondo de caja ─────────────────────────────────────────────────
    const fondo = n(c.opening_amount);
    if (fondo > 0 && calza(fondo, monto)) {
      pistas.push({
        titulo: `${de ? `El desvío de ${de}` : 'La diferencia'} es exactamente el fondo de caja`,
        porque: `El fondo con que se abrió es ${money(fondo)} y ${etiqueta(de).toLowerCase()} es ${money(monto)}. `
          + 'Que coincida al colón casi nunca es casualidad.',
        revisar: falta
          ? 'Lo más común: el fondo se sacó de la gaveta antes de contar (para guardarlo o depositarlo) y no se registró como salida. También pasa cuando se contó la gaveta sin incluir el fondo.'
          : 'Lo más común: el fondo se contó dos veces, o el fondo del turno siguiente ya estaba en la gaveta cuando se contó.',
        peso: 85,
      });
    }

    // ── 7. Un abono de apartado o de crédito ────────────────────────────────
    for (const a of (c.reservations ?? []).filter(a => calza(n(a.amount), monto)).slice(0, 3)) {
      pistas.push({
        titulo: `Un abono de ${a.tipo === 'credito' ? 'crédito' : 'apartado'} es exactamente ${de ? `el desvío de ${de}` : 'la diferencia'}`,
        porque: `${a.cliente ?? 'Un cliente'} abonó ${money(n(a.amount))} en ${nombreMetodo(a.method)}`
          + `${a.numero ? ` sobre ${a.numero}` : ''}, y ${etiqueta(de).toLowerCase()} es ${money(monto)}.`,
        revisar: 'Los abonos son plata que entra al cajón sin una venta detrás. Comprobá que ese abono se registró en la caja de este turno y con el medio con que de verdad se cobró.',
        peso: 82 - castigo(nombreMetodo(a.method)),
      });
    }

    // ── 8. Una venta a crédito cobrada en efectivo ──────────────────────────
    for (const v of (c.credits ?? []).filter(v => calza(n(v.amount), monto)).slice(0, 3)) {
      pistas.push({
        titulo: `El crédito de ${v.cliente ?? 'un cliente'} es exactamente ${de ? `el desvío de ${de}` : 'la diferencia'}`,
        porque: `Se dio a crédito ${money(n(v.amount))}${v.numero ? ` (#${v.numero})` : ''} y ${etiqueta(de).toLowerCase()} es ${money(monto)}. `
          + 'Una venta a crédito no entra al arqueo: si el cliente igual pagó en el momento, la plata aparece sin que el esperado la cuente.',
        revisar: v.excluida
          ? 'Esa venta está marcada para no entrar al cierre. Si el cliente pagó, hay que cobrarla como venta del turno.'
          : 'Preguntá si ese cliente pagó en el momento. Si pagó, la venta no era a crédito.',
        peso: 84,
      });
    }

    // ── 9. Una denominación ─────────────────────────────────────────────────
    const den = pistaDenominacion(monto, falta, de);
    if (den) pistas.push(den);
  }

  // ── 10. Dólares en la caja ───────────────────────────────────────────────
  if (n(c.closing_usd) > 0 || n(c.opening_usd) > 0) {
    pistas.push({
      titulo: 'Esta caja tiene dólares',
      porque: `Se contaron $${n(c.closing_usd).toLocaleString('es-CR')} al cerrar. `
        + 'Los dólares se convierten al tipo de cambio del día: si se cobró a un tipo y se contó a otro, la diferencia aparece en colones sin que falte un solo billete.',
      revisar: 'Comprobá a qué tipo de cambio se cobraron las ventas en dólares y a cuál se valoró lo contado.',
      peso: 50,
    });
  }

  // ── 11. Monedas: es el redondeo, no un error ─────────────────────────────
  const ventas = (c.sales ?? []).length;
  if (abs < 100) {
    pistas.push({
      titulo: 'Es muy chica para ser un error de registro',
      porque: `${money(abs)}${ventas > 0 ? ` en ${ventas} venta(s)` : ''} es del orden del redondeo de las monedas, `
        + 'no de una venta mal cobrada.',
      revisar: 'No vale la pena buscarla venta por venta. Anotala y seguí; si se repite todos los días y siempre para el mismo lado, mirá cómo se está dando el vuelto.',
      /* Por encima del corte de «respuesta útil»: para ₡2 esto ES la respuesta,
         y abajo del corte salía además un «ningún monto calza» que manda a
         recontar la gaveta por dos colones. */
      peso: 72,
    });
  }

  // ── Sin ninguna coincidencia: por dónde empezar igual ────────────────────
  if (pistas.filter(pz => pz.peso >= 70).length === 0) {
    const sitio = dondeEsta
      ? `Está en ${dondeEsta.metodo}: ahí ${dondeEsta.desvio > 0 ? 'sobran' : 'faltan'} ${money(Math.abs(dondeEsta.desvio))}. `
      : '';
    pistas.push({
      titulo: 'Ningún monto del turno calza con la diferencia',
      porque: sitio
        + `Ni una venta, ni una anulación, ni un movimiento, ni el fondo dan ${money(abs)}`
        + (montos.length > 1 ? ` ni ninguno de los desvíos por método` : '') + '. '
        + 'Eso apunta a varias cosas chicas juntas, o a vuelto mal dado, antes que a un registro equivocado.',
      revisar: dondeEsta && dondeEsta.metodo === 'efectivo'
        ? 'Volvé a contar la gaveta de cero, y después revisá las ventas en efectivo del turno de la más grande a la más chica: es donde un vuelto mal dado se nota.'
        : dondeEsta
          ? `Revisá los comprobantes de ${dondeEsta.metodo} uno por uno contra las ventas del turno: la diferencia está de ese lado, no en la gaveta.`
          : 'Volvé a contar la gaveta de cero, y después revisá las ventas en efectivo del turno de la más grande a la más chica.',
      peso: 10,
    });
  }

  pistas.sort((a, b) => b.peso - a.peso);
  return { diferencia, signo, porMetodo, porMetodoDisponible, pistas };
}
