-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ EL PREMIO: un texto, un PRODUCTO del inventario, o un DESCUENTO          ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- El premio era un texto libre («un café gratis»), y con eso el canje no podía
-- hacer nada más que anotarse: el cajero tenía que acordarse de regalar el
-- café a mano, y el inventario nunca se enteraba de que salió uno.
--
-- Con las tres formas, el canje puede HACER lo que promete:
--
--  · `producto`  → el premio entra al carrito en ₡0 y el inventario baja solo.
--                  Es la única forma de que el costo del programa aparezca en
--                  los reportes en vez de ser plata que desaparece.
--  · `descuento` → un porcentaje o un monto sobre la venta de ese momento.
--  · `texto`     → lo de antes, para lo que no está en el catálogo (un lavado
--                  gratis, media hora más de cancha).
--
-- `reward_product_id` ya existía desde la 158 y se sigue usando.

ALTER TABLE public.loyalty_programs
  ADD COLUMN IF NOT EXISTS reward_type TEXT NOT NULL DEFAULT 'texto',
  -- Porcentaje de descuento sobre la venta (0–100).
  ADD COLUMN IF NOT EXISTS reward_discount_pct NUMERIC(5,2),
  -- O un monto fijo en colones.
  ADD COLUMN IF NOT EXISTS reward_discount_amount NUMERIC(12,2);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_programs_reward_type_ck') THEN
    ALTER TABLE public.loyalty_programs ADD CONSTRAINT loyalty_programs_reward_type_ck
      CHECK (reward_type IN ('texto', 'producto', 'descuento'));
  END IF;
  -- Un descuento del 150% devolvería plata. Un monto negativo, también.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_programs_reward_desc_ck') THEN
    ALTER TABLE public.loyalty_programs ADD CONSTRAINT loyalty_programs_reward_desc_ck
      CHECK ((reward_discount_pct IS NULL OR (reward_discount_pct > 0 AND reward_discount_pct <= 100))
         AND (reward_discount_amount IS NULL OR reward_discount_amount > 0));
  END IF;
END $$;

-- ── Qué se entregó en cada canje ──────────────────────────────────────────
-- El programa puede cambiar de premio mañana; lo que se entregó ayer fue lo de
-- ayer. Si no se guarda acá, el historial de canjes diría el premio de HOY
-- para todos, y el cliente que reclama tendría razón.
ALTER TABLE public.loyalty_movements
  ADD COLUMN IF NOT EXISTS reward_type TEXT,
  ADD COLUMN IF NOT EXISTS reward_detail JSONB;

COMMENT ON COLUMN public.loyalty_programs.reward_type IS
  'texto | producto (entra al carrito en ₡0 y baja el inventario) | descuento (% o monto).';
COMMENT ON COLUMN public.loyalty_movements.reward_detail IS
  'Copia de lo que se entregó en ESE canje. El programa puede cambiar después.';
