-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ LOS DATOS CON LOS QUE SE LE PUEDE ESCRIBIR AL CLIENTE                   ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- La tarjeta se sacaba sin dar nada: nombre y teléfono, los dos opcionales. Eso
-- servía para sellar, pero deja un programa de fidelidad que NO puede hacer lo
-- único que lo hace rentable — volver a traer al cliente—. Sin correo no hay a
-- dónde mandarle «te faltan dos sellos», y sin fecha de nacimiento no hay
-- cumpleaños que saludar, que es el mensaje que más se abre de todos.
--
-- El teléfono se queda como estaba: sigue sirviendo para recuperar la tarjeta.

ALTER TABLE public.loyalty_cards
  ADD COLUMN IF NOT EXISTS holder_email TEXT,
  ADD COLUMN IF NOT EXISTS holder_birthdate DATE;

COMMENT ON COLUMN public.loyalty_cards.holder_email IS
  'Correo del titular. Identifica la tarjeta al darse de alta y es por donde van los recordatorios.';
COMMENT ON COLUMN public.loyalty_cards.holder_birthdate IS
  'Fecha de nacimiento del titular, para el saludo de cumpleaños. Solo mes y día se usan.';

-- Una tarjeta por correo DENTRO de cada programa.
--
-- Es lo que hace que escanear el QR dos veces devuelva la tarjeta que ya tiene
-- en vez de una nueva en cero. Parcial, porque el correo sigue pudiendo ser
-- nulo: las tarjetas que el negocio da en caja no lo piden.
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_cards_correo_idx
  ON public.loyalty_cards (program_id, lower(holder_email))
  WHERE holder_email IS NOT NULL;

-- Buscar «los que cumplen años hoy» sin leer la tabla entera.
CREATE INDEX IF NOT EXISTS loyalty_cards_cumple_idx
  ON public.loyalty_cards (
    (EXTRACT(MONTH FROM holder_birthdate)),
    (EXTRACT(DAY FROM holder_birthdate))
  )
  WHERE holder_birthdate IS NOT NULL;

NOTIFY pgrst, 'reload schema';
