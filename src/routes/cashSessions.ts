import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';
import { endOfDay } from '../utils/dateRange.js';
import { armarCierre, diferenciaGuardada } from '../services/cierreArmado.js';

const cashSessions = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

// Schema matches actual DB: opening_amount, status='open'/'closed'
const OpenSchema  = z.object({
  opening_amount: z.number().nonnegative(),
  opening_usd: z.number().nonnegative().optional(),   // dólares contados en apertura
  notes: z.string().optional().nullable(),
  /**
   * LA MÁQUINA que abre la caja.
   *
   * Una caja es una gaveta con plata, no una persona: lo que la identifica es
   * el equipo que la opera (el mismo número de terminal del consecutivo de
   * Hacienda). Cuando llega, la caja es de la MÁQUINA: cualquier cajero que
   * entre en ese equipo sigue la caja que está abierta, y dos equipos tienen
   * dos cajas aunque los atienda la misma persona.
   *
   * Si no llega, todo se comporta como antes: una caja por usuario.
   */
  terminal: z.number().int().min(1).max(99999).optional().nullable(),
  caja_nombre: z.string().max(60).optional().nullable(),
});
const CloseSchema = z.object({
  closing_amount:  z.number().nonnegative().optional(),
  closing_balance: z.number().nonnegative().optional(), // alias for backward compat
  closing_usd: z.number().nonnegative().optional(),     // dólares contados en cierre
  notes: z.string().optional().nullable(),
  /**
   * Cuándo se cerró DE VERDAD.
   *
   * Un cierre hecho sin conexión sube horas después. Sellarlo con la hora de la
   * subida deja el arqueo diciendo que la caja se cerró a las diez de la mañana
   * del día siguiente, y el cuadre contra las ventas del día deja de tener
   * sentido.
   */
  closed_at: z.string().optional().nullable(),
  /**
   * EL DETALLE DEL CIERRE, tal como se imprimió.
   *
   * Lo manda la pantalla del cierre: el mismo objeto que va a la impresora
   * (conteo por denominación, contado por método, abonos del turno,
   * movimientos del fondo, ventas a crédito). Sin esto, del arqueo quedaba
   * solo el monto: si el tiquete se perdía, ese turno no se podía volver a
   * sacar nunca. Con esto se reimprime idéntico desde Reportes.
   */
  cierre_detalle: z.any().optional().nullable(),
}).transform(d => ({
  ...d,
  closing_amount: d.closing_amount ?? d.closing_balance ?? 0,
}));

