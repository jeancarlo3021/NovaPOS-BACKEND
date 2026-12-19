import { db } from '../db/client.js';
import type { CierreParaRevisar } from './cierreDiagnostico.js';

/**
 * EL CIERRE DE UNA CAJA, ARMADO.
 *
 * Dos caminos, y la respuesta dice cuál se usó:
 *
 * 1. `cierre_detalle` guardado (migración 152): se devuelve el MISMO objeto
 *    que se imprimió. La reimpresión sale idéntica al original, con el conteo
 *    por denominación y todo.
 * 2. Cajas cerradas antes de esa columna: se REARMA desde las ventas del
 *    turno. Lo que el sistema registró se recupera completo; lo que el cajero
 *    contó por método no se guardó nunca, así que de eso queda solo el total
 *    —y el papel lo dice, en vez de imprimir ceros que parecen un arqueo—.
 *
 * Vive acá y no en la ruta porque lo usan dos pantallas: la reimpresión del
 * cierre y el asistente, que cuando alguien le pregunta por un faltante tiene
 * que revisar el MISMO arqueo que se imprimió. Dos cálculos del «esperado» en
 * dos archivos distintos es cómo se llega a que el asistente contradiga al
 * papel, que es la peor forma de fallar que tiene un arqueo.
 */
/**
 * EL «Desglose: {…}» QUE EL CIERRE ESCRIBE EN SU NOTA.
 *
 * El cierre viene guardando en `cash_sessions.notes` una línea
 * «Desglose: {…}» con lo contado por método, el esperado y la diferencia —desde
 * antes de que existiera la columna `cierre_detalle`—. Sirve para dos cosas:
 * rearmar el arqueo de una caja vieja, y saber si una caja quedó descuadrada
 * sin tener que armar el arqueo entero, que es lo que necesita el asistente
 * cuando tiene que elegir cuál de treinta cierres revisar.
 */
export function desgloseGuardado(notes: unknown): any | null {
  const txt = String(notes ?? '');
  const i = txt.indexOf('Desglose:');
  if (i < 0) return null;
  const j = txt.indexOf('{', i);
  if (j < 0) return null;
  try { return JSON.parse(txt.slice(j)); } catch { return null; }
}

/** La diferencia que ese desglose guardó, o null si la caja no lo tiene. */
export function diferenciaGuardada(notes: unknown): number | null {
  const d = Number(desgloseGuardado(notes)?.difference);
  return Number.isFinite(d) ? d : null;
}

export type CierreArmado =
  | { detalle: CierreParaRevisar; reconstruido: boolean; error?: undefined }
  | { error: string; code: 404 | 409; detalle?: undefined; reconstruido?: undefined };

