/**
 * EL QUE SACA LAS FACTURAS PROGRAMADAS.
 *
 * Las reglas de CUÁNDO están en `facturasProgramadas.ts`, que es lógica pura y
 * se prueba sola. Acá está el QUÉ: crear la venta, emitirla si corresponde, y
 * anotar lo que pasó.
 *
 * ── Sirve con y sin facturación electrónica ───────────────────────────────
 *
 * Nació atada a Hacienda: los únicos comprobantes que sabía sacar eran la
 * factura y el tiquete ELECTRÓNICOS. Pero el 98% de las ventas del sistema son
 * tiquetes corrientes, y un alquiler que se cobra todos los meses es lo mismo
 * tenga el negocio facturación electrónica o no. Ahora el tipo `ticket` saca
 * una venta normal: queda registrada, aparece en los reportes y, si es a
 * crédito, entra a cuentas por cobrar. Lo único que no hace es ir a Hacienda,
 * porque no tiene que ir.
 *
 * ── Lo que protege de la peor falla ────────────────────────────────────────
 *
 * La peor falla de algo que trabaja solo no es que no funcione: es que
 * funcione DOS VECES. Dos facturas del mismo mes al mismo cliente se arreglan
 * con una nota de crédito y una llamada incómoda.
 *
 * Por eso la vuelta ARRANCA reservando el renglón `(programación, fecha)` en
 * `recurring_invoice_runs`, que tiene un índice único. Si otro proceso ya la
 * reservó —dos instancias del servidor, un reintento del programador, alguien
 * tocando «correr ahora» mientras el cron corre— el insert falla y esta vuelta
 * no emite nada. La carrera se impide en la base, que es el único lugar donde
 * se puede impedir de verdad.
 *
 * Si después de reservar la factura no se puede crear, el renglón pasa a
 * 'error', que libera la fecha: el problema se arregla y se vuelve a intentar.
 */
import { db } from '../db/client.js';
import { queHacerHoy, siguienteFecha, type Frecuencia, type ProgramacionParaCorrer } from './facturasProgramadas.js';
import { nextInvoiceNumber } from '../routes/invoices.js';
import { emitInvoiceCore } from '../routes/hacienda.js';
import { descontarVenta } from './ventaStock.js';
import { createReceivable } from '../routes/accountsReceivable.js';

/** Día de Costa Rica, que es el calendario con el que factura el negocio. */
export const diaCR = (d: Date = new Date()) =>
  d.toLocaleDateString('en-CA', { timeZone: 'America/Costa_Rica' });

/** Hora de pared de Costa Rica, como la escribe el POS (sin zona). */
const relojCR = () => new Date(Date.now() - 6 * 3600 * 1000).toISOString().replace('Z', '');

const r2 = (n: number) => Math.round(Number(n || 0) * 100) / 100;
const money = (n: number) => `₡${Math.round(Number(n) || 0).toLocaleString('es-CR')}`;

/** Los comprobantes que van a Hacienda. El resto es una venta corriente. */
export const ELECTRONICOS = new Set([
  'factura_electronica', 'tiquete_electronico', 'factura_compra', 'factura_exportacion',
]);

export interface ResultadoVuelta {
  programacion_id: string;
  nombre: string;
  resultado: 'emitida' | 'creada' | 'error' | 'omitida' | 'terminada' | 'revisar';
  detalle: string;
  invoice_id?: string | null;
  invoice_number?: string | null;
}

/**
 * Un contexto mínimo para `emitInvoiceCore`, que fue escrito para una ruta.
 *
 * Solo usa `c` para contestar (`ok`/`fail` llaman a `c.json`) y para leer la
 * terminal del header. Acá no hay request: la terminal es la configurada del
 * negocio, y la respuesta se lee en vez de devolverse.
 */
function contextoDeCron() {
  return {
    json: (body: any, status?: number) => ({
      __body: body, __status: status ?? 200,
      json: async () => body, status: status ?? 200,
    }),
    req: { header: () => undefined, query: () => undefined },
    get: () => undefined,
  } as any;
}

/** Lee lo que devolvió `emitInvoiceCore` sin importar por qué camino salió. */
async function leerRespuesta(res: any): Promise<{ ok: boolean; error: string | null; clave: string | null }> {
  try {
    const cuerpo = res?.__body ?? (typeof res?.json === 'function' ? await res.json() : res);
    const err = cuerpo?.error ?? null;
    return {
      ok: !err,
      error: err ? String(err) : null,
      clave: cuerpo?.data?.clave ?? null,
    };
  } catch {
    return { ok: false, error: 'No se pudo leer la respuesta de la emisión', clave: null };
  }
}

