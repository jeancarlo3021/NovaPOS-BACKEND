/**
 * CUÁNTOS CORREOS ESTAMOS MANDANDO, y si eso ya cuesta plata.
 *
 * El plan gratuito de Resend tiene DOS topes y el que duele no es el que uno
 * mira: el mensual se ve venir, pero el diario corta el día en seco y los
 * correos de ese día no salen. Un cliente que no recibe su comprobante
 * electrónico no se queja con nosotros —se queja con el negocio, que tampoco
 * sabe por qué—.
 *
 * Esta cuenta sale de nuestro propio registro (`email_sends`), no de Resend:
 *
 *  · Resend lista los correos con cursor, de 100 en 100 y sin filtro de fecha.
 *    Contar un mes son treinta llamadas, y contar «hoy» obliga a recorrer el
 *    mes para encontrar dónde empieza.
 *  · Y no sabe repartir por negocio, que es justo lo que dice a quién se le
 *    está yendo la cuota y qué cortar si hay que cortar algo.
 *
 * Lo que el registro NO ve son los correos que salieron antes de que existiera
 * (migración 156) y los que alguien mande desde el tablero de Resend a mano.
 * Por eso cada cifra viene con `desde`: una cuenta que no dice desde cuándo
 * cuenta es una cuenta en la que no se puede confiar para decidir un gasto.
 */
import { db } from '../db/client.js';

/** Día de Costa Rica (que nunca cambia de hora) en `YYYY-MM-DD`. */
const diaCR = (d: Date = new Date()) =>
  d.toLocaleDateString('en-CA', { timeZone: 'America/Costa_Rica' });

/**
 * Un día de Costa Rica, en UTC.
 *
 * Costa Rica es UTC−6 todo el año, así que el día D va de `D 06:00Z` a
 * `D+1 05:59:59.999Z`. `created_at` es UTC de verdad; contar con el día pelado
 * mete seis horas del día anterior y deja afuera seis del propio.
 */
function rangoUTC(dia: string, dias = 1): { desde: string; hasta: string } {
  const t = new Date(`${dia}T06:00:00.000Z`).getTime();
  return {
    desde: new Date(t).toISOString(),
    hasta: new Date(t + dias * 86_400_000 - 1).toISOString(),
  };
}

export interface UsoResend {
  /** ¿Hay registro? Sin la migración 156 no se puede contar nada. */
  disponible: boolean;
  /** Desde cuándo hay registro: antes de esto hubo envíos que no se ven. */
  desde: string | null;
  mes: { dia_inicio: string; enviados: number; fallidos: number; destinatarios: number };
  hoy: { dia: string; enviados: number; fallidos: number };
  /** El día de más consumo del mes, que es el que decide si el tope diario alcanza. */
  pico: { dia: string; enviados: number } | null;
  /** Proyección del mes al ritmo de lo que va corrido. */
  proyeccion_mes: number;
  /** Los negocios que más cuota consumen este mes. */
  por_negocio: Array<{ tenant_id: string | null; nombre: string; enviados: number }>;
  /** Para qué eran los correos del mes. */
  por_tipo: Array<{ kind: string; enviados: number }>;
  /** Los últimos que NO salieron, con su motivo. */
  ultimos_fallos: Array<{ dia: string; subject: string | null; error: string | null }>;
}

const PAGINA = 1000;

/**
 * Los envíos del mes en curso, página por página.
 *
 * Se traen las filas (no un `count`) porque de la misma pasada salen el pico
 * diario, el reparto por negocio y el reparto por tipo: tres consultas más
 * contra la misma tabla para los mismos datos no se justifican, y el volumen
 * de un mes son miles de filas, no millones.
 */
async function filasDelMes(desde: string, hasta: string) {
  const filas: Array<{ tenant_id: string | null; kind: string | null; recipients: number; ok: boolean; subject: string | null; error: string | null; created_at: string }> = [];
  for (let pagina = 0; pagina < 60; pagina++) {
    const { data, error } = await db.from('email_sends')
      .select('tenant_id, kind, recipients, ok, subject, error, created_at')
      .gte('created_at', desde).lte('created_at', hasta)
      .order('created_at', { ascending: true })
      .range(pagina * PAGINA, pagina * PAGINA + PAGINA - 1);
    if (error) throw new Error(error.message);
    filas.push(...((data ?? []) as any[]));
    if ((data ?? []).length < PAGINA) break;
  }
  return filas;
}

