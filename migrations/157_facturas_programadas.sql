-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ FACTURAS PROGRAMADAS (lo que se cobra todos los meses igual)            ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- El alquiler de un local, el mantenimiento, la cuota de un servicio, el
-- contrato de una ruta. Hoy alguien se acuerda el día 1, abre el POS, arma la
-- misma venta del mes pasado y la emite. Cuando se olvida, no se factura;
-- cuando se acuerda tarde, la factura queda con fecha de otro mes.
--
-- Las líneas se guardan COPIADAS, no por referencia al producto. A propósito:
-- una programación de alquiler a ₡180.000 no puede cambiar de monto porque
-- alguien le tocó el precio a un producto del catálogo. Si el alquiler sube, se
-- edita la programación — que es una decisión, no un efecto secundario.

CREATE TABLE IF NOT EXISTS public.recurring_invoices (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  -- Cómo se le llama en la lista ("Alquiler local Paseo Colón").
  name          TEXT NOT NULL,
  customer_id   UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  customer_name TEXT,

  -- Las líneas, copiadas: [{ product_id?, name, quantity, unit_price, iva_rate,
  -- cabys_code?, unit?, discount_percent? }]
  items         JSONB NOT NULL,
  -- 'ticket' = tiquete CORRIENTE: una venta normal, que no va a Hacienda. Es el
  -- que usa el 98% de las ventas del sistema y el único que sirve en un negocio
  -- sin facturación electrónica, así que es el valor por omisión. Los otros dos
  -- son 'factura_electronica' y 'tiquete_electronico'.
  document_type TEXT NOT NULL DEFAULT 'ticket',
  payment_method TEXT NOT NULL DEFAULT 'credit',
  notes         TEXT,

  -- Cada cuánto. `day_of_month` 0 = el último día del mes; nulo en semanales.
  frequency     TEXT NOT NULL DEFAULT 'mensual',
  day_of_month  SMALLINT,
  -- Cuándo toca la próxima. Es el corazón de todo: el cron mira esta columna.
  next_run      DATE NOT NULL,
  last_run      DATE,
  -- Hasta cuándo, o cuántas veces. Las dos son opcionales; cualquiera termina.
  end_on        DATE,
  max_runs      SMALLINT,
  runs_done     SMALLINT NOT NULL DEFAULT 0,

  -- 'active' | 'paused' | 'ended' | 'review'  ('review' = quedó muy atrasada)
  status        TEXT NOT NULL DEFAULT 'active',
  -- ¿Se manda a Hacienda sola, o se crea y espera que alguien la revise?
  -- Por omisión NO se emite: una factura electrónica que sale sola se anula con
  -- nota de crédito, no con un botón de deshacer.
  auto_emit     BOOLEAN NOT NULL DEFAULT FALSE,
  -- ¿Descuenta existencias? Una cuota de servicio no mueve inventario.
  discount_stock BOOLEAN NOT NULL DEFAULT FALSE,
  -- Lo último que pasó, en palabras, para la lista.
  last_result   TEXT,

  created_by    UUID,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'recurring_invoices_freq_ck') THEN
    ALTER TABLE public.recurring_invoices ADD CONSTRAINT recurring_invoices_freq_ck
      CHECK (frequency IN ('semanal','quincenal','mensual','bimensual','trimestral','anual'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'recurring_invoices_status_ck') THEN
    ALTER TABLE public.recurring_invoices ADD CONSTRAINT recurring_invoices_status_ck
      CHECK (status IN ('active','paused','ended','review'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'recurring_invoices_day_ck') THEN
    ALTER TABLE public.recurring_invoices ADD CONSTRAINT recurring_invoices_day_ck
      CHECK (day_of_month IS NULL OR (day_of_month >= 0 AND day_of_month <= 31));
  END IF;
END $$;

-- La consulta del cron: las activas que ya les tocaba, de todos los negocios.
CREATE INDEX IF NOT EXISTS recurring_invoices_due_idx
  ON public.recurring_invoices (next_run)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS recurring_invoices_tenant_idx
  ON public.recurring_invoices (tenant_id, status);

-- ── El registro de cada vuelta ────────────────────────────────────────────
-- Sin esto no hay forma de contestar «¿por qué no salió la de marzo?», que es
-- la única pregunta que se le hace a algo que trabaja solo.
CREATE TABLE IF NOT EXISTS public.recurring_invoice_runs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recurring_id UUID NOT NULL REFERENCES public.recurring_invoices(id) ON DELETE CASCADE,
  tenant_id    UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  ran_on       DATE NOT NULL,
  invoice_id   UUID REFERENCES public.invoices(id) ON DELETE SET NULL,
  invoice_number TEXT,
  -- 'emitida' | 'creada' (sin enviar a Hacienda) | 'error' | 'omitida'
  result       TEXT NOT NULL,
  detail       TEXT,
  -- Quién la corrió: nulo = el cron.
  ran_by       UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS recurring_runs_idx
  ON public.recurring_invoice_runs (recurring_id, created_at DESC);

/**
 * UNA SOLA FACTURA POR PROGRAMACIÓN Y POR FECHA.
 *
 * Es la garantía que importa de verdad. Si el cron se dispara dos veces —dos
 * instancias del servidor, un reintento del programador externo, alguien que
 * toca «correr ahora» mientras el cron está corriendo— el cliente recibe dos
 * facturas por el mismo mes, y eso se arregla con nota de crédito.
 *
 * El índice único lo hace imposible a nivel de base, que es el único lugar
 * donde una carrera entre dos procesos se puede impedir de verdad: el segundo
 * insert falla y esa vuelta no emite nada.
 */
CREATE UNIQUE INDEX IF NOT EXISTS recurring_runs_una_por_fecha
  ON public.recurring_invoice_runs (recurring_id, ran_on)
  WHERE result IN ('emitida', 'creada');

COMMENT ON TABLE public.recurring_invoices IS
  'Facturas que salen solas cada cierto tiempo (alquileres, cuotas, mantenimientos).';
COMMENT ON COLUMN public.recurring_invoices.auto_emit IS
  'Solo aplica a los comprobantes electrónicos. FALSE = se crea la factura y '
  'espera revisión. TRUE = se manda a Hacienda sola. En un tiquete corriente '
  'no significa nada y se guarda en FALSE.';
COMMENT ON COLUMN public.recurring_invoices.day_of_month IS
  '0 = el último día del mes. 1-31 se recorta al último día que exista.';
