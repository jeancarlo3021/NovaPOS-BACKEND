import { db } from '../db/client.js';

/**
 * EL REGALO DE CUMPLEAÑOS de la tarjeta de puntos.
 *
 * Corre una vez al día y le suma al cliente los sellos (o puntos) que el
 * negocio haya decidido regalar, con una nota que dice por qué.
 *
 * ── Por qué un regalo de verdad y no solo una felicitación ────────────────
 *
 * Un mensaje de «feliz cumpleaños» no lo ve el cajero. El cliente llega al
 * mostrador creyendo que algo le toca, el cajero no sabe nada, y la
 * felicitación termina siendo peor que no haber mandado nada. Sumarle saldo
 * deja el regalo donde la caja ya mira: en su tarjeta.
 *
 * Se suma saldo en vez de «darle el premio» porque el premio se canjea
 * restando la meta completa, y eso le borraría lo que venía juntando. Lo que
 * el negocio regala es un empujón, no un reinicio.
 *
 * ── Una vez al año, y no una vez al día ───────────────────────────────────
 *
 * El cumpleaños dura 24 horas pero la tarea corre todos los días y puede
 * correr dos veces el mismo día. Antes de regalar se revisa si ya hubo un
 * regalo de cumpleaños para esa tarjeta en este año. Regalar dos veces es
 * dinero del negocio, así que la duda siempre se resuelve en no regalar.
 */

const hoyCR = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Costa_Rica' });

/** La nota con la que se reconoce el regalo del año: es también el candado. */
const NOTA = (anio: number) => `Regalo de cumpleaños ${anio}`;

export interface ResumenCumple {
  programas: number;
  cumplen: number;
  regalados: number;
  yaRegalados: number;
  mensajes: number;
  fallos: string[];
}

export async function regalarCumpleanos(
  /* `fecha` es para soporte: permite ver a quién le tocaría otro día sin
     tener que esperar a que llegue. */
  opciones: { dryRun?: boolean; fecha?: string } = {},
): Promise<ResumenCumple> {
  const r: ResumenCumple = {
    programas: 0, cumplen: 0, regalados: 0, yaRegalados: 0, mensajes: 0, fallos: [],
  };
  const hoy = /^\d{4}-\d{2}-\d{2}$/.test(opciones.fecha ?? '') ? opciones.fecha! : hoyCR();
  const [anio, mes, dia] = hoy.split('-');
  const anioNum = Number(anio);

  const { data: programas, error } = await db.from('loyalty_programs')
    .select('*').eq('is_active', true);
  if (error) throw new Error(error.message);

  for (const prog of (programas ?? []) as any[]) {
    const regalo = Number(prog.design?.cumple_regalo) || 0;
    if (!prog.design?.cumple_activo || regalo <= 0) continue;
    r.programas++;

    const { data: tarjetas, error: e2 } = await db.from('loyalty_cards')
      .select('*').eq('program_id', prog.id).eq('is_active', true)
      .not('holder_birthdate', 'is', null);
    /* Sin la columna del cumpleaños (migración 169) no hay a quién saludar.
       No es un error: es que todavía no se pide la fecha. */
    if (e2) {
      if (/holder_birthdate/.test(e2.message ?? '')) continue;
      throw new Error(e2.message);
    }

    /* El año NO entra en la comparación: cumple el que nació un 9 de
       diciembre, de cualquier año. */
    const delDia = (tarjetas ?? []).filter((t: any) =>
      String(t.holder_birthdate ?? '').slice(5) === `${mes}-${dia}`);
    r.cumplen += delDia.length;

    for (const card of delDia) {
      try {
        const { data: previo } = await db.from('loyalty_movements')
          .select('id').eq('card_id', card.id).eq('note', NOTA(anioNum)).limit(1);
        if ((previo ?? []).length) { r.yaRegalados++; continue; }
        if (opciones.dryRun) continue;

        const campo = prog.mode === 'sellos' ? 'stamps' : 'points';
        const saldoAntes = Number(card[campo]) || 0;
        const { error: e3 } = await db.from('loyalty_movements').insert({
          tenant_id: prog.tenant_id, card_id: card.id,
          kind: 'ajuste', amount: regalo,
          balance_after: saldoAntes + regalo,
          note: NOTA(anioNum),
        });
        if (e3) throw new Error(e3.message);

        await db.from('loyalty_cards').update({
          [campo]: saldoAntes + regalo,
          total_earned: (Number(card.total_earned) || 0) + regalo,
          last_activity: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }).eq('id', card.id);
        r.regalados++;

        /* El aviso en la billetera va DESPUÉS del regalo y no puede
           deshacerlo: si Google falla, el cliente igual tiene su saldo y el
           cajero lo ve. Perder el mensaje es perder el saludo, no el regalo. */
        if (card.wallet_google_id) {
          const { mensajeATarjeta } = await import('./walletGoogle.js');
          const unidad = prog.mode === 'sellos' ? 'sellos' : 'puntos';
          const nombre = String(card.holder_name ?? '').trim().split(' ')[0];
          const m = await mensajeATarjeta(
            card.wallet_google_id,
            '¡Feliz cumpleaños!',
            `${nombre ? `${nombre}, de` : 'De'} regalo te dejamos ${regalo} ${unidad} en tu tarjeta.`,
          );
          if (m.enviado) r.mensajes++;
          else if (m.error) r.fallos.push(`mensaje ${card.code}: ${m.error}`);
        }
      } catch (err: any) {
        /* Un cumpleaños que falla no puede dejar sin saludo a los demás. */
        r.fallos.push(`${card.code}: ${err?.message ?? 'error'}`);
      }
    }
  }
  return r;
}