cashSessions.get('/', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const from = c.req.query('from');
    const to   = c.req.query('to');

    let query = db.from('cash_sessions').select('*').eq('tenant_id', tenantId)
      .order('opening_date', { ascending: false });
    if (from) query = query.gte('opening_date', from);
    if (to)   query = query.lte('opening_date', to);

    const { data, error } = await query;
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

cashSessions.get('/active', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId   = c.get('userId');
    /**
     * ¿CUÁL ES LA CAJA ABIERTA ACÁ?
     *
     * Con `?terminal=N` la respuesta es la de ESA MÁQUINA, sin importar quién
     * la abrió: así el relevo de turno sigue la misma gaveta en vez de abrir
     * otra encima, y la caja de la barra no se le aparece al de la entrada.
     *
     * Sin el parámetro manda la caja del negocio: la abierta del tenant, la
     * haya abierto quien la haya abierto. Solo cuelga del USUARIO donde el
     * negocio declaró varias cajas o pidió una caja por cajero.
     */
    const term = Number(c.req.query('terminal'));
    let porMaquina = Number.isFinite(term) && term >= 1;

    /* La abierta es la del NEGOCIO y no la de quien pregunta: el que entra a
       relevar ve la gaveta que está abierta, aunque la haya abierto otro y
       desde otro equipo. */
    const unica = porMaquina ? null : await cajaDelNegocio(tenantId);

    let q = db.from('cash_sessions').select('*')
      .eq('tenant_id', tenantId).eq('status', 'open');
    if (porMaquina) q = q.eq('terminal', term);
    else if (!unica) q = q.eq('user_id', userId);
    if (unica) porMaquina = true;   // para la adopción de más abajo

    const { data, error } = await q
      .order('opening_date', { ascending: false }).limit(1).maybeSingle();
    if (error) throw new Error(error.message);

    /* Una máquina recién configurada puede tener su caja abierta de ANTES, sin
       terminal anotada. Se adopta la del usuario para no obligarlo a cerrar a
       ciegas una caja que el POS ya no encuentra. */
    if (!data && porMaquina) {
      /* Con una sola caja se adopta la de CUALQUIERA: las cajas abiertas de
         antes de declararla no tienen terminal anotada, y si solo se mirara la
         del que pregunta, la que dejó abierta un compañero quedaría invisible
         —y por lo tanto imposible de cerrar— para todos los demás. */
      let qVieja = db.from('cash_sessions').select('*')
        .eq('tenant_id', tenantId).eq('status', 'open').is('terminal', null);
      if (!unica) qVieja = qVieja.eq('user_id', userId);
      const { data: suya } = await qVieja
        .order('opening_date', { ascending: false }).limit(1).maybeSingle();
      if (suya) return ok(c, suya);
    }
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * EL PIN DEL DUEÑO, COMPROBADO EN EL SERVIDOR.
 *
 * Va acá y no en la pantalla porque una comprobación de rol hecha en el
 * navegador la salta cualquiera con las herramientas de desarrollo, y lo que
 * estas trabas cuidan es la gaveta: la plata que entra y sale sin pasar por una
 * venta, y el arqueo con que se compara al final del turno.
 *
 * Quién autoriza: SOLO el dueño y el admin. El mesero y el cajero no, aunque
 * tengan PIN —lo tienen para identificarse en el punto de venta, que es otra
 * cosa—. Si lo pudiera autorizar el mismo turno que maneja la caja, el control
 * dejaría de comparar dos manos distintas.
 *
 * Devuelve quién autorizó, para que quede con nombre: una autorización sin
 * nombre no se le puede preguntar a nadie después.
 */
async function autorizaConPin(
  tenantId: string, pin: string, ajustes: any,
): Promise<{ ok: true; nombre: string } | { ok: false; motivo: string; estado: number }> {
  const limpio = String(pin ?? '').trim();
  if (!limpio) {
    return { ok: false, estado: 403, motivo: 'Este negocio pide el PIN del dueño o admin.' };
  }
  const { data: quien } = await db.from('users')
    .select('id, role, full_name, email')
    .eq('tenant_id', tenantId).eq('pos_pin', limpio).maybeSingle();
  const q: any = quien;
  if (q && ['owner', 'admin'].includes(String(q.role))) {
    return { ok: true, nombre: String(q.full_name || q.email || 'Autorizado') };
  }
  /* EL PIN VIEJO DE AJUSTES, también. No porque sea bueno —es uno solo para
     todo el negocio y no dice quién autorizó— sino porque la pantalla lo
     acepta: si acá no se aceptara, en los negocios que todavía lo usan el
     cajero vería «autorizado» y el servidor le diría que no. */
  const viejo = String(ajustes?.void_pin ?? ajustes?.voidPin ?? '').trim();
  if (viejo && limpio === viejo) return { ok: true, nombre: 'PIN del negocio' };
  /* El mismo mensaje para «no existe» y para «existe pero no autoriza»: decir
     cuál de las dos es le confirma a quien prueba PINes que acertó uno. */
  return { ok: false, estado: 401, motivo: 'PIN no autorizado' };
}

/** Los ajustes generales del negocio, para leer qué trabas pidió. */
async function ajustesGenerales(tenantId: string): Promise<any> {
  const { data } = await db.from('settings')
    .select('config').eq('tenant_id', tenantId).eq('type', 'general').maybeSingle();
  return (data as any)?.config ?? {};
}

/**
 * LA CAJA DEL NEGOCIO.
 *
 * Cuando hay varias cajas declaradas, cada equipo elige la suya y la gaveta
 * cuelga de la máquina. Cuando hay una sola —declarada o no—, no hay nada que
 * elegir: la caja del negocio es esa, y da igual desde qué equipo o con qué
 * usuario se abra.
 *
 * Esto importa porque el modo por omisión —sin cajas configuradas— cuelga la
 * caja del USUARIO, y entonces dos personas en el mismo mostrador abren dos
 * cajas sobre la misma gaveta. Las ventas se reparten entre las dos y ninguno
 * de los dos arqueos cuadra: lo contado está completo en la gaveta, pero el
 * sistema lo tiene partido. Pasó, con tres días de turnos encimados.
 *
 * Declarar una sola caja es, entonces, declarar que el negocio tiene una sola
 * gaveta: se abre una vez, la ve cualquiera y la cierra cualquiera.
 */
async function cajaDelNegocio(
  tenantId: string
): Promise<{ terminal: number | null; nombre: string | null } | null> {
  const { data } = await db.from('settings')
    .select('config').eq('tenant_id', tenantId).eq('type', 'cajas').maybeSingle();
  const lista = (data as any)?.config?.lista;

  /* UNA sola caja declarada: la del negocio es esa, con su número y su nombre. */
  if (Array.isArray(lista) && lista.length === 1) {
    const terminal = Math.floor(Number(lista[0]?.terminal) || 0);
    if (!(terminal >= 1)) return null;
    return { terminal, nombre: String(lista[0]?.nombre ?? `Caja ${terminal}`) };
  }

  /* VARIAS cajas declaradas: cada equipo opera la suya, la gaveta cuelga de la
     máquina y esto no aplica. */
  if (Array.isArray(lista) && lista.length > 1) return null;

  /**
   * NINGUNA caja declarada: la gaveta es UNA, la del mostrador.
   *
   * Es el caso de casi todos los negocios, que nunca entraron a configurar
   * cajas porque tienen una sola. Colgarle la caja al USUARIO ahí es inventar
   * una gaveta por persona: el cajero de la tarde releva al de la mañana, no
   * ve la caja abierta, abre la suya, y las ventas del día quedan partidas en
   * dos arqueos que ninguno cuadra. Y el que entra con otro usuario a cobrar
   * mientras el dueño tiene la caja abierta se encuentra con que no puede.
   *
   * El negocio que SÍ tiene una gaveta por cajero y no quiere declarar cajas
   * lo dice en Configuración → General, con «una caja por cajero».
   */
  const ajustes = await ajustesGenerales(tenantId);
  if (ajustes?.cajaPorCajero === true) return null;
  return { terminal: null, nombre: null };
}

cashSessions.post('/open', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const userId   = c.get('userId');
    const cuerpo   = await c.req.json();
    const parsed   = OpenSchema.safeParse(cuerpo);
    if (!parsed.success) return fail(c, parsed.error.message, 422);

    /**
     * ¿El negocio pide PIN para ABRIR la caja?
     *
     * Abrir la caja es declarar con cuánto efectivo arranca el turno, y ese
     * número es la base contra la que se compara todo al cerrar. Si lo pone
     * quien después maneja la gaveta, un faltante se tapa declarando de más al
     * abrir, y el cierre cuadra igual.
     */
    const ajustesApertura = await ajustesGenerales(tenantId);
    if (ajustesApertura.cashSessionPin === true) {
      const r = await autorizaConPin(tenantId, (cuerpo as any)?.pin, ajustesApertura);
      if (!r.ok) return fail(c, r.motivo, r.estado);
    }

    // Solo una caja abierta por GAVETA. Donde el negocio tiene una sola —lo
    // normal— eso es una por tenant; donde declaró varias cajas, una por
    // máquina; y donde pidió una caja por cajero, una por usuario.
    //
    // Se piden hasta 2 filas a propósito: con `maybeSingle()`, un usuario que ya
    // tuviera DOS cajas abiertas hacía que la consulta devolviera error y `data`
    // null — el guard pasaba y se abría una TERCERA. Así se acumulaban sesiones
    // fantasma: la caja "se cerraba sola" (el POS pasaba a ver otra) y después no
    // dejaba abrir.
    /* Con máquina, el candado es POR MÁQUINA: lo que no puede haber es dos
       cajas abiertas sobre la misma gaveta. Que el mismo cajero tenga una en
       la caja 1 y otra en la caja 2 es lo normal en un local con dos cajas. */
    /* Con una sola caja, la que se abre es esa aunque el equipo no la tenga
       elegida: así nadie abre una segunda sobre la misma gaveta por no haber
       configurado su máquina. */
    const unica = parsed.data.terminal ? null : await cajaDelNegocio(tenantId);
    const term = parsed.data.terminal ?? unica?.terminal ?? null;
    let qAbiertas = db.from('cash_sessions')
      .select('*').eq('tenant_id', tenantId).eq('status', 'open');
    /* El candado de la caja del negocio mira TODAS las abiertas, con terminal o
       sin ella y las haya abierto quien las haya abierto: lo que no puede haber
       es dos gavetas abiertas donde el negocio tiene una. */
    if (unica) { /* sin filtro: el negocio entero */ }
    else if (term) qAbiertas = qAbiertas.eq('terminal', term);
    else qAbiertas = qAbiertas.eq('user_id', userId);
    const { data: abiertas } = await qAbiertas
      .order('opening_date', { ascending: false }).limit(2);

    if ((abiertas ?? []).length > 0) {
      const actual: any = (abiertas ?? [])[0];
      if ((abiertas ?? []).length > 1) {
        console.warn(`[caja] ${term ? `la caja ${term}` : `el usuario ${userId}`} tiene ${(abiertas ?? []).length}+ cajas abiertas`);
      }
      // Se devuelve LA QUE YA ESTÁ para que el POS la adopte, en vez de dejar al
      // cajero trabado con "Ya tenés una caja abierta" sin poder hacer nada.
      return c.json({
        success: false,
        error: term
          ? `La ${actual.caja_nombre || `caja ${term}`} ya está abierta`
          /* Con la caja del negocio la pudo abrir otro: decirle «ya tenés una»
             al que nunca abrió ninguna lo manda a buscar algo que no existe. */
          : unica ? 'La caja del negocio ya está abierta'
          : 'Ya tenés una caja abierta',
        existing_session: actual,
        duplicates: (abiertas ?? []).length,
      }, 409);
    }

    const { data, error } = await db.from('cash_sessions').insert({
      tenant_id:      tenantId,
      user_id:        userId,
      opening_amount: parsed.data.opening_amount,
      opening_usd:    parsed.data.opening_usd ?? 0,
      opening_date:   new Date().toISOString(),
      status:         'open',
      notes:          parsed.data.notes,
      terminal:       term,
      /* El nombre va COPIADO: si le cambian el nombre a la caja, el arqueo de
         hace tres meses tiene que seguir diciendo cómo se llamaba. */
      caja_nombre:    parsed.data.caja_nombre?.trim() || unica?.nombre
        || (term ? `Caja ${term}` : null),
    }).select().single();
    /* Sin la migración 139 estas dos columnas no existen todavía. La caja tiene
       que poder abrirse igual: se reintenta sin ellas y se avisa en el log. */
    if (error && /terminal|caja_nombre/.test(error.message)) {
      console.warn('[caja] sin la migración 139: la caja se abre sin máquina');
      const reintento = await db.from('cash_sessions').insert({
        tenant_id: tenantId, user_id: userId,
        opening_amount: parsed.data.opening_amount,
        opening_usd: parsed.data.opening_usd ?? 0,
        opening_date: new Date().toISOString(),
        status: 'open', notes: parsed.data.notes,
      }).select().single();
      if (reintento.error) throw new Error(reintento.error.message);
      return ok(c, reintento.data, 201);
    }
    if (error) throw new Error(error.message);
    return ok(c, data, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /:id/invoices — ventas de una caja, resueltas del lado del SERVIDOR.
//
// El cierre pedía las facturas por `cash_session_id` desde el navegador, y si esa
// caja se abrió sin conexión (id local) o el enlace se rompió, no venía ninguna:
// el arqueo salía en 0 con la plata en el cajón. Acá, cuando la sesión no tiene
// facturas ligadas, se buscan las del PERÍODO de esa caja y del mismo cajero, y
// se avisa de dónde salieron para que la pantalla lo diga.

/**
 * EL COBRO DEL REPARTO, SACADO DE LAS LÍNEAS DE LA FACTURA.
 *
 * El domicilio se cobra como un artículo del catálogo («Entrega a domicilio»),
 * que es lo que lo hace funcionar con factura electrónica y lo que el cliente
 * ve en su tiquete. Por eso el monto no vive en una columna aparte: vive en la
 * línea, y acá se lee de ahí.
 *
 * Tener un total paralelo sería más cómodo de consultar y tarde o temprano
 * diría algo distinto que las líneas; cuando eso pasa, nadie sabe cuál de los
 * dos creer.
 *
 * Devuelve el monto cobrado de reparto por factura. Sin artículo configurado
 * en Ajustes → Delivery, devuelve vacío: no hay forma de saber qué línea es el
 * domicilio y adivinar sería peor.
 */
export async function repartoPorFactura(
  tenantId: string, invoiceIds: string[],
): Promise<Map<string, number>> {
  const salida = new Map<string, number>();
  if (invoiceIds.length === 0) return salida;
  try {
    const { data: cfg } = await db.from('settings').select('config')
      .eq('tenant_id', tenantId).eq('type', 'delivery').maybeSingle();
    const productoId = String((cfg as any)?.config?.reparto_producto_id ?? '').trim();
    if (!productoId) return salida;

    /* Por tandas: una caja de un día puede tener cientos de facturas y la
       consulta con todos los ids adentro se pasa del largo de una URL. */
    for (let i = 0; i < invoiceIds.length; i += 200) {
      const { data } = await db.from('invoice_items')
        .select('invoice_id, subtotal, quantity, unit_price')
        .eq('product_id', productoId).in('invoice_id', invoiceIds.slice(i, i + 200));
      for (const l of ((data ?? []) as any[])) {
        const monto = Number(l.subtotal ?? 0) || (Number(l.quantity ?? 0) * Number(l.unit_price ?? 0));
        salida.set(String(l.invoice_id), (salida.get(String(l.invoice_id)) ?? 0) + monto);
      }
    }
  } catch (e: any) {
    console.warn('[reparto] no se pudo leer el cobro de reparto:', e?.message);
  }
  return salida;
}

/** Le pega a cada factura cuánto cobró de reparto, para que el cierre lo separe. */
async function marcarReparto(tenantId: string, facturas: any[]) {
  const porFactura = await repartoPorFactura(tenantId, facturas.map(f => String(f.id)));
  for (const f of facturas) f.reparto = porFactura.get(String(f.id)) ?? 0;
}

cashSessions.get('/:id/invoices', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();

    const { data: sess } = await db.from('cash_sessions')
      .select('id, user_id, opening_date, closing_date, status')
      .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!sess) return fail(c, 'Caja no encontrada', 404);

    const { data: ligadas, error } = await db.from('invoices').select('*')
      .eq('tenant_id', tenantId).eq('cash_session_id', id)
      .order('issued_at', { ascending: false }).limit(2000);
    if (error) throw new Error(error.message);

    if ((ligadas ?? []).length > 0) {
      await marcarReparto(tenantId, ligadas as any[]);
      return ok(c, { invoices: ligadas, source: 'session', session_id: id });
    }

    /**
     * EL CIERRE ES POR SESIÓN, NO POR HORA.
     *
     * La ventana de tiempo existía porque hay ventas que llegan sin caja
     * —las offline, las de antes de que existiera el vínculo—. Pero usar la
     * hora para decidir qué entra al arqueo es frágil por diseño: depende de
     * dos relojes que no coinciden, del reloj de la tablet, y de los turnos
     * encimados de dos cajeros.
     *
     * Así que la ventana deja de ser el criterio y pasa a ser una REPARACIÓN:
     * las huérfanas que caen en el turno se le AMARRAN a la sesión, y después
     * el cierre se arma leyendo la sesión, como todo lo demás. Una venta que se
     * amarró hoy ya no depende de la hora nunca más, ni acá ni en el cierre del
     * día ni en el reporte.
     */

    /* Sin facturas ligadas: se busca por ventana de tiempo. Se excluye lo que ya
       pertenece a OTRA caja, para no contar dos veces la misma venta.

       Y LA VENTANA SE RECORTA al turno siguiente del MISMO cajero. Un cajero
       que cierra y vuelve a abrir —o que dejó una caja abierta por error— tiene
       dos ventanas encimadas; una factura que quedó sin amarrar (venta offline,
       o anterior al vínculo) caía en las dos y se contaba dos veces, una en
       cada cierre. La venta es del turno que estaba abierto cuando se hizo: el
       de la apertura más reciente antes de la factura. */
    /**
     * DOS RELOJES DISTINTOS, Y ACÁ SE PERDÍAN VENTAS ENTERAS.
     *
     * `cash_sessions.opening_date` se guarda en UTC con zona
     * (`2026-12-04T22:49:05+00:00`), pero `invoices.issued_at` se guarda en
     * RELOJ DE PARED de Costa Rica y sin zona (`2026-12-04T16:49:42`). Son el
     * mismo instante escrito de dos formas, y el servidor lee la fecha sin
     * zona como si fuera UTC: 16:49 le parece SEIS HORAS ANTES de las 22:49.
     *
     * Entonces esta ventana —«facturas entre que la caja abrió y cerró»—
     * dejaba fuera las primeras seis horas del turno. Un negocio que abre a la
     * una de la tarde y cierra a las tres de la mañana perdía del cierre todo
     * lo vendido hasta las siete de la noche: justo el caso que lo delató.
     *
     * Solo pegaba cuando las facturas no están amarradas por
     * `cash_session_id` —ventas offline, o de antes de que existiera el
     * vínculo—, que es precisamente cuando esta ventana es lo único que hay.
     *
     * Costa Rica es UTC−6 todo el año: se le restan seis horas al instante y
     * se manda sin zona, en el mismo reloj en que están escritas las ventas.
     */
    const aRelojDePared = (iso: string): string => {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return String(iso);
      return new Date(d.getTime() - 6 * 3600 * 1000).toISOString().replace(/\.\d+Z$/, '').replace('Z', '');
    };
    const desde = aRelojDePared((sess as any).opening_date);
    let hasta = aRelojDePared((sess as any).closing_date ?? new Date().toISOString());
    const dueno = (sess as any).user_id;
    if (dueno) {
      const { data: siguientes } = await db.from('cash_sessions')
        .select('id, opening_date')
        .eq('tenant_id', tenantId).eq('user_id', dueno)
        .neq('id', id)
        /* Acá sí va el instante en UTC: se compara `opening_date` con
           `opening_date`, los dos del mismo reloj. */
        .gt('opening_date', (sess as any).opening_date)
        .order('opening_date').limit(1);
      const corte = (siguientes ?? [])[0]?.opening_date;
      /* El corte viene de `cash_sessions` (UTC) y se compara con `hasta`, que
         ya está en reloj de pared: hay que pasarlo al mismo reloj o el recorte
         se adelanta seis horas y vuelve a dejar ventas afuera. */
      const corteReloj = corte ? aRelojDePared(String(corte)) : null;
      if (corteReloj && corteReloj < hasta) hasta = corteReloj;
    }
    let q = db.from('invoices').select('*')
      .eq('tenant_id', tenantId)
      .gte('issued_at', desde).lte('issued_at', hasta)
      .order('issued_at', { ascending: false }).limit(2000);
    const { data: delPeriodo } = await q;

    const candidatas = (delPeriodo ?? []).filter((i: any) => {
      if (i.cash_session_id && i.cash_session_id !== id) return false;
      const owner = (sess as any).user_id;
      if (owner && i.cashier_id && i.cashier_id !== owner) return false;
      return true;
    });

    /* Se les pone la caja: de acá en adelante son de esta sesión y el cierre
       las encuentra sin mirar el reloj. Si el amarre falla, el cierre sigue
       saliendo con lo que la ventana encontró —vale más un arqueo completo que
       un amarre perfecto—. */
    const porAmarrar = candidatas.filter((i: any) => !i.cash_session_id).map((i: any) => i.id);
    if (porAmarrar.length > 0) {
      for (let i = 0; i < porAmarrar.length; i += 100) {
        const tanda = porAmarrar.slice(i, i + 100);
        const { error: eAmarre } = await db.from('invoices')
          .update({ cash_session_id: id })
          .in('id', tanda).eq('tenant_id', tenantId).is('cash_session_id', null);
        if (eAmarre) { console.warn('[caja] no se pudieron amarrar ventas al turno:', eAmarre.message); break; }
      }
      for (const i of candidatas) if (!i.cash_session_id) i.cash_session_id = id;
    }

    await marcarReparto(tenantId, candidatas);
    return ok(c, {
      invoices: candidatas,
      source: candidatas.length > 0 ? 'window' : 'empty',
      session_id: id,
      window: { from: desde, to: hasta },
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * LAS ÚLTIMAS CAJAS CERRADAS, PARA PODER REIMPRIMIR SU CIERRE.
 *
 * GET /cerradas?limite=N
 *
 * El arqueo se reimprimía solo desde Reportes → Cajas, y al cajero —que es
 * quien pierde el papel— esa pantalla no se le abre: en un restaurante vive en
 * el mapa de mesas y nada más. Así que el cierre existía, estaba guardado, y
 * seguía sin poderse volver a sacar desde donde se necesita.
 *
 * Devuelve lo justo para escoger un turno de una lista —quién, cuándo, cuánto
 * y si quedó descuadrado—; el arqueo completo lo trae `/:id/cierre`. Se declara
 * ANTES de las rutas `/:id/...` porque `cerradas` también calzaría como un id.
 */
cashSessions.get('/cerradas', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const limite = Math.min(Math.max(Number(c.req.query('limite') ?? 20) || 20, 1), 60);

    const COLS = 'id, user_id, opening_date, closing_date, closing_amount, notes';
    const { data, error } = await db.from('cash_sessions')
      .select(COLS)
      .eq('tenant_id', tenantId).eq('status', 'closed')
      .order('closing_date', { ascending: false })
      .limit(limite);
    if (error) throw new Error(error.message);
    const filas = (data ?? []) as any[];

    // Nombre del cajero, igual que en el reporte: un turno sin nombre no se
    // puede escoger de una lista de cinco turnos del mismo día.
    const nombrePorUsuario = new Map<string, string>();
    const ids = [...new Set(filas.map(s => s.user_id).filter(Boolean))];
    if (ids.length) {
      const { data: us } = await db.from('users').select('id, full_name, email').in('id', ids as string[]);
      for (const u of (us ?? []) as any[]) nombrePorUsuario.set(u.id, u.full_name || u.email || '');
    }

    return ok(c, filas.map(s => ({
      id: s.id,
      cashier_name: nombrePorUsuario.get(s.user_id) ?? '',
      opened_at: s.opening_date,
      closed_at: s.closing_date,
      closing_amount: Number(s.closing_amount ?? 0),
      /* La diferencia sale de la nota del cierre (`desgloseGuardado`), que la
         tienen también las cajas viejas sin `cierre_detalle`. null = no se
         guardó; no es lo mismo que cero. */
      difference: diferenciaGuardada(s.notes),
    })));
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * EL CIERRE DE UNA CAJA, PARA REIMPRIMIRLO.
 *
 * GET /:id/cierre
 *
 * El armado vive en `services/cierreArmado`: lo comparte con el asistente, que
 * cuando alguien le pregunta por un faltante tiene que revisar el MISMO arqueo
 * que se imprimió.
 */
cashSessions.get('/:id/cierre', async (c) => {
  try {
    const armado = await armarCierre(c.get('tenantId'), c.req.param().id);
    if (armado.error) return fail(c, armado.error, armado.code);
    return ok(c, { detalle: armado.detalle, reconstruido: armado.reconstruido });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PATCH /:id/opening — corrige el FONDO de una caja que ya está abierta.
//
// Hace falta porque la caja puede haberse abierto sola en ₡0 (negocios con "no
// abrir caja") o porque el cajero se equivocó al contar el fondo. Sin esto, el
// arqueo del día entero arrastra un fondo que no es, y el cierre marca faltante
// o sobrante por una diferencia que nunca existió.
cashSessions.patch('/:id/opening', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({} as any));
    const monto = Number(body?.opening_amount);
    if (!Number.isFinite(monto) || monto < 0) return fail(c, 'Monto de apertura inválido', 422);

    const { data: sess } = await db.from('cash_sessions')
      .select('id, status, opening_amount, notes').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (!sess) return fail(c, 'Caja no encontrada', 404);
    if ((sess as any).status !== 'open') return fail(c, 'La caja ya está cerrada', 409);

    const anterior = Number((sess as any).opening_amount ?? 0);
    // Queda registro del cambio: un fondo que se corrige sin rastro es la forma
    // más fácil de tapar un faltante.
    const nota = [
      (sess as any).notes,
      `Fondo corregido: ₡${anterior.toLocaleString('es-CR')} → ₡${monto.toLocaleString('es-CR')} (${new Date().toISOString()})`,
    ].filter(Boolean).join(' | ');

    const { data, error } = await db.from('cash_sessions').update({
      opening_amount: monto,
      opening_usd: Number(body?.opening_usd ?? (sess as any).opening_usd ?? 0),
      notes: nota,
      updated_at: new Date().toISOString(),
    }).eq('id', id).eq('tenant_id', tenantId).select().single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

cashSessions.post('/:id/close', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id }   = c.req.param();
    const cuerpoCierre = await c.req.json();
    const parsed   = CloseSchema.safeParse(cuerpoCierre);
    if (!parsed.success) return fail(c, parsed.error.message, 422);

    /**
     * ¿El negocio pide PIN para CERRAR la caja?
     *
     * El cierre es el momento en que se declara lo contado y se da el turno por
     * cuadrado. Es también donde un faltante se vuelve definitivo, así que es
     * justo donde hace falta una segunda mano.
     */
    const ajustesCierre = await ajustesGenerales(tenantId);
    if (ajustesCierre.cashSessionPin === true) {
      const r = await autorizaConPin(tenantId, (cuerpoCierre as any)?.pin, ajustesCierre);
      if (!r.ok) return fail(c, r.motivo, r.estado);
    }

    // Cajas fantasma: si el usuario tenía más de una abierta, cerrar solo la
    // actual dejaba la vieja viva — y al rato el POS la mostraba como si la caja
    // se hubiera reabierto sola. Se cierran las demás con nota, sin montos.
    //
    // Con una sola caja la limpieza es del NEGOCIO, no del usuario:
    // ahí la gaveta es una, así que dos cajas abiertas son dos registros de la
    // misma gaveta aunque los haya abierto gente distinta. Es la única forma de
    // salir de un enredo ya hecho —dos turnos encimados— sin ir a la base: se
    // cuenta la gaveta una vez, se cierra, y lo demás se va con ella.
    try {
      const unicaCierre = await cajaDelNegocio(tenantId);
      const { data: sess } = await db.from('cash_sessions')
        .select('user_id').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
      const owner = (sess as any)?.user_id;
      if (owner || unicaCierre) {
        let qOtras = db.from('cash_sessions')
          .select('id').eq('tenant_id', tenantId).eq('status', 'open').neq('id', id);
        if (!unicaCierre) qOtras = qOtras.eq('user_id', owner);
        const { data: otras } = await qOtras;
        for (const o of (otras ?? []) as any[]) {
          /**
           * UNA CAJA CON VENTAS NO ES UN DUPLICADO.
           *
           * Esta limpieza existe para la sesión fantasma: la que se creó de más
           * y nadie usó. En producción hay cajas abiertas desde hace MESES con
           * cientos de facturas colgando —turnos reales que nunca se cerraron—,
           * y cerrarlas acá las dejaría cerradas sin arqueo, sin monto contado
           * y con una nota que dice que fueron un duplicado. El arqueo de ese
           * turno se perdería sin que nadie lo pidiera.
           *
           * Así que se cierra sola SOLO la que no facturó nada. La que tiene
           * ventas la cierra el dueño, contando lo que haya.
           */
          const { count } = await db.from('invoices')
            .select('id', { count: 'exact', head: true })
            .eq('cash_session_id', o.id);
          if ((count ?? 0) > 0) {
            console.warn(`[caja] la sesión ${o.id} quedó abierta con ${count} facturas: se deja para cerrar a mano`);
            continue;
          }
          await db.from('cash_sessions').update({
            status: 'closed',
            closing_date: new Date().toISOString(),
            notes: 'Cerrada automáticamente: quedó abierta sin ninguna venta',
            updated_at: new Date().toISOString(),
          }).eq('id', o.id).eq('tenant_id', tenantId);
          console.warn(`[caja] se cerró la sesión vacía ${o.id} del usuario ${owner}`);
        }
      }
    } catch (e: any) { console.warn('[caja] limpieza de duplicadas:', e?.message); }

    // Ya cerrada: NO se vuelve a cerrar.
    //
    // Un cierre encolado sin conexión puede subir dos veces (reintento tras una
    // respuesta perdida). Repetir el update pisaba el monto y la hora del cierre
    // bueno con los de la subida, y el arqueo original se perdía sin dejar
    // rastro. Se devuelve la sesión tal como quedó.
    {
      const { data: yaCerrada } = await db.from('cash_sessions')
        .select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
      if ((yaCerrada as any)?.status === 'closed') {
        return ok(c, { ...(yaCerrada as any), already_closed: true });
      }
    }

    const cambios: Record<string, any> = {
      closing_amount: parsed.data.closing_amount,
      closing_usd:    parsed.data.closing_usd ?? null,
      closing_date:   parsed.data.closed_at ?? new Date().toISOString(),
      status:         'closed',
      notes:          parsed.data.notes,
      updated_at:     new Date().toISOString(),
    };
    if (parsed.data.cierre_detalle) cambios.cierre_detalle = parsed.data.cierre_detalle;

    let res = await db.from('cash_sessions').update(cambios)
      .eq('id', id).eq('tenant_id', tenantId).select().single();
    /* `cierre_detalle` es de la migración 152: si no corrió, la caja se cierra
       igual (sin poder reimprimir el detalle después). Perder el detalle es
       molesto; no poder CERRAR la caja deja al negocio sin poder trabajar. */
    if (res.error && /cierre_detalle/.test(res.error.message ?? '')) {
      const { cierre_detalle: _d, ...resto } = cambios;
      res = await db.from('cash_sessions').update(resto)
        .eq('id', id).eq('tenant_id', tenantId).select().single();
    }
    if (res.error) throw new Error(res.error.message);
    return ok(c, res.data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /daily-summary?date=YYYY-MM-DD — CONSOLIDADO DEL DÍA.
//
// Junta TODOS los cierres del día natural (00:00 a 00:00, hora de Costa Rica) en
// un solo resumen. Un negocio puede abrir y cerrar caja varias veces —cambio de
// turno, dos cajeros, una caja que se cerró por error— y hasta ahora la única
// forma de saber cuánto vendió el día era sumar los tiquetes a mano.
//
// EL ARQUEO DEL DÍA NO SE REHACE: SE SUMAN LOS ARQUEOS QUE YA SE HICIERON.
//
// Rehacerlo acá —fondo + ventas vs. lo contado— daba números imposibles por dos
// razones, las dos vistas en producción:
//
//   1. El fondo se sumaba una vez POR CAJA. Tres turnos con el mismo ₡25.910 en
//      la gaveta imprimían «Fondos de apertura: ₡77.730». Esa plata no se
//      multiplicó: es la misma que pasa de un turno al siguiente, y así el
//      turno que cerró a mediodía seguía contándose en el cierre de la tarde.
//   2. No llevaba los gastos ni los abonos. Un día con ₡5.740 de salidas del
//      cajón salía marcado «FALTANTE ₡5.740» con la caja perfectamente cuadrada.
//
// El cierre de cada caja ya resolvió todo eso y lo guardó en `cierre_detalle`
// (`expected_amount`, `closing_amount`, `difference`), con sus gastos, abonos,
// apartados, anuladas y dólares. El día es la SUMA de esos veredictos. Es la
// misma regla de siempre: una sola función decide, los demás la leen.
cashSessions.get('/daily-summary', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    // Día en hora de CR: sin esto, cerrar a las 7pm caía en el día siguiente UTC.
    const date = c.req.query('date')
      || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Costa_Rica' });
    /**
     * EL DÍA, EN HORA DE COSTA RICA. Acá se perdían cierres enteros.
     *
     * `opening_date` se guarda en UTC (`…+00:00`) y la ventana se armaba sin
     * zona: `2026-12-04T00:00:00` a `T23:59:59`. Para una caja que abre a la
     * una de la tarde eso funciona por casualidad —13:00 CR son 19:00 UTC del
     * mismo día—, pero para la que abre de noche, no: a las 8 p. m. de Costa
     * Rica el reloj UTC ya marca las 2 de la mañana del día SIGUIENTE, así que
     * la caja quedaba guardada en otro día.
     *
     * Resultado: al cerrar a las 3 de la mañana y pedir el consolidado del día
     * en que se abrió, el servidor no encontraba esa caja y el tiquete salía
     * «no hay cierres para consolidar» —o peor, salía con la caja equivocada—.
     * Justo los negocios de noche, que son los que cierran de madrugada.
     *
     * Costa Rica es UTC−6 todo el año (no mueve el reloj), así que el día va
     * de las 06:00 UTC a las 05:59:59 UTC del siguiente. Sin librerías y sin
     * ambigüedad.
     */
    const finDelDia = new Date(`${date}T06:00:00.000Z`);
    finDelDia.setUTCDate(finDelDia.getUTCDate() + 1);
    const from = `${date}T06:00:00.000Z`;
    const to = new Date(finDelDia.getTime() - 1).toISOString();

    let sel = 'id, opening_amount, closing_amount, opening_date, closing_date, status, user_id, notes,'
      + ' cierre_detalle';
    let res: any = await db.from('cash_sessions')
      .select(sel)
      .eq('tenant_id', tenantId)
      .gte('opening_date', from).lte('opening_date', to)
      .order('opening_date');
    /* `cierre_detalle` es de la migración 152: sin ella el consolidado sale con
       la cuenta vieja en vez de no salir. */
    if (res.error && /cierre_detalle/.test(res.error.message ?? '')) {
      sel = sel.replace(', cierre_detalle', '');
      res = await db.from('cash_sessions')
        .select(sel)
        .eq('tenant_id', tenantId)
        .gte('opening_date', from).lte('opening_date', to)
        .order('opening_date');
    }
    const { data: sessions, error } = res;
    if (error) throw new Error(error.message);
    const list = (sessions ?? []) as any[];
    if (list.length === 0) return ok(c, { date, sessions: [], totals: null });

    // Nombre del cajero de cada sesión.
    const userIds = [...new Set(list.map(s2 => s2.user_id).filter(Boolean))];
    const nameByUser = new Map<string, string>();
    if (userIds.length) {
      const { data: users } = await db.from('users').select('id, full_name, email').in('id', userIds as string[]);
      for (const u of (users ?? []) as any[]) nameByUser.set(u.id, u.full_name || u.email || '');
    }

    // Ventas por sesión. Se excluye lo que no entra al arqueo, igual que el cierre
    // individual: anuladas, delivery y clientes excluidos.
    const ids = list.map(s2 => s2.id);
    const { data: invs } = await db.from('invoices')
      .select('cash_session_id, total, payment_method, status, is_delivery, exclude_from_close')
      .in('cash_session_id', ids);

    const bySession = new Map<string, any>();
    for (const id of ids) {
      bySession.set(id, { cash: 0, card: 0, sinpe: 0, credit: 0, transfer: 0, other: 0, count: 0, total: 0 });
    }
    let anuladas = 0, anuladasTotal = 0, delivery = 0, deliveryTotal = 0;
    for (const i of (invs ?? []) as any[]) {
      const acc = bySession.get(i.cash_session_id);
      if (!acc) continue;
      const amount = Number(i.total ?? 0);
      if (i.status === 'cancelled') { anuladas++; anuladasTotal += amount; continue; }
      if (i.is_delivery) { delivery++; deliveryTotal += amount; continue; }
      if (i.exclude_from_close) continue;
      const m = String(i.payment_method ?? '');
      if (m === 'cash') acc.cash += amount;
      else if (m === 'card') acc.card += amount;
      else if (m === 'sinpe') acc.sinpe += amount;
      else if (m === 'credit') acc.credit += amount;
      else if (m === 'transfer' || m === 'bank_transfer') acc.transfer += amount;
      else acc.other += amount;
      acc.count++; acc.total += amount;
    }

    const num = (v: any) => (Number.isFinite(Number(v)) ? Number(v) : 0);

    const sessionsOut = list.map(s2 => {
      const v = bySession.get(s2.id);
      const d: any = s2.cierre_detalle ?? null;
      const cerrada = s2.status === 'closed';
      const arqueable = num(v.cash) + num(v.card) + num(v.sinpe);

      /* Entradas y salidas del cajón: un gasto pagado de la gaveta baja lo que
         debería haber, y sin esto el día lo reportaba como faltante. */
      const movs: any[] = Array.isArray(d?.cash_movements) ? d.cash_movements : [];
      const entradas = movs.filter(m => String(m?.type) === 'in')
        .reduce((t, m) => t + Math.abs(num(m?.amount)), 0);
      const salidas = movs.filter(m => String(m?.type) === 'out' || String(m?.type) === 'expense')
        .reduce((t, m) => t + Math.abs(num(m?.amount)), 0);

      /* EL VEREDICTO DE LA CAJA, no uno nuevo. `difference` ya trae gastos,
         abonos, apartados, dólares y lo excluido. Solo si la caja se cerró
         antes de que existiera `cierre_detalle` se cae a la cuenta a mano, que
         es aproximada y por eso se marca. */
      const conDetalle = cerrada && d && d.difference !== undefined && d.difference !== null;
      const esperado = conDetalle ? num(d.expected_amount)
        : num(s2.opening_amount) + arqueable + entradas - salidas;
      const contado = conDetalle ? num(d.closing_amount) : num(s2.closing_amount);
      const diferencia = conDetalle ? num(d.difference) : (cerrada ? contado - esperado : 0);

      return {
        id: s2.id,
        cashier: nameByUser.get(s2.user_id) ?? '',
        opened_at: s2.opening_date, closed_at: s2.closing_date,
        status: s2.status,
        opening_amount: num(s2.opening_amount),
        closing_amount: num(s2.closing_amount),
        arqueable,
        entradas, salidas,
        /* Lo que ESTA caja esperaba, contó y descuadró. */
        esperado: cerrada ? esperado : 0,
        contado: cerrada ? contado : 0,
        diferencia,
        /** false = la diferencia la dedujo el consolidado, no la firmó el cierre. */
        arqueo_propio: !!conDetalle,
        ...v,
      };
    });

    const cerradas = sessionsOut.filter(s2 => s2.status === 'closed');

    const sum = (k: string) => sessionsOut.reduce((acc, s2: any) => acc + Number(s2[k] ?? 0), 0);
    return ok(c, {
      date,
      sessions: sessionsOut,
      totals: {
        sesiones: sessionsOut.length,
        abiertas: sessionsOut.filter(s2 => s2.status !== 'closed').length,
        facturas: sum('count'),
        cash: sum('cash'), card: sum('card'), sinpe: sum('sinpe'),
        credit: sum('credit'), transfer: sum('transfer'), other: sum('other'),
        ventas: sum('total'),
        // Lo que se puede contar en caja (el crédito y la transferencia no).
        arqueable: sum('cash') + sum('card') + sum('sinpe'),
        fondos: sum('opening_amount'),
        contado: sum('closing_amount'),

        /* ── EL ARQUEO DEL DÍA ──
           Solo cajas CERRADAS: una caja abierta no contó su gaveta, y meterla
           con «contado 0» le inventaba al día un faltante del tamaño de lo que
           llevaba vendido. */
        cerradas: cerradas.length,
        /** La suma de los descuadres propios. ESTE es el número del día. */
        diferencia: cerradas.reduce((t, s2: any) => t + Number(s2.diferencia ?? 0), 0),
        esperado_cerradas: cerradas.reduce((t, s2: any) => t + Number(s2.esperado ?? 0), 0),
        contado_cerradas: cerradas.reduce((t, s2: any) => t + Number(s2.contado ?? 0), 0),
        arqueable_cerradas: cerradas.reduce((t, s2: any) => t + Number(s2.arqueable ?? 0), 0),
        entradas: cerradas.reduce((t, s2: any) => t + Number(s2.entradas ?? 0), 0),
        salidas: cerradas.reduce((t, s2: any) => t + Number(s2.salidas ?? 0), 0),
        /* La gaveta: con qué arrancó el día y con qué quedó. El fondo NO se
           suma por caja, porque es la misma plata pasando de turno en turno. */
        fondo_inicial: Number(sessionsOut[0]?.opening_amount ?? 0),
        contado_final: Number(cerradas[cerradas.length - 1]?.contado ?? 0),
        /** Cuántas cajas cerraron sin arqueo guardado (diferencia deducida). */
        sin_arqueo_propio: cerradas.filter((s2: any) => !s2.arqueo_propio).length,
        anuladas, anuladas_total: anuladasTotal,
        delivery, delivery_total: deliveryTotal,
      },
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /movements-report?from=&to= — Entradas y salidas del FONDO de caja del tenant
// (movimientos manuales + apertura/cierre; EXCLUYE las ventas). Para el reporte
// descargable. Se filtra por tenant vía las sesiones (cash_movements no tiene tenant).
cashSessions.get('/movements-report', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const from = c.req.query('from');
    const to   = c.req.query('to');

    // Sesiones del tenant → sus ids + datos (para atribuir cajero y fecha de apertura).
    const { data: sessions, error: sErr } = await db.from('cash_sessions')
      .select('id, opening_date, user_id, status').eq('tenant_id', tenantId);
    if (sErr) throw new Error(sErr.message);
    const sessList = (sessions ?? []) as any[];
    const sessionIds = sessList.map(s => s.id);
    if (sessionIds.length === 0) return ok(c, { movements: [] });
    const sessById = new Map(sessList.map(s => [s.id, s]));

    // Nombre del cajero por sesión (users.full_name).
    const userIds = [...new Set(sessList.map(s => s.user_id).filter(Boolean))];
    const nameByUser = new Map<string, string>();
    if (userIds.length) {
      const { data: users } = await db.from('users').select('id, full_name').in('id', userIds as string[]);
      for (const u of (users ?? []) as any[]) nameByUser.set(u.id, u.full_name ?? '');
    }

    let q = db.from('cash_movements').select('*')
      .in('cash_session_id', sessionIds)
      .neq('type', 'sale')                         // el fondo de caja NO incluye ventas
      .order('created_at', { ascending: false });
    if (from) q = q.gte('created_at', from);
    if (to)   q = q.lte('created_at', endOfDay(to));
    const { data, error } = await q;
    if (error) throw new Error(error.message);

    const movements = (data ?? []).map((m: any) => {
      const s = sessById.get(m.cash_session_id);
      return {
        ...m,
        cashier_name: s ? (nameByUser.get(s.user_id) ?? '') : '',
        session_opened_at: s?.opening_date ?? null,
      };
    });
    return ok(c, { movements });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /:id/movements — list cash movements for a session (usado por el cierre)
cashSessions.get('/:id/movements', async (c) => {
  try {
    const { id } = c.req.param();
    const { data, error } = await db.from('cash_movements')
      .select('*')
      .eq('cash_session_id', id)
      .order('created_at', { ascending: true });
    if (error) throw new Error(error.message);
    return ok(c, data ?? []);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /:id/movements — register cash movement
/**
 * POST /:id/movements — una entrada o una salida de la gaveta.
 *
 * ── POR QUÉ PIDE PIN (cuando el negocio lo exige) ──────────────────────────
 * Una salida de efectivo es la forma más corta de sacar plata y que el arqueo
 * siga cuadrando: se registra «Gasto operativo ₡20.000», lo esperado baja
 * veinte mil y la caja cierra perfecta. No hay venta, no hay factura y no hay
 * nada con qué comparar.
 *
 * Y la comprobación tiene que estar ACÁ. Pedir el PIN solo en la pantalla deja
 * la traba del lado del navegador: quien quiera saltarla manda este mismo POST
 * a mano, que es precisamente lo que haría para sacar plata sin que nadie
 * firme.
 *
 * ── LOS DOS MOVIMIENTOS DEL SISTEMA ────────────────────────────────────────
 * La apertura y el cierre de caja también entran por acá y nadie los teclea:
 * los manda la pantalla al abrir y al cerrar. Si pidieran PIN, abrir la caja
 * quedaría trabado. Pasan sin PIN, pero solo si CUADRAN con la caja —el monto
 * tiene que ser el de la apertura o el del cierre de esa misma sesión—; si no,
 * bastaría con ponerle «Cierre de caja» a una salida de veinte mil para
 * esquivar el permiso.
 */
cashSessions.post('/:id/movements', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const body = await c.req.json();

    /* La caja tiene que ser de ESTE negocio. Sin esto se le podían agregar
       movimientos a la caja de otro cliente mandando su id. */
    const { data: caja, error: eCaja } = await db.from('cash_sessions')
      .select('id, status, opening_amount, closing_amount')
      .eq('id', id).eq('tenant_id', tenantId).maybeSingle();
    if (eCaja) throw new Error(eCaja.message);
    if (!caja) return fail(c, 'Caja no encontrada', 404);

    const monto = Math.abs(Number(body.amount) || 0);
    const desc = String(body.description ?? '');
    const esApertura = /^apertura de caja$/i.test(desc.trim())
      && monto === Math.abs(Number((caja as any).opening_amount) || 0);
    const esCierre = /^cierre de caja$/i.test(desc.trim())
      && (caja as any).status === 'closed'
      && monto === Math.abs(Number((caja as any).closing_amount) || 0);
    const delSistema = esApertura || esCierre;

    if (!delSistema) {
      const ajustes = await ajustesGenerales(tenantId);
      if (ajustes.cashMovementPin === true) {
        const r = await autorizaConPin(tenantId, body.pin, ajustes);
        if (!r.ok) {
          return fail(c, r.estado === 403
            ? 'Este negocio pide el PIN del dueño o admin para las entradas y salidas de caja.'
            : r.motivo, r.estado);
        }
      }
    }

    const { data, error } = await db.from('cash_movements').insert({
      cash_session_id: id,
      type:            body.type,
      amount:          body.amount,
      description:     body.description ?? '',
      reference_id:    body.reference_id ?? null,
    }).select().single();
    if (error) throw new Error(error.message);
    return ok(c, data, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * PUT /movements/:id — completar los datos de una entrada o salida.
 *
 * En la caja la gente registra el movimiento a la carrera y el motivo, el
 * proveedor o el número de factura quedan en blanco; después, al cuadrar el mes,
 * no hay forma de saber qué fue. Esto deja arreglarlo desde el reporte.
 *
 * El MONTO y el TIPO no se tocan: cambiarlos descuadraría un arqueo ya cerrado.
 * Acá solo se completa la descripción y la referencia.
 */
cashSessions.put('/movements/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({} as any));

    // El movimiento no guarda tenant_id: se valida a través de su sesión.
    const { data: mov } = await db.from('cash_movements')
      .select('id, cash_session_id, type').eq('id', id).maybeSingle();
    if (!mov) return fail(c, 'Movimiento no encontrado', 404);
    const { data: sess } = await db.from('cash_sessions')
      .select('id, tenant_id').eq('id', (mov as any).cash_session_id).maybeSingle();
    if (!sess || (sess as any).tenant_id !== tenantId) {
      return fail(c, 'Movimiento no encontrado', 404);
    }

    const patch: Record<string, any> = {};
    if (body.description !== undefined) patch.description = String(body.description ?? '');
    if (body.reference_id !== undefined) patch.reference_id = body.reference_id || null;
    if (Object.keys(patch).length === 0) return fail(c, 'Nada que actualizar', 422);

    const { data, error } = await db.from('cash_movements')
      .update(patch).eq('id', id).select().single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

export default cashSessions;
