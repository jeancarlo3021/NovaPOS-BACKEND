-- EL CONTADOR DE CONSECUTIVOS, CON LA SUCURSAL ESCRITA DE UNA SOLA FORMA.
--
-- ── Qué estaba pasando ─────────────────────────────────────────────────────
-- El contador vive en una fila por (negocio, sucursal, terminal, tipo). La
-- migración 83 sembró esas filas con '001' y '00001', pero el backend después
-- las creaba con el valor CRUDO de la configuración —'1', '2', '50'—, mientras
-- el XML del comprobante SIEMPRE rellena a 3 y 5 dígitos.
--
-- O sea que '1' y '001' son dos filas de contador distintas que producen el
-- MISMO consecutivo de Hacienda. Consecuencias, las dos malas:
--
--  · Un negocio que cambie la sucursal de '001' a '1' (o al revés) arranca un
--    contador nuevo en 1 y vuelve a entregar números ya enviados. Hacienda
--    responde «La numeración consecutiva … ya existe en nuestras bases de
--    datos» y el negocio NO PUEDE FACTURAR. El motivo —cómo se escribió un
--    campo— es invisible desde la caja.
--
--  · Trece negocios quedaron con las DOS filas a la vez, con saldos muy
--    distintos (EL CERRO: 249 y 407; Verduras Rosales: 913 y 1762). Según qué
--    decía la configuración en el momento, se repartían números de una o de
--    otra, y los rangos se pisan.
--
-- Medido antes de escribir esto: 88 de 109 filas estaban crudas, y 13 negocios
-- tenían las dos. Se detectó por «Moto Repuestos San Pablo», con trece tiquetes
-- rechazados seguidos.
--
-- ── Por qué la corrección va ACÁ y no solo en el backend ───────────────────
-- Si se arregla únicamente en el código, entre el despliegue y esta
-- consolidación hay una ventana en la que el código nuevo busca '001', no la
-- encuentra, y arranca de cero: justo el choque que queremos evitar. Haciendo
-- que la función normalice sus propios argumentos, el backend viejo y el nuevo
-- se comportan igual y el orden deja de importar.

-- ── 1) La función normaliza lo que le entra ────────────────────────────────
CREATE OR REPLACE FUNCTION public.next_fe_consecutivo(
  p_tenant   UUID,
  p_tipo     TEXT,
  p_floor    BIGINT DEFAULT 0,
  p_sucursal TEXT   DEFAULT '001',
  p_terminal TEXT   DEFAULT '00001'
) RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_next BIGINT;
  v_suc  TEXT;
  v_ter  TEXT;
BEGIN
  -- Solo dígitos, rellenado, y los últimos 3 / 5: la misma cuenta que hace el
  -- XML. Un campo vacío o con letras cae en la sucursal 001 / terminal 00001,
  -- que es lo que el comprobante habría llevado igual.
  v_suc := LPAD(NULLIF(regexp_replace(COALESCE(p_sucursal, ''), '\D', '', 'g'), ''), 3, '0');
  v_ter := LPAD(NULLIF(regexp_replace(COALESCE(p_terminal, ''), '\D', '', 'g'), ''), 5, '0');
  v_suc := RIGHT(COALESCE(v_suc, '001'), 3);
  v_ter := RIGHT(COALESCE(v_ter, '00001'), 5);

  INSERT INTO public.fe_consecutivos AS f (tenant_id, sucursal, terminal, tipo, last_number)
  VALUES (p_tenant, v_suc, v_ter, p_tipo, GREATEST(p_floor, 1))
  ON CONFLICT (tenant_id, sucursal, terminal, tipo) DO UPDATE
    SET last_number = GREATEST(f.last_number + 1, p_floor),
        updated_at  = NOW()
  RETURNING f.last_number INTO v_next;

  RETURN v_next;
END;
$$;

-- ── 2) Consolidar las filas que ya existen ─────────────────────────────────
-- Gana el MAYOR de los dos saldos, siempre. Bajar un contador es garantizar el
-- choque con lo ya emitido; subirlo solo deja un hueco en la numeración, que es
-- molesto pero no rechaza nada.
WITH consolidado AS (
  SELECT
    tenant_id,
    RIGHT(LPAD(COALESCE(NULLIF(regexp_replace(COALESCE(sucursal, ''), '\D', '', 'g'), ''), '001'), 3, '0'), 3) AS suc,
    RIGHT(LPAD(COALESCE(NULLIF(regexp_replace(COALESCE(terminal, ''), '\D', '', 'g'), ''), '00001'), 5, '0'), 5) AS ter,
    tipo,
    MAX(last_number) AS last_number
  FROM public.fe_consecutivos
  GROUP BY 1, 2, 3, 4
)
INSERT INTO public.fe_consecutivos (tenant_id, sucursal, terminal, tipo, last_number, updated_at)
SELECT tenant_id, suc, ter, tipo, last_number, NOW() FROM consolidado
ON CONFLICT (tenant_id, sucursal, terminal, tipo) DO UPDATE
  SET last_number = GREATEST(public.fe_consecutivos.last_number, EXCLUDED.last_number),
      updated_at  = NOW();

-- Y fuera las filas mal escritas, ya volcadas en la normalizada de arriba.
DELETE FROM public.fe_consecutivos
WHERE sucursal <> RIGHT(LPAD(COALESCE(NULLIF(regexp_replace(COALESCE(sucursal, ''), '\D', '', 'g'), ''), '001'), 3, '0'), 3)
   OR terminal <> RIGHT(LPAD(COALESCE(NULLIF(regexp_replace(COALESCE(terminal, ''), '\D', '', 'g'), ''), '00001'), 5, '0'), 5);

-- ── 3) Que no vuelva a entrar una cruda ────────────────────────────────────
-- La función de arriba ya normaliza, pero `peekConsecutivo` y `forceConsecutivo`
-- escriben la tabla directo. Esto es el cinturón: si alguna vez se cuela otra
-- escritura, falla acá y no seis meses después en un rechazo de Hacienda.
ALTER TABLE public.fe_consecutivos
  DROP CONSTRAINT IF EXISTS fe_consecutivos_formato_chk;
ALTER TABLE public.fe_consecutivos
  ADD CONSTRAINT fe_consecutivos_formato_chk
  CHECK (sucursal ~ '^[0-9]{3}$' AND terminal ~ '^[0-9]{5}$');

NOTIFY pgrst, 'reload schema';