export async function armarCierre(tenantId: string, id: string): Promise<CierreArmado> {
    let sq: any = await db.from('cash_sessions')
      .select('id, user_id, opening_date, closing_date, status, opening_amount, closing_amount, closing_usd, opening_usd, notes, cierre_detalle')
      .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (sq.error && /cierre_detalle/.test(sq.error.message ?? '')) {
      sq = await db.from('cash_sessions')
        .select('id, user_id, opening_date, closing_date, status, opening_amount, closing_amount, closing_usd, opening_usd, notes')
        .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    }
    const ses = sq.data as any;
    if (!ses) return { error: 'Caja no encontrada', code: 404 as const };
    if (ses.status !== 'closed') {
      return { error: 'Esa caja todavía está abierta: el cierre no existe hasta que se cierre.', code: 409 as const };
    }

    if (ses.cierre_detalle) {
      /* El cajero, por su nombre.
         Los cierres hechos hasta hoy guardaron el CORREO en `cashier_name`, y
         el papel lo imprime dos veces: arriba, y abajo sobre la raya de la
         firma. Un arqueo que se firma no puede decir «fulano852@gmail.com»
         donde va un nombre. Se corrige solo cuando lo guardado es un correo:
         si ya trae un nombre, ese manda, porque de un cierre lo que se
         reimprime son los datos de ese día y no los de hoy. */
      const det = { ...(ses.cierre_detalle as any) };
      if (/@/.test(String(det.cashier_name ?? '')) && ses.user_id) {
        const { data: u } = await db.from('users')
          .select('ticket_alias, full_name').eq('id', ses.user_id).maybeSingle();
        const nombre = (u as any)?.ticket_alias || (u as any)?.full_name;
        if (nombre) det.cashier_name = nombre;
      }
      return { detalle: det as CierreParaRevisar, reconstruido: false };
    }

    // ── Rearmar desde las ventas del turno ──────────────────────────────────
    const COLS_FACT = 'total, payment_method, payments, status, is_delivery, exclude_from_close, currency, invoice_number, customer_name, issued_at, document_type';
    let fq: any = await db.from('invoices')
      .select(`${COLS_FACT}, void_reason`)
      .eq('tenant_id', tenantId).eq('cash_session_id', id).limit(2000);
    /* `void_reason` es de la migración 153: sin ella el cierre se rearma
       igual, solo que las anulaciones salen sin motivo. */
    if (fq.error && /void_reason/.test(fq.error.message ?? '')) {
      fq = await db.from('invoices').select(COLS_FACT)
        .eq('tenant_id', tenantId).eq('cash_session_id', id).limit(2000);
    }
    const todas = (fq.data ?? []) as any[];
    const vivas = todas.filter(i => i.status !== 'cancelled' && !i.exclude_from_close && !i.is_delivery);
    const anuladas = todas.filter(i => i.status === 'cancelled');

    const porMetodo: Record<string, number> = {
      cash: 0, card: 0, sinpe: 0, credit: 0, transfer: 0, other: 0,
    };
    for (const inv of vivas) {
      const pays = Array.isArray(inv.payments) && inv.payments.length ? inv.payments : null;
      const sumar = (m: string, a: number) => {
        const k = m === 'bank_transfer' || m === 'transferencia' ? 'transfer' : m;
        if (Object.prototype.hasOwnProperty.call(porMetodo, k)) porMetodo[k] += a;
        else porMetodo.other += a;
      };
      if (pays) for (const p of pays) sumar(String(p.method ?? ''), Number(p.amount || 0));
      else sumar(String(inv.payment_method ?? ''), Number(inv.total || 0));
    }

    const { data: movs } = await db.from('cash_movements')
      .select('type, amount, description')
      .eq('cash_session_id', id).neq('type', 'sale');
    const movimientos = ((movs ?? []) as any[])
      .filter(m => ['income', 'expense', 'cash_in', 'cash_out'].includes(String(m.type)))
      .map(m => ({
        type: (m.type === 'income' || m.type === 'cash_in') ? 'in' as const : 'out' as const,
        amount: Math.abs(Number(m.amount || 0)),
        reason: m.description ?? '',
      }));
    const entradas = movimientos.filter(m => m.type === 'in').reduce((t, m) => t + m.amount, 0);
    const salidas = movimientos.filter(m => m.type === 'out').reduce((t, m) => t + m.amount, 0);

    /* Los abonos del turno: de apartados y de cuentas por cobrar. Son plata
       que entró al cajón sin una venta detrás, así que sin ellos el esperado
       sale corto justo por lo abonado. */
    const abonos: Array<{ tipo: 'apartado' | 'credito'; numero: string | null; cliente: string | null; method: string; amount: number }> = [];
    try {
      const { data } = await db.from('reservation_payments')
        .select('amount, method, reservation:reservations(number, customer_name)')
        .eq('tenant_id', tenantId).eq('cash_session_id', id);
      for (const p of ((data ?? []) as any[])) {
        abonos.push({
          tipo: 'apartado', numero: p.reservation?.number ?? null,
          cliente: p.reservation?.customer_name ?? null,
          method: String(p.method ?? 'cash'), amount: Number(p.amount || 0),
        });
      }
    } catch { /* sin apartados */ }
    try {
      let r: any = await db.from('accounts_receivable_payments')
        .select('amount, method, voided_at, receivable:accounts_receivable(customer_name, invoice_number)')
        .eq('tenant_id', tenantId).eq('cash_session_id', id);
      if (r.error && /voided_at/.test(r.error.message ?? '')) {
        r = await db.from('accounts_receivable_payments')
          .select('amount, method, receivable:accounts_receivable(customer_name, invoice_number)')
          .eq('tenant_id', tenantId).eq('cash_session_id', id);
      }
      for (const p of ((r.data ?? []) as any[])) {
        if (p.voided_at) continue;   // un abono anulado no es plata del turno
        abonos.push({
          tipo: 'credito', numero: p.receivable?.invoice_number ?? null,
          cliente: p.receivable?.customer_name ?? null,
          method: String(p.method ?? 'cash'), amount: Number(p.amount || 0),
        });
      }
    } catch { /* sin cuentas por cobrar */ }

    for (const a of abonos) {
      const k = a.method === 'bank_transfer' ? 'transfer' : a.method;
      if (Object.prototype.hasOwnProperty.call(porMetodo, k)) porMetodo[k] += a.amount;
      else porMetodo.other += a.amount;
    }
    const porMedio: Record<string, { method: string; amount: number; count: number }> = {};
    for (const a of abonos) {
      porMedio[a.method] ??= { method: a.method, amount: 0, count: 0 };
      porMedio[a.method].amount += a.amount;
      porMedio[a.method].count += 1;
    }

    let cajero = 'Sin vendedor';
    if (ses.user_id) {
      const { data: u } = await db.from('users')
        .select('ticket_alias, full_name, email').eq('id', ses.user_id).maybeSingle();
      cajero = (u as any)?.ticket_alias || (u as any)?.full_name
        || String((u as any)?.email ?? '').split('@')[0] || 'Vendedor';
    }

    /**
     * EL DESGLOSE QUE SÍ ESTABA GUARDADO.
     *
     * El cierre viene escribiendo en `notes` una línea «Desglose: {…}» con lo
     * que el cajero contó por método, el esperado y la diferencia, desde mucho
     * antes de la columna `cierre_detalle`. Estaba ahí todo el tiempo: el
     * rearmado lo ignoraba y ponía ceros, así que el reimpreso de una caja
     * vieja salía sin arqueo por método aunque el dato existiera.
     *
     * Lo que NO está es el conteo por denominación (cuántos billetes de cada
     * uno): eso vive solo en `cierre_detalle`, y de un cierre viejo no se puede
     * recuperar. Esa sigue siendo la única parte que el papel declara perdida.
     */
    const desglose = desgloseGuardado(ses.notes);
    /** La nota que de verdad escribió el cajero, sin el JSON del desglose. */
    const notaHumana = (() => {
      const txt = String(ses.notes ?? '');
      const i = txt.indexOf('Desglose:');
      const limpio = (i < 0 ? txt : txt.slice(0, i)).trim();
      return limpio.length > 0 ? limpio : null;
    })();

    /**
     * EL ESPERADO, con el mismo criterio del cierre.
     *
     * Decía `fondo + efectivo + entradas − salidas`, pero lo compara contra
     * `closing_amount`, que es TODO lo contado —efectivo, tarjeta y SINPE
     * juntos—. Un turno con ₡125.800 de SINPE reimprimía un SOBRANTE de
     * ₡17.800 donde el original decía un FALTANTE de ₡116.000: el reimpreso
     * contradecía al papel que estaba reemplazando, que es la peor forma de
     * fallar que tiene un arqueo.
     *
     * Si el desglose guardado trae su esperado, manda ese: una reimpresión es
     * una COPIA del arqueo que se hizo, no un recálculo de hoy.
     */
    const esperadoCalc = Number(ses.opening_amount || 0)
      + porMetodo.cash + porMetodo.card + porMetodo.sinpe + entradas - salidas;
    const esperado = Number.isFinite(Number(desglose?.expectedTotal))
      ? Number(desglose.expectedTotal) : esperadoCalc;
    const contado = Number(ses.closing_amount ?? 0);
    const contadoPorMetodo = {
      cash: Number(desglose?.counted?.cash ?? 0),
      card: Number(desglose?.counted?.card ?? 0),
      sinpe: Number(desglose?.counted?.sinpe ?? 0),
    };
    /** ¿Se pudo recuperar lo contado por método, o va en ceros? */
    const conteoRecuperado = !!desglose?.counted;

    return {
      reconstruido: true,
      detalle: {
        session_id: id,
        opened_at: ses.opening_date,
        closed_at: ses.closing_date,
        cashier_name: cajero,
        opening_amount: Number(ses.opening_amount || 0),
        system_cash: porMetodo.cash, system_card: porMetodo.card, system_sinpe: porMetodo.sinpe,
        system_credit: porMetodo.credit, system_transfer: porMetodo.transfer, system_other: porMetodo.other,
        /* Lo contado por método, recuperado del desglose guardado. Si esa
           caja no lo tiene, van en 0 y el papel lo dice: inventar el reparto
           sería escribir un arqueo que nadie hizo. */
        cash_total: contadoPorMetodo.cash,
        card_total: contadoPorMetodo.card,
        sinpe_total: contadoPorMetodo.sinpe,
        conteo_recuperado: conteoRecuperado,
        closing_amount: contado,
        expected_amount: esperado,
        difference: Number.isFinite(Number(desglose?.difference))
          ? Number(desglose.difference) : contado - esperado,
        non_countable_sales: porMetodo.credit + porMetodo.transfer + porMetodo.other,
        invoices_count: vivas.length,
        invoices_total: vivas.reduce((t, i) => t + Number(i.total || 0), 0),
        voids_count: anuladas.length,
        voids_total: anuladas.reduce((t, i) => t + Number(i.total || 0), 0),
        voids: anuladas.map(i => ({
          numero: i.invoice_number ?? null,
          cliente: i.customer_name ?? null,
          amount: Number(i.total || 0),
          motivo: i.void_reason ?? null,
        })),
        /* Venta por venta, en orden. Es con lo que se cuadra un arqueo que no
           cuadra, y el rearmado no lo traía: el reimpreso salía con los totales
           y sin nada que revisar. */
        sales: vivas
          .map(i => ({
            number: String(i.invoice_number ?? ''),
            time: String(i.issued_at ?? ''),
            method: String(i.payment_method ?? ''),
            total: Number(i.total ?? 0),
            kind: String(i.document_type ?? ''),
            cliente: String(i.customer_name ?? ''),
          }))
          .sort((x, y) => x.time.localeCompare(y.time)),
        reservations_total: abonos.reduce((t, a) => t + a.amount, 0),
        reservations_count: abonos.length,
        reservations_by_method: Object.values(porMedio).sort((x, y) => y.amount - x.amount),
        reservations: abonos,
        cash_movements: movimientos,
        opening_usd: Number(ses.opening_usd ?? 0),
        closing_usd: Number(ses.closing_usd ?? 0),
        // La nota del cajero, sin el JSON del desglose: el papel imprime esto
        // tal cual, y un volcado de JSON en el tiquete no lo lee nadie.
        notes: notaHumana,
      },
    };}
