-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ SELLADO POR NFC (o por QR) CON UN TAG COMÚN                             ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- Una calcomanía NFC en el mostrador con una dirección adentro. El cliente
-- acerca el teléfono, se le abre la página y pide su sello. Funciona en los
-- DOS sistemas sin instalar nada: el iPhone (del XS en adelante) y Android
-- abren solos un tag que lleva una URL. No se usa Web NFC a propósito —existe
-- solo en Chrome de Android, así que dejaría fuera a todos los iPhone—.
--
-- ── El problema de un tag común, dicho de frente ──────────────────────────
--
-- Un NTAG215 cuesta centavos pero es ESTÁTICO: manda siempre la misma
-- dirección. Nada impide que alguien lo toque diez veces en la fila, o que
-- alguien copie el tag y se selle desde la casa.
--
-- Por eso el toque NO suma el sello: crea un sello PENDIENTE que el cajero
-- aprueba de un toque. El tag ahorra el tecleo del código —que es lo lento—,
-- y la persona sigue siendo la que decide, que es lo que no se puede delegar
-- en una calcomanía de treinta centavos.
--
-- Si algún día se pasa a un NTAG 424 DNA (que firma cada toque y no se puede
-- clonar), la aprobación se puede volver automática sin cambiar nada más: la
-- tabla ya guarda de dónde vino cada sello.

-- El token del tag, aparte del `public_slug` del alta: si alguien clona la
-- calcomanía, se rota este y las del alta siguen sirviendo.
ALTER TABLE public.loyalty_programs
  ADD COLUMN IF NOT EXISTS stamp_token TEXT UNIQUE,
  -- Minutos que tienen que pasar entre dos toques de la MISMA tarjeta. Es el
  -- freno barato contra tocar diez veces seguidas.
  ADD COLUMN IF NOT EXISTS stamp_cooldown_min SMALLINT NOT NULL DEFAULT 3;

CREATE TABLE IF NOT EXISTS public.loyalty_pending_stamps (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  program_id  UUID NOT NULL REFERENCES public.loyalty_programs(id) ON DELETE CASCADE,
  card_id     UUID NOT NULL REFERENCES public.loyalty_cards(id) ON DELETE CASCADE,

  -- 'nfc' | 'qr' — de dónde vino el toque. Sirve para saber si la calcomanía
  -- se está usando o la gente sigue dictando el código.
  source      TEXT NOT NULL DEFAULT 'nfc',
  -- 'pendiente' | 'aprobado' | 'rechazado' | 'vencido'
  status      TEXT NOT NULL DEFAULT 'pendiente',

  approved_by UUID,
  approved_at TIMESTAMPTZ,
  movement_id UUID REFERENCES public.loyalty_movements(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_pending_status_ck') THEN
    ALTER TABLE public.loyalty_pending_stamps ADD CONSTRAINT loyalty_pending_status_ck
      CHECK (status IN ('pendiente', 'aprobado', 'rechazado', 'vencido'));
  END IF;
END $$;

-- La consulta de la caja: los pendientes de este negocio, los más nuevos arriba.
CREATE INDEX IF NOT EXISTS loyalty_pending_abiertos_idx
  ON public.loyalty_pending_stamps (tenant_id, created_at DESC)
  WHERE status = 'pendiente';

/**
 * UNA TARJETA NO PUEDE TENER DOS PENDIENTES A LA VEZ.
 *
 * Sin esto, tocar el tag cinco veces mientras el cajero cobra deja cinco
 * solicitudes iguales en pantalla, y aprobarlas todas regala cinco sellos. El
 * índice lo impide en la base, que es donde se impide de verdad: el segundo
 * toque encuentra la suya y le muestra el estado en vez de crear otra.
 */
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_pending_uno_por_tarjeta
  ON public.loyalty_pending_stamps (card_id)
  WHERE status = 'pendiente';

COMMENT ON TABLE public.loyalty_pending_stamps IS
  'Sellos pedidos desde el tag NFC o el QR del mostrador, esperando que el cajero los apruebe.';
COMMENT ON COLUMN public.loyalty_programs.stamp_token IS
  'Token de la dirección que lleva la calcomanía NFC. Se rota si el tag se clona.';
