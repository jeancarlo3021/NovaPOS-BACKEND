import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { nextInvoiceNumber, maxConsecutivo } from '../../src/routes/invoices.js';
import { db } from '../../src/db/client.js';

/**
 * EL CONSECUTIVO QUE SALE DE DOS VENTANAS TIENE QUE SER EL MISMO DE SIEMPRE.
 *
 * Antes, cada cobro bajaba TODAS las facturas del negocio paginando de mil en
 * mil solo para saber cuál era el número más alto: con 16 mil facturas eso son
 * cinco segundos antes de empezar a grabar la venta. Ahora el máximo sale de
 * dos consultas chicas —las 500 más recientes por fecha y las 500 más altas por
 * número—.
 *
 * El riesgo del atajo es obvio y es grave: si el máximo real quedara FUERA de
 * esas dos ventanas, el sistema repetiría un número de factura. Por eso este
 * test compara, negocio por negocio, el resultado de las dos ventanas contra el
 * recorrido completo de la tabla. Si alguna vez difieren, hay que saberlo acá y
 * no por un reclamo.
 *
 * SOLO LEE. No crea, no borra y no modifica nada.
 */

/** El .env del backend. Se leen las llaves, nunca se imprimen. */
function cargarEnv(): boolean {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return true;
  const ruta = path.join(process.cwd(), '.env');
  if (!fs.existsSync(ruta)) return false;
  for (const linea of fs.readFileSync(ruta, 'utf8').split('\n')) {
    if (!linea.includes('=') || linea.trim().startsWith('#')) continue;
    const i = linea.indexOf('=');
    const k = linea.slice(0, i).trim();
    const v = linea.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    if (!process.env[k]) process.env[k] = v;
  }
  return !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

/** El máximo recorriendo TODA la tabla, que es lo que se hacía antes. */
async function maximoPorFuerzaBruta(db: any, tenantId: string): Promise<number> {
  let max = 0;
  for (let desde = 0; ; desde += 1000) {
    const { data, error } = await db.from('invoices')
      .select('invoice_number')
      .eq('tenant_id', tenantId)
      .range(desde, desde + 999);
    if (error) throw new Error(error.message);
    const filas = (data ?? []) as any[];
    for (const r of filas) {
      const s = String(r.invoice_number ?? '').trim();
      if (/^\d{1,10}$/.test(s)) max = Math.max(max, parseInt(s, 10));
    }
    if (filas.length < 1000) break;
  }
  return max;
}

test('las dos ventanas dan el mismo máximo que recorrer toda la tabla', async () => {
  test.skip(!cargarEnv(), 'Sin credenciales de Supabase en el entorno');
  // Recorrer la tabla entera de 60 negocios es lento a propósito: es el patrón
  // viejo, el que este cambio vino a quitar.
  test.setTimeout(15 * 60_000);

  const { data: tenants, error } = await db.from('tenants').select('id, name');
  if (error) throw new Error(error.message);
  expect((tenants ?? []).length).toBeGreaterThan(0);

  const difieren: string[] = [];
  let conFacturas = 0;
  let vacios = 0;

  for (const t of (tenants ?? []) as any[]) {
    const fuerzaBruta = await maximoPorFuerzaBruta(db, t.id);
    const ventanas = await maxConsecutivo(t.id);
    if (fuerzaBruta === 0) { vacios++; continue; }
    conFacturas++;
    if (ventanas !== fuerzaBruta) {
      difieren.push(`${t.name}: ventanas=${ventanas} tabla=${fuerzaBruta}`);
    }
  }

  console.log(`negocios con facturas: ${conFacturas}, sin facturas: ${vacios}`);
  expect(difieren, `Negocios donde el atajo da OTRO número:\n${difieren.join('\n')}`).toEqual([]);
  // Si esto fuera 0, el test no estaría probando nada.
  expect(conFacturas).toBeGreaterThan(0);
});

test('el siguiente número respeta el piso del consecutivo y el formato', async () => {
  test.skip(!cargarEnv(), 'Sin credenciales de Supabase en el entorno');
  test.setTimeout(120_000);

  // Un negocio con facturas de verdad.
  const { data } = await db.from('invoices')
    .select('tenant_id').order('created_at', { ascending: false }).limit(1);
  const tenantId = (data ?? [])[0]?.tenant_id;
  test.skip(!tenantId, 'Sin facturas en la base');

  const max = await maxConsecutivo(tenantId);
  const siguiente = await nextInvoiceNumber(tenantId);

  // Seis dígitos, siempre: el formato con el que se imprime el tiquete.
  expect(siguiente).toMatch(/^\d{6}$/);
  expect(parseInt(siguiente, 10)).toBe(max + 1);

  // El PISO manda cuando es más alto: es el que usa el consecutivo por
  // sucursal, y pisarlo repetiría números entre cajas.
  const conPiso = await nextInvoiceNumber(tenantId, 0, max + 500);
  expect(parseInt(conPiso, 10)).toBe(max + 500);

  // Y el desplazamiento por reintento corre el número, no lo repite.
  const segundoIntento = await nextInvoiceNumber(tenantId, 1);
  expect(parseInt(segundoIntento, 10)).toBe(max + 2);
});
