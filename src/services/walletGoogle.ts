import crypto from 'crypto';

/**
 * GOOGLE WALLET: la tarjeta de puntos dentro de la billetera del teléfono.
 *
 * Google es la mitad barata de las dos billeteras: **es gratis**, no hay que
 * montar ningún servicio web, y la tarjeta se actualiza con una llamada. (La
 * de Apple cuesta US$99 al año y pide cinco rutas propias; va después.)
 *
 * ── Cómo encaja con lo que ya existe ──────────────────────────────────────
 *
 * Google tiene dos piezas y calzan exactamente con las nuestras:
 *
 *  · **LoyaltyClass** — la plantilla del programa: el nombre, el logo, los
 *    colores, el premio. Una por NEGOCIO. ⇄ `loyalty_programs`.
 *  · **LoyaltyObject** — la tarjeta de una persona, con su saldo y su código.
 *    Una por CLIENTE. ⇄ `loyalty_cards`.
 *
 * Por eso la migración 158 ya dejó `wallet_google_id` en las tarjetas: agregar
 * la billetera no obliga a migrar sobre datos vivos.
 *
 * ── Lo que NO hace este archivo ───────────────────────────────────────────
 *
 * No manda notificaciones de promoción ni configura el aviso de cercanía.
 * Las dos cosas van sobre lo mismo que se arma acá, pero tienen sus propios
 * límites —tres mensajes con notificación cada 24 horas, diez ubicaciones— y
 * merecen su propia pasada.
 *
 * ⚠️ Nada de esto se pudo probar contra Google todavía: hace falta la cuenta
 * de emisor y la cuenta de servicio. Está escrito contra la documentación de
 * la API y degrada con claridad mientras falten las credenciales.
 */

/** Lo que hay que poner en el `.env` del servidor. Nada vive en la base. */
const ISSUER_ID = process.env.GOOGLE_WALLET_ISSUER_ID ?? '';
const SA_EMAIL = (process.env.GOOGLE_WALLET_SA_EMAIL ?? '').trim();

/**
 * La llave privada del JSON de la cuenta de servicio, venga como venga.
 *
 * Es el valor que más veces se pega mal, y cada forma falla igual de mudo —
 * `error:1E08010C:DECODER routines::unsupported`, que no nombra la variable
 * ni dice qué tiene de malo—. Así que se normalizan las tres formas que de
 * verdad aparecen:
 *
 *  · En un `.env` los saltos viajan como «\n» literales.
 *  · Al pegarla en un panel web (Vercel, Railway) suele quedar envuelta en
 *    comillas, que son del JSON y no de la llave.
 *  · Y a veces llega con espacios al final de cada línea, que rompen el
 *    base64 del cuerpo.
 */
function llavePrivada(): string {
  let k = (process.env.GOOGLE_WALLET_SA_KEY ?? '').trim();
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    k = k.slice(1, -1);
  }
  return k.replace(/\\n/g, '\n').split('\n').map(l => l.trim()).join('\n').trim();
}
const SA_KEY = llavePrivada();

/** ¿La llave se puede leer? Si no, firmar va a fallar en cada llamada. */
function llaveLegible(): boolean {
  if (!SA_KEY) return false;
  try { crypto.createPrivateKey(SA_KEY); return true; } catch { return false; }
}
/* Se pone en true el día que llega el correo de «acceso de publicación
   concedido». Hasta entonces, las clases quedan en revisión y funcionan solo
   para las cuentas de prueba, que es exactamente lo que hace falta. */
const PUBLICADO = String(process.env.GOOGLE_WALLET_PUBLICADO ?? '').toLowerCase() === 'true';

const API = 'https://walletobjects.googleapis.com/walletobjects/v1';
const SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';

export interface EstadoWallet {
  configurado: boolean;
  /** Qué falta, con el nombre exacto de la variable. */
  falta: string[];
  issuer: string | null;
}

/**
 * ¿Está configurado? Y si no, QUÉ falta.
 *
 * Con el nombre de la variable, no «falta configuración»: quien lee esto está
 * parado frente a un `.env` y necesita saber qué línea escribir.
 */
