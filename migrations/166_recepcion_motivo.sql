-- ════════════════════════════════════════════════════════════════════════════
-- POR QUÉ UN CORREO NO CARGÓ SU FACTURA
-- ════════════════════════════════════════════════════════════════════════════
--
-- `recepcion_correos_vistos` guardaba un sí/no: el correo tenía comprobante o
-- no lo tenía. Con eso, un correo que no cargó podía ser cuatro cosas muy
-- distintas y había que adivinar cuál:
--
--   · no traía ningún adjunto XML,
--   · traía un XML que no es un comprobante (una respuesta de Hacienda, un
--     mensaje receptor),
--   · traía un comprobante de OTRA cédula —no es de ningún negocio del
--     sistema—, o
--   · se cayó al guardarlo.
--
-- La pregunta del cliente es siempre la misma —«¿por qué esta factura no
-- apareció?»— y sin el motivo no hay forma de contestarla sin abrir el buzón a
-- mano, correo por correo.
--
-- Todo opcional: el cursor funciona igual sin estas columnas, y el código sabe
-- volver a anotar sin ellas si la migración no se corrió.

ALTER TABLE recepcion_correos_vistos
  ADD COLUMN IF NOT EXISTS motivo     text,     -- ok | duplicado | otra-cedula | sin-xml | xml-no-comprobante | error-al-guardar
  ADD COLUMN IF NOT EXISTS asunto     text,
  ADD COLUMN IF NOT EXISTS remitente  text,
  ADD COLUMN IF NOT EXISTS adjuntos   integer,
  ADD COLUMN IF NOT EXISTS xmls       integer;

-- Para encontrar rápido los que no cargaron, que es la única consulta que de
-- verdad se hace sobre esta tabla.
CREATE INDEX IF NOT EXISTS recepcion_vistos_motivo_idx
  ON recepcion_correos_vistos (motivo, visto_at DESC);
