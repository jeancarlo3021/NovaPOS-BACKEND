-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ RESERVACIONES DE MESA                                                    ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- Reservar una mesa para una hora. No confundir con `reservations`, que son los
-- APARTADOS de mercadería (un cliente deja un abono y se le guarda un
-- producto): eso es plata adelantada sobre inventario, esto es un lugar y una
-- hora. Comparten la palabra en español y nada más.
--
-- Lo que un restaurante necesita saber de una reserva es poco y siempre lo
-- mismo: a nombre de quién, cuántas personas, a qué hora, y en qué mesa —si ya
-- se decidió—. Todo lo demás (el depósito, el menú acordado, la ocasión) cabe
-- en la nota.

CREATE TABLE IF NOT EXISTS public.table_reservations (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,

  -- A nombre de quién. El teléfono es lo único que sirve para avisar que la
  -- mesa está lista o para preguntar si todavía vienen, así que se guarda
  -- aparte y no dentro de la nota.
  customer_name  TEXT NOT NULL,
  customer_phone TEXT,
  people         INT  NOT NULL DEFAULT 2,

  -- CUÁNDO. Con zona horaria: un restaurante de frontera que cambie de zona
  -- seguiría teniendo las reservas en la hora correcta, y el servidor no tiene
  -- por qué adivinar en qué hora está escrita.
  reserved_at    TIMESTAMPTZ NOT NULL,

  -- La mesa, cuando ya se eligió. Es el id del elemento del MAPA del salón, que
  -- vive en `settings` (type = 'tables-map') y no en una tabla: por eso es TEXT
  -- y no una llave foránea. Nulo = reserva tomada sin asignar mesa todavía, que
  -- es como entran casi todas por teléfono.
  table_id       TEXT,
  table_label    TEXT,

  --  pendiente  → tomada, el cliente no ha llegado
  --  sentada    → llegó y se le dio la mesa
  --  no_llego   → pasó la hora y no apareció (es el dato que dice a quién no
  --               conviene reservarle de nuevo un sábado)
  --  cancelada  → avisó que no viene
  status         TEXT NOT NULL DEFAULT 'pendiente'
                 CHECK (status IN ('pendiente', 'sentada', 'no_llego', 'cancelada')),

  notes          TEXT,
  -- Quién la tomó, para poder preguntarle.
  created_by     UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- La consulta que se hace todo el día: «¿qué hay reservado para hoy?», en
-- orden de hora. Es la única forma en que alguien mira esta tabla.
CREATE INDEX IF NOT EXISTS table_reservations_dia
  ON public.table_reservations (tenant_id, reserved_at);

-- Y la del encabezado: cuántas pendientes hay. Parcial porque las sentadas y
-- las canceladas no se cuentan y son la mayoría al final del día.
CREATE INDEX IF NOT EXISTS table_reservations_pendientes
  ON public.table_reservations (tenant_id, reserved_at)
  WHERE status = 'pendiente';

ALTER TABLE public.table_reservations ENABLE ROW LEVEL SECURITY;

-- El backend entra con la llave de servicio y filtra por tenant en cada
-- consulta, igual que el resto del sistema.
DROP POLICY IF EXISTS table_reservations_service ON public.table_reservations;
CREATE POLICY table_reservations_service ON public.table_reservations
  FOR ALL USING (true) WITH CHECK (true);

COMMENT ON TABLE public.table_reservations IS
  'Reservaciones de MESA (lugar y hora). Los apartados de mercadería son `reservations`.';
COMMENT ON COLUMN public.table_reservations.table_id IS
  'Id del elemento del mapa del salón (settings type=tables-map). TEXT, no FK: el mapa no es una tabla.';