export function estadoWallet(): EstadoWallet {
  const falta: string[] = [];
  if (!ISSUER_ID) falta.push('GOOGLE_WALLET_ISSUER_ID (el número de emisor de Google Wallet Console)');
  if (!SA_EMAIL) falta.push('GOOGLE_WALLET_SA_EMAIL (el client_email del JSON de la cuenta de servicio)');
  if (!SA_KEY) falta.push('GOOGLE_WALLET_SA_KEY (el private_key del mismo JSON)');
  /* Estar puesta no es estar bien: una llave que no se puede leer deja todas
     las llamadas en un error de criptografía que no nombra la variable. Vale
     más decirlo acá, que es donde alguien está parado frente al `.env`. */
  else if (!llaveLegible()) {
    falta.push('GOOGLE_WALLET_SA_KEY está puesta pero no se puede leer: tiene que ir completa, '
      + 'desde «-----BEGIN PRIVATE KEY-----» hasta «-----END PRIVATE KEY-----», sin comillas alrededor');
  }
  return { configurado: falta.length === 0, falta, issuer: ISSUER_ID || null };
}

const b64url = (b: Buffer | string) =>
  Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Un JWT RS256 firmado con la llave de la cuenta de servicio. */
function firmar(payload: Record<string, unknown>): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const firma = crypto.createSign('RSA-SHA256').update(`${head}.${body}`).end()
    .sign(SA_KEY);
  return `${head}.${body}.${b64url(firma)}`;
}

/**
 * EL TOKEN DE ACCESO para la API, con la cuenta de servicio.
 *
 * Se guarda hasta un minuto antes de que venza: pedir uno nuevo en cada
 * llamada es una ida y vuelta de más por cada tarjeta que se crea, y Google
 * los da por una hora.
 */
let cache: { token: string; vence: number } | null = null;

async function tokenDeAcceso(): Promise<string> {
  if (cache && Date.now() < cache.vence) return cache.token;
  const ahora = Math.floor(Date.now() / 1000);
  const assertion = firmar({
    iss: SA_EMAIL, scope: SCOPE,
    aud: 'https://oauth2.googleapis.com/token',
    iat: ahora, exp: ahora + 3600,
  });
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j?.access_token) {
    throw new Error(`Google no dio el token de acceso: ${j?.error_description ?? j?.error ?? r.status}`);
  }
  cache = { token: j.access_token, vence: Date.now() + (Number(j.expires_in || 3600) - 60) * 1000 };
  return cache.token;
}