/**
 * Corre UNA programación.
 *
 * `forzar` es para el botón «Correr ahora»: salta la comprobación de fecha
 * —alguien está pidiendo esta factura a propósito— pero NO salta la reserva,
 * así que sigue siendo imposible sacar dos del mismo día.
 */
export async function correrUna(
  p: any, opts: { forzar?: boolean; usuario?: string | null; hoy?: string } = {},
): Promise<ResultadoVuelta> {
  const hoy = opts.hoy ?? diaCR();
  const base = { programacion_id: p.id, nombre: p.name ?? 'Programación' };

  const decision = opts.forzar
    ? { accion: 'emitir' as const, proxima: siguienteFecha(p.frequency as Frecuencia, String(p.next_run).slice(0, 10), p.day_of_month), ultima: false }
    : queHacerHoy(p as ProgramacionParaCorrer, hoy);

  if (decision.accion === 'esperar') {
    return { ...base, resultado: 'omitida', detalle: decision.porque };
  }
  if (decision.accion === 'terminar') {
    await db.from('recurring_invoices')
      .update({ status: 'ended', last_result: decision.porque, updated_at: new Date().toISOString() })
      .eq('id', p.id);
    return { ...base, resultado: 'terminada', detalle: decision.porque };
  }
  if (decision.accion === 'revisar') {
    await db.from('recurring_invoices')
      .update({ status: 'review', last_result: decision.porque, updated_at: new Date().toISOString() })
      .eq('id', p.id);
    return { ...base, resultado: 'revisar', detalle: decision.porque };
  }

  /* ── 1) Reservar la fecha. Si ya está, otro la sacó: no se emite nada. ── */
  const fechaDeHoy = opts.forzar ? hoy : String(p.next_run).slice(0, 10);
  const { data: reserva, error: errReserva } = await db.from('recurring_invoice_runs').insert({
    recurring_id: p.id, tenant_id: p.tenant_id, ran_on: fechaDeHoy,
    result: 'creada', detail: 'Reservada, creando la factura…',
    ran_by: opts.usuario ?? null,
  }).select('id').single();
  if (errReserva) {
    const yaEstaba = /duplicate|unique/i.test(errReserva.message ?? '');
    return {
      ...base, resultado: yaEstaba ? 'omitida' : 'error',
      detalle: yaEstaba
        ? `Ya salió la factura del ${fechaDeHoy}: no se emite dos veces la misma.`
        : `No se pudo reservar la vuelta: ${errReserva.message}`,
    };
  }
  const runId = (reserva as any).id as string;
  const fallar = async (detalle: string): Promise<ResultadoVuelta> => {
    /* 'error' libera la fecha: el problema se arregla y se vuelve a intentar. */
    await db.from('recurring_invoice_runs').update({ result: 'error', detail: detalle.slice(0, 500) }).eq('id', runId);
    await db.from('recurring_invoices').update({
      last_result: detalle.slice(0, 300), updated_at: new Date().toISOString(),
    }).eq('id', p.id);
    return { ...base, resultado: 'error', detalle };
  };

  /* ── 2) La factura ──────────────────────────────────────────────────────── */
  const lineas: any[] = Array.isArray(p.items) ? p.items : [];
  if (lineas.length === 0) return await fallar('La programación no tiene líneas: no hay nada que facturar.');

  const netoDe = (l: any) => {
    const bruto = r2((Number(l.quantity) || 0) * (Number(l.unit_price) || 0));
    const pct = Math.min(100, Math.max(0, Number(l.discount_percent) || 0));
    return r2(bruto - bruto * (pct / 100));
  };
  const subtotal = r2(lineas.reduce((s, l) => s + netoDe(l), 0));
  const taxAmount = r2(lineas.reduce((s, l) => s + r2(netoDe(l) * (Number(l.iva_rate ?? 0) / 100)), 0));
  const total = r2(subtotal + taxAmount);
  const discountTotal = r2(lineas.reduce(
    (s, l) => s + ((Number(l.quantity) || 0) * (Number(l.unit_price) || 0) - netoDe(l)), 0));
  if (!(total > 0)) return await fallar('El total de la programación es ₡0: no se puede emitir un comprobante en cero.');

  let numero = await nextInvoiceNumber(p.tenant_id);
  let inv: any = null, invErr: any = null;
  for (let intento = 0; intento < 8; intento++) {
    const res = await db.from('invoices').insert({
      tenant_id: p.tenant_id,
      invoice_number: numero,
      customer_id: p.customer_id ?? null,
      customer_name: p.customer_name ?? null,
      subtotal, discount_amount: Math.max(0, discountTotal), tax_amount: taxAmount, total,
      payment_method: p.payment_method ?? 'credit',
      status: 'completed',
      document_type: p.document_type ?? 'factura_electronica',
      /* De dónde salió, escrito en la factura: quien la vea en la lista tiene
         que poder saber que no la hizo una persona. */
      notes: [p.notes, `Factura programada: ${p.name}`].filter(Boolean).join(' · ').slice(0, 500),
      issued_at: relojCR(),
      /* NO entra a ninguna caja: no hay turno abierto a las 3 de la mañana, y
         meterla en el de alguien le descuadraría el arqueo. */
      cash_session_id: null,
      currency: 'CRC',
    }).select().single();
    if (!res.error) { inv = res.data; break; }
    invErr = res.error;
    if (!(String(invErr?.code) === '23505' || /duplicate/i.test(invErr?.message ?? ''))) break;
    numero = await nextInvoiceNumber(p.tenant_id, intento + 1);
  }
  if (!inv) return await fallar(`No se pudo crear la factura: ${invErr?.message ?? 'error desconocido'}`);

  const filas = lineas.map((l: any) => ({
    invoice_id: inv.id, product_id: l.product_id ?? null,
    product_name: l.name ?? 'Servicio',
    quantity: Number(l.quantity) || 0,
    unit_price: Number(l.unit_price) || 0,
    discount_percent: Math.min(100, Math.max(0, Number(l.discount_percent) || 0)),
    discount_amount: r2((Number(l.quantity) || 0) * (Number(l.unit_price) || 0) - netoDe(l)),
    subtotal: netoDe(l),
  }));
  let { error: errItems } = await db.from('invoice_items').insert(filas);
  if (errItems && /product_name/i.test(errItems.message)) {
    ({ error: errItems } = await db.from('invoice_items')
      .insert(filas.map(({ product_name, ...r }: any) => r)));
  }
  if (errItems) {
    /* Igual que en el POS electrónico: una factura sin detalle no se puede
       re-emitir ni reimprimir, así que se deshace entera. */
    await db.from('invoice_items').delete().eq('invoice_id', inv.id);
    await db.from('invoices').delete().eq('id', inv.id).eq('tenant_id', p.tenant_id);
    return await fallar(`No se pudieron guardar las líneas: ${errItems.message}. La factura se deshizo.`);
  }

  /* Existencias: solo si la programación lo pide. Una cuota de servicio o un
     alquiler no mueven inventario, y descontar algo que no se entregó deja el
     conteo del mes sin cuadrar. */
  if (p.discount_stock) {
    try {
      const paraStock = filas.filter(f => f.product_id)
        .map(f => ({ product_id: f.product_id as string, quantity: Number(f.quantity) }));
      if (paraStock.length) await descontarVenta(p.tenant_id, inv.id, paraStock);
    } catch (e: any) {
      console.warn('[programadas] no se pudo descontar el inventario:', e?.message);
    }
  }

  /* ── 3) Cuenta por cobrar, si la venta es a crédito ────────────────────── */
  /**
   * Sin esto, una programación de alquiler a crédito no aparecía en «cuánto me
   * deben»: la factura existía y el saldo no, así que el cobro quedaba en la
   * cabeza de alguien. Un fallo acá no tumba la venta —el comprobante ya
   * existe— pero sí queda dicho en el resultado, porque una cuenta por cobrar
   * que falta es plata que nadie va a ir a cobrar.
   */
  let avisoCxC = '';
  if (String(p.payment_method ?? '') === 'credit') {
    try {
      const dias = Number(p.credit_days) > 0 ? Number(p.credit_days) : 30;
      await createReceivable(p.tenant_id, {
        customer_id: p.customer_id ?? null, customer_name: p.customer_name ?? null,
        invoice_id: inv.id, invoice_number: inv.invoice_number,
        total_amount: total,
        due_date: new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10),
        source: 'manual', notes: `Factura programada: ${p.name}`,
      });
    } catch (e: any) {
      avisoCxC = ` OJO: no se pudo crear la cuenta por cobrar (${e?.message ?? 'error'}), `
        + 'así que este saldo no aparece en lo que te deben.';
      console.warn('[programadas] cuenta por cobrar:', e?.message);
    }
  }

  /* ── 4) Emitir, si corresponde ─────────────────────────────────────────── */
  const esElectronico = ELECTRONICOS.has(String(p.document_type ?? ''));
  let resultado: 'emitida' | 'creada' = 'creada';
  /**
   * Un tiquete corriente NO va a Hacienda, y decirlo así —en vez de «no se
   * envió»— evita que alguien lo lea como un fallo y se ponga a buscar qué
   * pasó. No se envía porque no tiene que enviarse.
   */
  let detalle = esElectronico
    ? `Factura ${inv.invoice_number} creada. No se envió a Hacienda: la programación está en «revisar antes de enviar».`
    : `Venta ${inv.invoice_number} registrada por ${money(total)}. Es un tiquete corriente: no va a Hacienda.`;
  if (esElectronico && p.auto_emit) {
    const res = await emitInvoiceCore(contextoDeCron(), p.tenant_id, inv.id, {});
    const leido = await leerRespuesta(res);
    if (leido.ok) {
      resultado = 'emitida';
      detalle = `Factura ${inv.invoice_number} emitida${leido.clave ? ` · ${leido.clave}` : ''}.`;
    } else {
      /**
       * La factura EXISTE y la emisión falló. No se deshace: el consecutivo ya
       * se consumió y Hacienda rechaza los saltos de numeración. Queda creada,
       * con el motivo, para reintentarla desde la bitácora de FE —que es
       * exactamente el camino que ya existe para una emisión fallida.
       */
      resultado = 'creada';
      detalle = `Factura ${inv.invoice_number} creada, pero NO se pudo emitir: ${leido.error}. `
        + 'Queda lista para reintentar desde FE → Facturas.';
    }
  }

  detalle += avisoCxC;

  /* ── 5) Avanzar la fecha y anotar ──────────────────────────────────────── */
  const proxima = decision.proxima;
  const terminada = decision.ultima;
  await db.from('recurring_invoice_runs').update({
    invoice_id: inv.id, invoice_number: inv.invoice_number,
    result: resultado, detail: detalle.slice(0, 500),
  }).eq('id', runId);
  await db.from('recurring_invoices').update({
    next_run: proxima,
    last_run: fechaDeHoy,
    runs_done: (Number(p.runs_done) || 0) + 1,
    status: terminada ? 'ended' : p.status,
    last_result: detalle.slice(0, 300),
    updated_at: new Date().toISOString(),
  }).eq('id', p.id);

  return {
    ...base, resultado, detalle,
    invoice_id: inv.id, invoice_number: inv.invoice_number,
  };
}