export async function usoResend(): Promise<UsoResend> {
  const hoy = diaCR();
  const inicioMes = `${hoy.slice(0, 7)}-01`;
  /* Del primero del mes hasta el final de hoy. */
  const diasCorridos = Number(hoy.slice(8, 10));
  const { desde } = rangoUTC(inicioMes);
  const { hasta } = rangoUTC(hoy);

  const vacio: UsoResend = {
    disponible: false, desde: null,
    mes: { dia_inicio: inicioMes, enviados: 0, fallidos: 0, destinatarios: 0 },
    hoy: { dia: hoy, enviados: 0, fallidos: 0 },
    pico: null, proyeccion_mes: 0, por_negocio: [], por_tipo: [], ultimos_fallos: [],
  };

  let filas: Awaited<ReturnType<typeof filasDelMes>>;
  try {
    filas = await filasDelMes(desde, hasta);
  } catch (e: any) {
    /* Sin la tabla (migración 156) no hay nada que contar, y hay que DECIRLO:
       un cero que parece «no mandamos correos» es peor que un «no se puede
       medir todavía». */
    if (/email_sends/.test(e?.message ?? '')) return vacio;
    throw e;
  }

  /** La primera fila que existe, para saber desde cuándo hay registro. */
  let primera: string | null = null;
  try {
    const { data } = await db.from('email_sends')
      .select('created_at').order('created_at', { ascending: true }).limit(1).maybeSingle();
    primera = (data as any)?.created_at ?? null;
  } catch { /* da igual: se informa null */ }

  const porDia = new Map<string, number>();
  const porNegocio = new Map<string | null, number>();
  const porTipo = new Map<string, number>();
  let enviados = 0, fallidos = 0, destinatarios = 0;
  let hoyEnviados = 0, hoyFallidos = 0;
  const fallos: UsoResend['ultimos_fallos'] = [];

  for (const f of filas) {
    const dia = diaCR(new Date(f.created_at));
    if (f.ok) {
      enviados++;
      destinatarios += Number(f.recipients) || 1;
      porDia.set(dia, (porDia.get(dia) ?? 0) + 1);
      porNegocio.set(f.tenant_id, (porNegocio.get(f.tenant_id) ?? 0) + 1);
      porTipo.set(f.kind ?? 'sin clasificar', (porTipo.get(f.kind ?? 'sin clasificar') ?? 0) + 1);
      if (dia === hoy) hoyEnviados++;
    } else {
      fallidos++;
      if (dia === hoy) hoyFallidos++;
      fallos.push({ dia, subject: f.subject, error: f.error });
    }
  }

  /* Los nombres de los negocios, en una sola consulta. */
  const ids = [...porNegocio.keys()].filter((x): x is string => !!x);
  const nombres = new Map<string, string>();
  if (ids.length > 0) {
    try {
      const { data } = await db.from('tenants').select('id, name').in('id', ids);
      for (const t of (data ?? []) as any[]) nombres.set(t.id, t.name);
    } catch { /* sin nombres: se muestra el id */ }
  }

  const pico = [...porDia.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;

  return {
    disponible: true,
    desde: primera,
    mes: { dia_inicio: inicioMes, enviados, fallidos, destinatarios },
    hoy: { dia: hoy, enviados: hoyEnviados, fallidos: hoyFallidos },
    pico: pico ? { dia: pico[0], enviados: pico[1] } : null,
    /* Al ritmo de lo que va del mes. Con un día corrido es una proyección muy
       pobre, y la pantalla lo dice en vez de presentarla como un pronóstico. */
    proyeccion_mes: diasCorridos > 0
      ? Math.round((enviados / diasCorridos) * diasDelMes(hoy)) : enviados,
    por_negocio: [...porNegocio.entries()]
      .map(([id, n]) => ({
        tenant_id: id,
        nombre: id ? (nombres.get(id) ?? id.slice(0, 8)) : 'Del sistema (sin negocio)',
        enviados: n,
      }))
      .sort((a, b) => b.enviados - a.enviados)
      .slice(0, 10),
    por_tipo: [...porTipo.entries()]
      .map(([kind, enviados]) => ({ kind, enviados }))
      .sort((a, b) => b.enviados - a.enviados),
    ultimos_fallos: fallos.slice(-8).reverse(),
  };
}

/** Días que tiene el mes de esa fecha. */
function diasDelMes(dia: string): number {
  const [a, m] = dia.split('-').map(Number);
  return new Date(Date.UTC(a, m, 0)).getUTCDate();
}