async function api(ruta: string, init: RequestInit = {}): Promise<any> {
  const token = await tokenDeAcceso();
  const r = await fetch(`${API}${ruta}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(j?.error?.message ?? `Google Wallet respondió ${r.status}`);
    (e as any).status = r.status;
    throw e;
  }
  return j;
}

/**
 * Los ids de Google tienen que empezar con el número de emisor y solo admiten
 * letras, números, punto, guion y guion bajo. Un id con un carácter raro lo
 * rechaza la API con un error que no nombra el campo.
 */
const idSeguro = (s: string) => String(s ?? '').replace(/[^A-Za-z0-9._-]/g, '');
export const idDeClase = (programId: string) => `${ISSUER_ID}.prog-${idSeguro(programId)}`;
export const idDeObjeto = (cardId: string) => `${ISSUER_ID}.card-${idSeguro(cardId)}`;

export interface ProgramaWallet {
  id: string;
  name: string;
  mode: 'sellos' | 'puntos';
  stamps_goal: number;
  points_goal: number;
  reward_text: string;
  design?: {
    color?: string; logo_url?: string | null; imagen_url?: string | null;
    /* Los dos textos de la tarjeta en la billetera. Si están vacíos se usan
       el nombre del negocio y el del programa, que es lo razonable; existen
       para el negocio que se llama distinto de como quiere que lo lean en el
       teléfono. */
    wallet_negocio?: string | null; wallet_programa?: string | null;
    /* Dónde queda el local, para el aviso de cercanía. */
    wallet_lat?: number | null; wallet_lng?: number | null;
  } | null;
}

export interface TarjetaWallet {
  id: string;
  code: string;
  holder_name?: string | null;
  stamps: number;
  points: number;
}

/** La plantilla del programa, como la espera Google. */
export function clasePrograma(p: ProgramaWallet, negocio: string): Record<string, any> {
  const clase: Record<string, any> = {
    id: idDeClase(p.id),
    issuerName: (p.design?.wallet_negocio || '').trim() || negocio || 'Negocio',
    programName: (p.design?.wallet_programa || '').trim() || p.name || 'Tarjeta de cliente',
    /**
     * `reviewStatus`, que cambia UNA vez en la vida de la cuenta.
     *
     * Mientras Google revisa el acceso de publicación, las clases van en
     * `UNDER_REVIEW`: funcionan para las cuentas que estén dadas de alta como
     * de prueba en la consola, así que todo se puede armar y probar sin
     * esperar. Cuando llega el correo de aprobación se pone
     * `GOOGLE_WALLET_PUBLICADO=true`, se vuelve a enviar la plantilla y la
     * misma clase pasa a servir para todo el mundo.
     *
     * Es una variable y no una fecha ni una consulta a Google porque el dato
     * llega por correo: lo sabe una persona, no el sistema.
     */
    reviewStatus: PUBLICADO ? 'APPROVED' : 'UNDER_REVIEW',
    hexBackgroundColor: p.design?.color || '#0c8f63',
  };

  /* El logo es obligatorio en la práctica: sin él la tarjeta sale con un
     cuadro gris donde va la marca, que es peor que no tenerla. */
  if (p.design?.logo_url) {
    clase.programLogo = {
      sourceUri: { uri: p.design.logo_url },
      contentDescription: { defaultValue: { language: 'es-CR', value: negocio || 'Logo' } },
    };
  }
  if (p.design?.imagen_url) {
    clase.heroImage = {
      sourceUri: { uri: p.design.imagen_url },
      contentDescription: { defaultValue: { language: 'es-CR', value: p.name } },
    };
  }

  /**
   * EL AVISO DE CERCANÍA: la tarjeta le aparece sola al que pasa cerca.
   *
   * ⚠️ El radio NO se elige. Google recibe el punto y nada más; cuándo
   * considera que alguien está «cerca» lo decide él, y no hay campo para
   * pedirle 5 km ni ninguna otra distancia. Prometer un radio en la pantalla
   * sería prometer algo que no controlamos.
   *
   * Google admite hasta 10 ubicaciones por clase. Hoy se manda una —el
   * local—; cuando haya sucursales, acá van.
   */
  const lat = Number(p.design?.wallet_lat);
  const lng = Number(p.design?.wallet_lng);
  if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
    clase.locations = [{ latitude: lat, longitude: lng }];
  }

  const meta = p.mode === 'sellos' ? p.stamps_goal : p.points_goal;
  clase.textModulesData = [{
    header: 'El premio',
    body: `Junta ${meta} ${p.mode === 'sellos' ? 'sellos' : 'puntos'} y te ganás ${p.reward_text}.`,
    id: 'premio',
  }];
  return clase;
}

/** La tarjeta de una persona. */
export function objetoTarjeta(
  t: TarjetaWallet, p: ProgramaWallet, enlaceTarjeta: string,
): Record<string, any> {
  const saldo = p.mode === 'sellos' ? Number(t.stamps) || 0 : Number(t.points) || 0;
  const meta = p.mode === 'sellos' ? p.stamps_goal : p.points_goal;
  return {
    id: idDeObjeto(t.id),
    classId: idDeClase(p.id),
    state: 'ACTIVE',
    /* `accountId` es el código de la tarjeta a propósito: es lo que el cajero
       teclea y lo que el cliente dicta, así que la billetera y el mostrador
       hablan del mismo número. */
    accountId: t.code,
    accountName: t.holder_name || 'Cliente',
    loyaltyPoints: {
      label: p.mode === 'sellos' ? 'Sellos' : 'Puntos',
      balance: { string: `${saldo} de ${meta}` },
    },
    /**
     * El código de barras lleva el MISMO código de la tarjeta. Así el día que
     * el negocio tenga un lector, escanear la pantalla del cliente es lo
     * mismo que teclear su código — sin un segundo identificador que mantener.
     */
    barcode: { type: 'QR_CODE', value: t.code, alternateText: t.code },
    linksModuleData: {
      uris: [{ uri: enlaceTarjeta, description: 'Ver mi tarjeta', id: 'tarjeta' }],
    },
  };
}

/**
 * Los dominios desde los que se puede guardar, sacados de `FRONTEND_URL`.
 *
 * Google marca `origins` como OBLIGATORIO en el JWT. Sin él, el botón
 * «Añadir» se dibuja y la tarjeta se ve bien, pero al tocarlo no pasa
 * absolutamente nada: no hay error, no hay aviso, simplemente no guarda.
 *
 * Se mandan las dos formas —con esquema y sin él— porque la documentación de
 * Google usa una en la tabla y la otra en los ejemplos, y una lista de más no
 * cuesta nada.
 */
function dominiosPermitidos(): string[] {
  const urls = String(process.env.FRONTEND_URL ?? '').split(',')
    .map(u => u.trim()).filter(Boolean);
  const out = new Set<string>();
  for (const u of urls) {
    try {
      const { origin, hostname } = new URL(u);
      out.add(origin);
      out.add(hostname);
    } catch { /* una entrada mal escrita no puede tumbar el enlace */ }
  }
  return [...out];
}

/**
 * Un mensaje dentro de la tarjeta de UNA persona, con notificación.
 *
 * Google permite 3 mensajes con notificación cada 24 horas por tarjeta y
 * devuelve `QuotaExceededException` al pasarse. Por eso el que llama tiene
 * que poder enterarse del fallo sin que se le caiga lo demás: esto devuelve
 * el motivo en vez de tirar.
 *
 * Si la tarjeta no está en ninguna billetera, Google guarda el mensaje igual
 * y aparece el día que la guarden. No es un error.
 */
export async function mensajeATarjeta(
  objetoId: string, titulo: string, cuerpo: string,
): Promise<{ enviado: boolean; error?: string }> {
  try {
    await api(`/loyaltyObject/${encodeURIComponent(objetoId)}/addMessage`, {
      method: 'POST',
      body: JSON.stringify({ message: { header: titulo, body: cuerpo, id: `m-${Date.now()}` } }),
    });
    return { enviado: true };
  } catch (e: any) {
    return { enviado: false, error: e?.message ?? 'Google no respondió' };
  }
}

/** El enlace «Guardar en Google Wallet» de una tarjeta. */
export function enlaceGuardar(objeto: Record<string, any>): string {
  const ahora = Math.floor(Date.now() / 1000);
  const jwt = firmar({
    iss: SA_EMAIL,
    aud: 'google',
    typ: 'savetowallet',
    iat: ahora,
    origins: dominiosPermitidos(),
    payload: { loyaltyObjects: [objeto] },
  });
  return `https://pay.google.com/gp/v/save/${jwt}`;
}

/**
 * Crea la clase si no existe, y la actualiza si ya estaba.
 *
 * Google no tiene un «crear o actualizar»: hay que intentar y leer el 409.
 * Se hace así y no consultando primero porque la consulta de una clase que no
 * existe también devuelve un error, y serían dos llamadas para el caso normal.
 */
export async function asegurarClase(p: ProgramaWallet, negocio: string): Promise<string> {
  const cuerpo = clasePrograma(p, negocio);

  /**
   * `APPROVED` no se puede poner a mano, ni teniendo el acceso concedido.
   *
   * Google rechaza el salto directo con «Invalid review status "APPROVED".
   * Use "UNDER_REVIEW" instead»: la aprobación la da él, no nosotros. Y como
   * la da sola en cuanto el emisor tiene el acceso de publicación, mandarla
   * en revisión termina igual de aprobada.
   *
   * Por eso el rechazo no es un error que valga la pena mostrarle a nadie: se
   * reintenta con el estado que Google sí acepta.
   */
  const mandar = async (c: Record<string, any>) => {
    try {
      await api('/loyaltyClass', { method: 'POST', body: JSON.stringify(c) });
    } catch (e: any) {
      if (e?.status !== 409) throw e;
      await api(`/loyaltyClass/${encodeURIComponent(c.id)}`, {
        method: 'PUT', body: JSON.stringify(c),
      });
    }
  };

  try {
    await mandar(cuerpo);
  } catch (e: any) {
    if (cuerpo.reviewStatus !== 'APPROVED' || !/review status/i.test(e?.message ?? '')) throw e;
    await mandar({ ...cuerpo, reviewStatus: 'UNDER_REVIEW' });
  }
  return cuerpo.id;
}

/**
 * Crea o actualiza la tarjeta de una persona.
 *
 * Es lo que hay que llamar cada vez que cambia el saldo: un sello nuevo, un
 * premio canjeado. Un `PATCH` basta y es más barato que reemplazar el objeto
 * entero.
 */
export async function asegurarObjeto(
  t: TarjetaWallet, p: ProgramaWallet, enlaceTarjeta: string,
): Promise<string> {
  const cuerpo = objetoTarjeta(t, p, enlaceTarjeta);
  try {
    await api('/loyaltyObject', { method: 'POST', body: JSON.stringify(cuerpo) });
  } catch (e: any) {
    if (e?.status !== 409) throw e;
    await api(`/loyaltyObject/${encodeURIComponent(cuerpo.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ loyaltyPoints: cuerpo.loyaltyPoints, state: 'ACTIVE' }),
    });
  }
  return cuerpo.id;
}
