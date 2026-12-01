-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ EXONERACIÓN DEL IVA, OTROS CARGOS Y PLAZO REAL DE CRÉDITO               ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- Tres cosas que el comprobante electrónico pide y no había dónde guardar:
--
--  1. La EXONERACIÓN del cliente. Hay clientes que por ley no pagan IVA (una
--     institución pública, zona franca, un diplomático, un proyecto con
--     exención de Hacienda). No es un descuento: el precio no cambia, lo que
--     baja es el impuesto, y el comprobante tiene que decir CON QUÉ DOCUMENTO
--     se autorizó. Sin esto había que cobrarle el IVA completo —y el cliente lo
--     reclama con razón— o ponerle tarifa 0, que declara una venta EXENTA, que
--     es otra cosa, y deja la exoneración sin respaldo.
--
--  2. El PLAZO de la venta a crédito. Iba fijo en 30 días para todos. Los datos
--     reales tienen clientes de 30 y de 60, y el plazo es justamente lo que
--     dice cuándo se vuelve exigible el cobro.
--
--  3. OTROS CARGOS del comprobante. El caso de todos los días es el servicio
--     10% del restaurante, que en Hacienda tiene su propio renglón (código 05)
--     y acá viajaba como una línea de producto, con un CAByS que no le
--     corresponde.
--
-- Todo con `IF NOT EXISTS`: la migración se puede correr dos veces.

-- ── 1) Exoneración y plazo, en el cliente ─────────────────────────────────
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS exoneration_type        TEXT,
  ADD COLUMN IF NOT EXISTS exoneration_number      TEXT,
  ADD COLUMN IF NOT EXISTS exoneration_institution TEXT,
  -- Nombre escrito a mano, solo cuando la institución es «99 Otros».
  ADD COLUMN IF NOT EXISTS exoneration_institution_other TEXT,
  ADD COLUMN IF NOT EXISTS exoneration_date        DATE,
  ADD COLUMN IF NOT EXISTS exoneration_percent     NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS exoneration_article     TEXT,
  -- Hasta cuándo vale. NO es un campo de Hacienda: es para no aplicar una
  -- exoneración vencida, que es un impuesto cobrado de menos sin respaldo.
  ADD COLUMN IF NOT EXISTS exoneration_expires_on  DATE,
  -- Días de plazo de sus ventas a crédito.
  ADD COLUMN IF NOT EXISTS credit_days             INTEGER;

-- El porcentaje tiene que ser un porcentaje. Un 150% de exoneración dejaría un
-- impuesto negativo en el comprobante.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'customers_exoneration_percent_ck'
  ) THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_exoneration_percent_ck
      CHECK (exoneration_percent IS NULL
             OR (exoneration_percent >= 0 AND exoneration_percent <= 100));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'customers_credit_days_ck'
  ) THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_credit_days_ck
      CHECK (credit_days IS NULL OR (credit_days > 0 AND credit_days <= 365));
  END IF;
END $$;

-- ── 2) Lo que se exoneró y lo que se cargó, en la factura ─────────────────
-- Se guarda en la factura y no se recalcula: la exoneración del cliente puede
-- cambiar o vencer, y el comprobante que ya salió declaró lo que declaró.
ALTER TABLE public.invoices
  -- Impuesto que se dejó de cobrar por la exoneración.
  ADD COLUMN IF NOT EXISTS exoneration_amount NUMERIC(14,5),
  -- Copia de la exoneración con la que se emitió (tipo, número, institución,
  -- fecha, porcentaje), para poder reimprimir y para que el contador la vea.
  ADD COLUMN IF NOT EXISTS exoneration_detail JSONB,
  -- Otros cargos del comprobante: [{ type, detail, amount, percent }].
  ADD COLUMN IF NOT EXISTS other_charges      JSONB,
  ADD COLUMN IF NOT EXISTS other_charges_total NUMERIC(14,5);

COMMENT ON COLUMN public.customers.exoneration_percent IS
  'Porcentaje del IVA exonerado (0–100). El precio NO cambia: cambia el impuesto.';
COMMENT ON COLUMN public.invoices.exoneration_amount IS
  'Impuesto que se dejó de cobrar por exoneración (MontoExoneracion de Hacienda).';
COMMENT ON COLUMN public.invoices.other_charges_total IS
  'Suma de los otros cargos del comprobante (servicio 10%, timbres). Sin IVA.';
