/**
 * ¿ESTE TOKEN LO EMITIÓ DE VERDAD NUESTRO SUPABASE?
 *
 * Un JWT se puede LEER sin permiso de nadie: el contenido va en base64, no
 * cifrado. Lo que prueba que es legítimo es la FIRMA. Antes el servidor leía el
 * identificador del usuario y le creía, así que cualquiera podía escribir un
 * token con el identificador de otra persona y entrar como ella.
 *
 * `getClaims` lo resuelve según cómo firme el proyecto:
 *   · llaves asimétricas: verifica acá mismo con la llave pública (que queda en
 *     memoria), sin un viaje por petición;
 *   · secreto compartido (HS256): le pregunta a Supabase Auth.
 *
 * Para que el segundo caso no agregue un viaje a CADA petición, un token ya
 * verificado se recuerda unos minutos, y nunca más allá de su vencimiento.
 */
import { createHash } from 'node:crypto';
import { db } from '../db/client.js';

export type TokenVerificado =
  | { ok: true; userId: string }
  /** 401: el token no sirve. 503: no se pudo comprobar; reintentar puede servir. */
  | { ok: false; status: 401 | 503; motivo: string };

const MEMORIA_MS = 5 * 60_000;
const MEMORIA_MAX = 1_000;
const verificados = new Map<string, { hasta: number; userId: string }>();
/** Una pantalla dispara muchas peticiones juntas: que compartan una sola verificación. */
const enCurso = new Map<string, Promise<TokenVerificado>>();

/** Se guarda el resumen y no el token, para no dejar sesiones ajenas en memoria. */
const huella = (token: string) => createHash('sha256').update(token).digest('hex');

export async function verificarToken(token: string): Promise<TokenVerificado> {
  const k = huella(token);
  const hit = verificados.get(k);
  if (hit) {
    if (hit.hasta > Date.now()) return { ok: true, userId: hit.userId };
    verificados.delete(k);
  }
  const pendiente = enCurso.get(k);
  if (pendiente) return pendiente;

  const trabajo = comprobar(token, k).finally(() => enCurso.delete(k));
  enCurso.set(k, trabajo);
  return trabajo;
}

async function comprobar(token: string, k: string): Promise<TokenVerificado> {
  try {
    const { data, error } = await db.auth.getClaims(token);
    if (error) {
      // Supabase caído o sin red NO es un token malo: contestar 401 haría que
      // la gente crea que se le cerró la sesión.
      const estado = Number((error as any).status ?? 0);
      const pasajero = error.name === 'AuthRetryableFetchError' || estado === 429 || estado >= 500;
      return { ok: false, status: pasajero ? 503 : 401, motivo: error.message };
    }
    const userId = data?.claims?.sub;
    const vence = Number(data?.claims?.exp ?? 0) * 1000;
    if (!userId) return { ok: false, status: 401, motivo: 'el token no trae usuario' };
    if (!vence || vence <= Date.now()) return { ok: false, status: 401, motivo: 'token vencido' };

    if (verificados.size >= MEMORIA_MAX) verificados.clear();
    verificados.set(k, { userId, hasta: Math.min(vence, Date.now() + MEMORIA_MS) });
    return { ok: true, userId };
  } catch (e: any) {
    // La librería LANZA (en vez de devolver) con tokens vencidos o mal formados.
    // Ante la duda se niega el paso.
    return { ok: false, status: 401, motivo: e?.message ?? 'token ilegible' };
  }
}
