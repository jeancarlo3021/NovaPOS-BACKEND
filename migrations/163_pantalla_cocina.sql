-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ PANTALLA DE COCINA                                                       ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- Hasta hoy la comanda existía SOLO en papel. Eso tiene tres problemas que no
-- se arreglan con una impresora mejor:
--
--  · El papel se moja, se cae y se pierde, y cuando se pierde no queda rastro
--    de que ese pedido existió.
--  · Nadie sabe cuánto lleva esperando un plato. La cocina lo sabe de memoria
--    y la memoria se cae justo cuando hay cola, que es cuando importa.
--  · Si la impresora se queda sin cinta, la cocina no se enteró del pedido y
--    el salón cree que sí.
--
-- Esta tabla guarda la MISMA comanda que se imprime, para que se pueda ver en
-- una pantalla. No reemplaza el papel: los dos salen del mismo lugar, así que
-- un restaurante puede tener los dos, solo papel, o solo pantalla.

CREATE TABLE IF NOT EXISTS public.kitchen_tickets (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,

  -- El día del NEGOCIO, en hora de Costa Rica. Sin esto, la pantalla a las
  -- 18:05 empezaría a mostrar las comandas de «mañana» (en UTC ya lo es).
  day         DATE NOT NULL,

  -- La referencia legible de la cuenta («M4-1432»): lo mismo que dice el papel.
  -- Es lo que permite cotejar la pantalla con un tiquete que alguien trae en la
  -- mano.
  ref         TEXT,

  -- A qué estación le toca. Es el nombre de la impresora/estación («Cocina»,
  -- «Barra», «Parrilla»), para que cada pantalla muestre lo suyo: la barra no
  -- tiene por qué ver los platos fuertes. Nulo = una sola cocina.
  station     TEXT,

  -- Lo que la cocina lee de lejos antes que nada.
  table_info  TEXT,
  order_number TEXT,
  bipper      TEXT,
  waiter      TEXT,
  round       INT,
  -- 'aca' | 'llevar' | 'mesa': cambia el trabajo (se empaca o se monta).
  service_mode TEXT,

  -- LOS PLATOS, con sus detalles ya clasificados y en orden (término,
  -- acompañamientos, lo que no lleva). Se guarda el resultado y no el texto
  -- crudo para que la pantalla muestre exactamente lo que dice el papel: si
  -- cada lado los clasificara, un día dirían cosas distintas.
  --
  -- Forma: [{ name, quantity, detalles: [{ clase, texto }] }]
  items       JSONB NOT NULL DEFAULT '[]'::jsonb,

  --  pendiente   → entró y nadie la tomó
  --  preparando  → alguien la está haciendo
  --  listo       → se puede servir
  --  entregado   → salió de la cocina (sale de la pantalla)
  status      TEXT NOT NULL DEFAULT 'pendiente'
              CHECK (status IN ('pendiente', 'preparando', 'listo', 'entregado')),

  -- De dónde vino, para saber a quién reclamarle: 'salon', 'mesas', 'pos',
  -- 'ventanita'.
  source      TEXT,

  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Cuándo la tomaron y cuándo quedó lista. Son los dos instantes con los que
  -- se puede responder «¿cuánto tarda un casado?», que hoy nadie sabe.
  started_at  TIMESTAMPTZ,
  ready_at    TIMESTAMPTZ
);

-- La consulta de la pantalla: lo de hoy que sigue vivo, lo más viejo primero
-- (el que lleva más esperando se cocina antes).
CREATE INDEX IF NOT EXISTS kitchen_tickets_fila
  ON public.kitchen_tickets (tenant_id, day, created_at);

-- Y por estación, para la pantalla de la barra.
CREATE INDEX IF NOT EXISTS kitchen_tickets_estacion
  ON public.kitchen_tickets (tenant_id, day, station)
  WHERE status <> 'entregado';

ALTER TABLE public.kitchen_tickets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS kitchen_tickets_service ON public.kitchen_tickets;
CREATE POLICY kitchen_tickets_service ON public.kitchen_tickets
  FOR ALL USING (true) WITH CHECK (true);

COMMENT ON TABLE public.kitchen_tickets IS
  'La comanda que se ve en pantalla. Es la misma que se imprime: las dos salen de printComandas.';
COMMENT ON COLUMN public.kitchen_tickets.items IS
  'Platos con sus detalles YA clasificados y ordenados (término, acompañamientos, sin X).';
