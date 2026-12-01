-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ PROGRAMA DE PUNTOS Y SELLOS                                             ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- La tarjeta de cartón con diez casillas, pero en el sistema: cada compra suma
-- un sello (o puntos), y al llegar a la meta hay un premio.
--
-- Pensado para venderse SOLO, sin el resto del sistema. Un negocio que no usa
-- el punto de venta tiene que poder comprar nada más esto: por eso sumar un
-- sello no depende de una factura —se puede hacer a mano, escaneando el código
-- del cliente— y la tarjeta del cliente vive en una página pública que no
-- necesita cuenta ni app.
--
-- Las billeteras de Apple y Google vienen después; esta tabla ya les deja el
-- lugar (`wallet_apple_serial`, `wallet_google_id`, `wallet_push_token`) para
-- que agregarlas no sea otra migración sobre datos que ya están vivos.

-- ── El programa: uno por negocio ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.loyalty_programs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  name          TEXT NOT NULL DEFAULT 'Tarjeta de cliente',

  -- 'sellos' = diez casillas, una por compra. 'puntos' = según el monto.
  mode          TEXT NOT NULL DEFAULT 'sellos',

  -- ── Modo sellos ──
  -- Cuántos sellos son la tarjeta llena.
  stamps_goal   SMALLINT NOT NULL DEFAULT 10,
  -- Compra mínima para ganarse un sello. 0 = cualquier compra.
  min_purchase  NUMERIC(12,2) NOT NULL DEFAULT 0,

  -- ── Modo puntos ──
  -- Cuántos colones de compra valen UN punto. 1000 = un punto por cada ₡1.000.
  colones_per_point NUMERIC(12,2) NOT NULL DEFAULT 1000,
  -- Cuántos puntos son la meta.
  points_goal   INTEGER NOT NULL DEFAULT 100,

  -- ── El premio ──
  reward_text   TEXT NOT NULL DEFAULT 'Un café gratis',
  -- Si el premio es un producto del catálogo, el canje se puede registrar como
  -- una venta en ₡0 y el inventario cuadra solo.
  reward_product_id UUID REFERENCES public.products(id) ON DELETE SET NULL,

  -- ── El diseño de la tarjeta (para la billetera y para la página) ──
  -- { color, color_texto, logo_url, icono_sello }
  design        JSONB NOT NULL DEFAULT '{}'::jsonb,

  -- Los puntos vencen a los N días sin actividad. NULL = no vencen.
  expires_days  INTEGER,

  -- Dirección pública para darse de alta (el QR de la caja).
  public_slug   TEXT UNIQUE,

  is_active     BOOLEAN NOT NULL DEFAULT TRUE,

  -- Contadores de la página de alta: cuántos la abrieron y cuántos terminaron.
  -- Los dos juntos dicen si el QR se está escaneando y si convence: 300 vistas
  -- y 4 altas es un problema de la página, no de la gente.
  signup_views  INTEGER NOT NULL DEFAULT 0,
  signups       INTEGER NOT NULL DEFAULT 0,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_programs_mode_ck') THEN
    ALTER TABLE public.loyalty_programs ADD CONSTRAINT loyalty_programs_mode_ck
      CHECK (mode IN ('sellos', 'puntos'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_programs_metas_ck') THEN
    ALTER TABLE public.loyalty_programs ADD CONSTRAINT loyalty_programs_metas_ck
      CHECK (stamps_goal BETWEEN 1 AND 100
             AND points_goal BETWEEN 1 AND 1000000
             AND colones_per_point > 0);
  END IF;
END $$;

-- Un programa activo por negocio. Dos programas activos a la vez dejarían al
-- cajero eligiendo cuál sella, que es exactamente lo que no debe pasar en una
-- caja con fila.
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_programs_uno_activo
  ON public.loyalty_programs (tenant_id) WHERE is_active;

-- ── La tarjeta de cada cliente ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.loyalty_cards (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  program_id    UUID NOT NULL REFERENCES public.loyalty_programs(id) ON DELETE CASCADE,

  -- El cliente del catálogo, SI existe. Puede no existir: la gracia del QR en
  -- la caja es que no hay que pedirle los datos a nadie para empezar.
  customer_id   UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  holder_name   TEXT,
  holder_phone  TEXT,

  -- Código corto, dictable por teléfono. Sin letras que se confunden.
  code          TEXT NOT NULL,

  -- El saldo de HOY. Los movimientos son la verdad; esto es el acumulado que
  -- se lee en la caja sin sumar cien filas.
  stamps        INTEGER NOT NULL DEFAULT 0,
  points        INTEGER NOT NULL DEFAULT 0,
  -- Lo ganado y lo canjeado desde siempre, para el reporte.
  total_earned  INTEGER NOT NULL DEFAULT 0,
  total_redeemed INTEGER NOT NULL DEFAULT 0,
  rewards_given SMALLINT NOT NULL DEFAULT 0,

  -- Contadores: cuántas veces el cliente abrió su tarjeta y cuántas se escaneó
  -- en la caja. Una tarjeta con 0 escaneos en dos meses es una tarjeta muerta.
  views         INTEGER NOT NULL DEFAULT 0,
  scans         INTEGER NOT NULL DEFAULT 0,

  -- Lugar reservado para las billeteras (Apple / Google), que vienen después.
  wallet_apple_serial TEXT,
  wallet_google_id    TEXT,
  wallet_push_token   TEXT,

  last_activity TIMESTAMPTZ,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- El código es la llave que se teclea en la caja: tiene que ser único.
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_cards_code_idx
  ON public.loyalty_cards (tenant_id, code);
-- Un cliente del catálogo no puede tener dos tarjetas del mismo programa.
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_cards_cliente_idx
  ON public.loyalty_cards (program_id, customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS loyalty_cards_tenant_idx
  ON public.loyalty_cards (tenant_id, is_active);
CREATE INDEX IF NOT EXISTS loyalty_cards_phone_idx
  ON public.loyalty_cards (tenant_id, holder_phone);

-- ── Cada sello y cada canje ───────────────────────────────────────────────
-- Sin esto no hay forma de contestar «¿por qué tengo 6 y no 7?», que es la
-- única pregunta que se le hace a un programa de puntos.
CREATE TABLE IF NOT EXISTS public.loyalty_movements (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  card_id     UUID NOT NULL REFERENCES public.loyalty_cards(id) ON DELETE CASCADE,

  -- 'gana' | 'canje' | 'ajuste' | 'vence'
  kind        TEXT NOT NULL,
  -- Sellos o puntos, según el modo del programa. Negativo en canjes y en
  -- ajustes hacia abajo.
  amount      INTEGER NOT NULL,
  -- Saldo DESPUÉS del movimiento: así el historial se lee sin ir sumando.
  balance_after INTEGER NOT NULL,

  -- La venta que lo originó, si vino de una venta.
  invoice_id  UUID REFERENCES public.invoices(id) ON DELETE SET NULL,
  invoice_total NUMERIC(14,2),
  note        TEXT,
  created_by  UUID,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS loyalty_movements_card_idx
  ON public.loyalty_movements (card_id, created_at DESC);

/**
 * UNA VENTA SUMA UNA SOLA VEZ.
 *
 * Es la garantía que importa. Si el cobro se reintenta, si alguien toca dos
 * veces, o si la venta pasa por dos caminos (el POS normal y el electrónico),
 * el cliente no puede quedar con dos sellos por la misma compra — y al revés,
 * tampoco se le puede quitar uno que ya vio en su tarjeta.
 *
 * El índice lo hace imposible en la base, que es el único lugar donde dos
 * procesos a la vez se pueden frenar de verdad.
 */
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_movements_una_por_venta
  ON public.loyalty_movements (card_id, invoice_id)
  WHERE invoice_id IS NOT NULL AND kind = 'gana';

COMMENT ON TABLE public.loyalty_programs IS
  'Programa de sellos o puntos del negocio. Se vende aparte del resto del sistema.';
COMMENT ON COLUMN public.loyalty_programs.colones_per_point IS
  'Colones de compra que valen un punto. 1000 = un punto por cada mil colones.';
COMMENT ON COLUMN public.loyalty_cards.code IS
  'Código corto que se dicta por teléfono y se escanea en la caja. Único por negocio.';
