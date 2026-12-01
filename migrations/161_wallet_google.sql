-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ PREPARACIÓN PARA GOOGLE WALLET                                          ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- Google tiene dos piezas y calzan exactamente con las nuestras:
--
--  · **LoyaltyClass**  — la plantilla del programa (nombre, logo, colores,
--    premio). Una por NEGOCIO.  ⇄ `loyalty_programs`
--  · **LoyaltyObject** — la tarjeta de una persona, con su saldo y su código.
--    Una por CLIENTE.          ⇄ `loyalty_cards`
--
-- La migración 158 ya dejó `loyalty_cards.wallet_google_id` previendo esto, así
-- que acá solo falta el lado del programa.
--
-- Las credenciales NO van en la base: son de la plataforma, no de cada
-- negocio, y viven en el `.env` del servidor
-- (`GOOGLE_WALLET_ISSUER_ID`, `GOOGLE_WALLET_SA_EMAIL`, `GOOGLE_WALLET_SA_KEY`).
-- Una llave privada en una tabla que leen cien consultas es una llave que
-- tarde o temprano sale en un volcado.

ALTER TABLE public.loyalty_programs
  -- El id de la clase en Google: `<issuer>.prog-<id>`. Se guarda para saber si
  -- ya se creó y para no tener que recalcularlo en cada llamada.
  ADD COLUMN IF NOT EXISTS wallet_google_class_id TEXT,
  -- Cuándo se sincronizó por última vez. Si el negocio cambia el logo o el
  -- color, esta fecha dice si Google ya lo sabe.
  ADD COLUMN IF NOT EXISTS wallet_google_synced_at TIMESTAMPTZ;

COMMENT ON COLUMN public.loyalty_programs.wallet_google_class_id IS
  'Id de la LoyaltyClass en Google Wallet. Las credenciales van en el .env, no acá.';
