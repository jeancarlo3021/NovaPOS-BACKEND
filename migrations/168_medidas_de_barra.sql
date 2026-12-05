-- MEDIDAS CON PRECIO PROPIO: el trago por shot, por 1/4, por 1/2 o por botella.
--
-- En un bar el mismo ron se vende en cinco tamaños y cada uno tiene su precio:
-- shot ₡1.500, 1/4 ₡5.000, 1/2 ₡9.000, botella ₡16.000. Eso no es un «extra»
-- que suma al plato, es el precio del trago.
--
-- Los grupos de modificadores ya saben pedir UNA opción obligatoria y ya viajan
-- con la línea hasta el tiquete y la comanda, así que las medidas se montan
-- sobre ellos. Lo único que les faltaba es cómo leer el precio de la opción:
--
--   price_mode = 'delta'   → como siempre: SUMA al precio del plato (+₡500 queso)
--   price_mode = 'medida'  → es el precio FINAL de la línea (shot = ₡1.500)
--
-- Por omisión 'delta', así que nada de lo que ya existe cambia de precio.
ALTER TABLE product_modifier_groups
  ADD COLUMN IF NOT EXISTS price_mode TEXT NOT NULL DEFAULT 'delta';

-- Un valor fuera de los dos no significaría nada y haría cobrar mal.
DO $$
BEGIN
  ALTER TABLE product_modifier_groups
    ADD CONSTRAINT product_modifier_groups_price_mode_chk
    CHECK (price_mode IN ('delta', 'medida'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
