-- ════════════════════════════════════════════════════════════════════════════
-- `issued_at` PASA A GUARDAR EL INSTANTE DE VERDAD  (opción A)
-- ════════════════════════════════════════════════════════════════════════════
--
-- ⚠ NO CORRER SIN LEER TODO. Toca 36 607 facturas y hay que hacer DOS cosas en
--   el mismo momento: esta migración y el ajuste de zona del paso 2. Una sola
--   de las dos corre todos los reportes seis horas.
--
-- ── EL PROBLEMA ────────────────────────────────────────────────────────────
-- `invoices.issued_at` es `timestamptz` —guarda un INSTANTE— pero el punto de
-- venta le escribe una cadena SIN ZONA con el reloj de la tablet
-- (`localNowISO()` → «2026-12-04T22:33:40»). El servidor la interpreta en SU
-- zona, que es UTC, así que el instante guardado queda corrido seis horas:
--
--     003110   issued_at  = 2026-12-04T22:33:40      ← dice 22:33
--              created_at = 2026-12-05T04:33:44      ← el instante real
--
-- No es «otra convención»: el valor MIENTE sobre el instante. Funciona de
-- casualidad porque todo lee los dígitos literalmente; se desarma en cuanto se
-- compara con una columna que sí guarda el instante, como `opening_date` de la
-- caja. Eso ya costó ventas fuera del cierre de los turnos que cruzan la noche.
--
-- ── CÓMO SE SABE CUÁLES CORREGIR ───────────────────────────────────────────
-- Por `created_at`, que SÍ es el instante real: en las corridas la diferencia
-- es de ~6 h; en las correctas, de segundos. No se adivina por fecha de
-- despliegue. Medido sobre las últimas 400 facturas: 400 de 400 corridas.

-- ── PASO 0: mirar antes de tocar ───────────────────────────────────────────
-- Correr esto SOLO y guardar el resultado. Es la línea base para comparar.
--
--   SELECT
--     count(*) FILTER (WHERE created_at - issued_at BETWEEN interval '5h30m' AND interval '6h30m') AS corridas,
--     count(*) FILTER (WHERE abs(extract(epoch FROM created_at - issued_at)) < 1800)              AS correctas,
--     count(*) FILTER (WHERE created_at IS NULL OR issued_at IS NULL)                             AS sin_fecha,
--     count(*)                                                                                    AS total
--   FROM invoices;

-- ── PASO 1: respaldo de la columna ─────────────────────────────────────────
-- Barato y es la única vuelta atrás que no depende de un respaldo completo.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS issued_at_antes timestamptz;
UPDATE invoices SET issued_at_antes = issued_at WHERE issued_at_antes IS NULL;

-- ── PASO 2: corregir el instante ───────────────────────────────────────────
-- Solo las filas cuya diferencia con `created_at` delata el corrimiento. Las
-- que ya están bien no se tocan, así que correr esto dos veces NO suma doce
-- horas: a la segunda vuelta ninguna fila califica.
UPDATE invoices
   SET issued_at = issued_at + interval '6 hours'
 WHERE created_at IS NOT NULL
   AND issued_at IS NOT NULL
   AND created_at - issued_at BETWEEN interval '5 hours 30 minutes'
                                  AND interval '6 hours 30 minutes';

-- ── PASO 3: comprobar ──────────────────────────────────────────────────────
-- Después de correr, esto tiene que dar `corridas = 0` y `correctas` ≈ el total
-- que antes era `corridas + correctas`:
--
--   SELECT
--     count(*) FILTER (WHERE created_at - issued_at BETWEEN interval '5h30m' AND interval '6h30m') AS corridas,
--     count(*) FILTER (WHERE abs(extract(epoch FROM created_at - issued_at)) < 1800)              AS correctas
--   FROM invoices;

-- ── PASO 4: LA OTRA MITAD, y sin esto lo de arriba empeora las cosas ───────
-- Hay 54 filtros de fecha sobre `issued_at` repartidos en diez archivos
-- —reportes, contabilidad, costos fijos, planilla, reportes del contador—, y
-- todos comparan contra fechas SIN zona («2026-12-04»). Con el instante
-- corregido, esas comparaciones se leen en UTC y los reportes se corren seis
-- horas: el reporte del día empezaría a las 6 de la tarde de ayer.
--
-- Editar los 54 es la forma más riesgosa de arreglarlo: el que se olvide queda
-- mal y nadie lo nota hasta el cierre de mes. En vez de eso, se le dice al
-- servidor en qué zona vive el negocio, y las 54 comparaciones pasan a estar
-- bien sin tocar una línea:
--
--   ALTER ROLE authenticator SET TimeZone = 'America/Costa_Rica';
--   ALTER ROLE anon          SET TimeZone = 'America/Costa_Rica';
--   ALTER ROLE authenticated SET TimeZone = 'America/Costa_Rica';
--   ALTER ROLE service_role  SET TimeZone = 'America/Costa_Rica';
--   NOTIFY pgrst, 'reload config';
--
-- Con eso:
--   · una fecha sin zona que llega («2026-12-04») se entiende como medianoche
--     DE COSTA RICA, que es lo que el usuario quiso decir;
--   · las fechas que salen vuelven con `-06:00`, así que el navegador las
--     interpreta bien, `crDateTime` las formatea bien y `wallClockDate` —que
--     lee los dígitos— también muestra la hora de Costa Rica.
--
-- Costa Rica no mueve el reloj: UTC−6 todo el año. No hay horario de verano
-- que haga saltar esto dos veces al año.
--
-- ── VUELTA ATRÁS ──────────────────────────────────────────────────────────
--   UPDATE invoices SET issued_at = issued_at_antes WHERE issued_at_antes IS NOT NULL;
--   ALTER ROLE authenticator SET TimeZone = 'UTC';   -- y las otras tres
--   NOTIFY pgrst, 'reload config';
--
-- Cuando lleve un mes andando y los reportes cuadren, se suelta el respaldo:
--   ALTER TABLE invoices DROP COLUMN issued_at_antes;