/**
 * Corre TODAS las que les toca, de todos los negocios. Esto es lo que llama el
 * cron.
 *
 * Una por una y en serie, no en paralelo: cada una reserva un consecutivo y
 * habla con Hacienda, y veinte emisiones simultáneas es la forma de descubrir
 * que el proveedor tiene un límite de llamadas justo el día que importa.
 */
export async function correrProgramadas(opts: { hoy?: string; limite?: number } = {}) {
  const hoy = opts.hoy ?? diaCR();
  const limite = Math.min(500, Math.max(1, opts.limite ?? 200));

  const { data, error } = await db.from('recurring_invoices')
    .select('*').eq('status', 'active').lte('next_run', hoy)
    .order('next_run', { ascending: true }).limit(limite);
  if (error) {
    if (/recurring_invoices/.test(error.message ?? '')) {
      return { ok: false, pendientes: 0, resultados: [], aviso: 'Falta correr la migración 157.' };
    }
    throw new Error(error.message);
  }

  const resultados: ResultadoVuelta[] = [];
  for (const p of (data ?? []) as any[]) {
    try {
      resultados.push(await correrUna(p, { hoy }));
    } catch (e: any) {
      resultados.push({
        programacion_id: p.id, nombre: p.name ?? 'Programación',
        resultado: 'error', detalle: e?.message ?? 'Error inesperado',
      });
    }
  }
  return {
    ok: true,
    pendientes: (data ?? []).length,
    emitidas: resultados.filter(r => r.resultado === 'emitida').length,
    creadas: resultados.filter(r => r.resultado === 'creada').length,
    errores: resultados.filter(r => r.resultado === 'error').length,
    resultados,
  };
}
