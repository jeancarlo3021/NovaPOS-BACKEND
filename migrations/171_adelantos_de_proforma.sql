-- ADELANTOS SOBRE UNA COTIZACIÓN: «pagado tanto, falta tanto».
--
-- Una proforma se cotiza y se pasa a venta, pero entre las dos cosas el cliente
-- deja un adelanto —para que le encarguen el repuesto, para apartar el trabajo—
-- y hoy esa plata no tiene dónde anotarse. El cajero la recibe, la mete al
-- cajón y la lleva en un papel: al cerrar la caja sobra efectivo que el arqueo
-- no explica, y cuando el cliente vuelve nadie sabe cuánto había dejado.
--
-- Se copia la forma de los APARTADOS (`reservation_payments`), que resuelven
-- exactamente esto y ya entran al cierre de caja. Una tabla de abonos y no una
-- columna `adelanto`, por tres razones que se pagan caras después:
--   · Un adelanto se puede dar en dos veces, y con una sola columna el segundo
--     pisa al primero o hay que sumarlo a mano.
--   · Cada abono entró por un MEDIO (efectivo, SINPE, tarjeta) y a una CAJA:
--     sin eso el cierre no lo puede cuadrar contra nada.
--   · Un abono mal digitado se ANULA, no se borra: el saldo del cliente cambió
--     y al mes siguiente hay que poder decir por qué.

CREATE TABLE IF NOT EXISTS proforma_payments (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  proforma_id    UUID NOT NULL REFERENCES proformas(id) ON DELETE CASCADE,
  amount         NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  method         TEXT NOT NULL DEFAULT 'cash',
  notes          TEXT,
  -- La caja por la que entró: es lo que permite que el adelanto salga en el
  -- arqueo de ESE turno y no en el de otro.
  cash_session_id UUID REFERENCES cash_sessions(id) ON DELETE SET NULL,
  created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Anulación: igual que en los abonos de crédito (migración 151), con motivo
  -- obligatorio del lado de la aplicación.
  voided_at      TIMESTAMPTZ,
  voided_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  void_reason    TEXT
);

COMMENT ON TABLE proforma_payments IS
  'Adelantos que el cliente deja sobre una cotización, antes de pasarla a venta. Los anulados no cuentan.';
COMMENT ON COLUMN proforma_payments.cash_session_id IS
  'Caja por la que entró el adelanto: sin esto el cierre de ese turno no lo puede cuadrar.';
COMMENT ON COLUMN proforma_payments.void_reason IS
  'Motivo de la anulación. Un adelanto anulado sin motivo no se puede auditar: el saldo del cliente cambió igual.';

-- Los adelantos de una proforma, y los de una caja (que es lo que lee el cierre).
CREATE INDEX IF NOT EXISTS idx_profpay_proforma
  ON proforma_payments (proforma_id) WHERE voided_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_profpay_sesion
  ON proforma_payments (cash_session_id) WHERE voided_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_profpay_tenant_fecha
  ON proforma_payments (tenant_id, created_at DESC);

-- LO ABONADO, EN LA PROFORMA.
--
-- Es la suma de sus abonos vigentes, repetida acá a propósito: la lista de
-- cotizaciones muestra «falta tanto» en cada fila, y sin esta columna habría
-- que traer todos los abonos de todas las proformas para pintar una lista.
-- Se mantiene sola con el disparador de abajo, así que no se puede
-- desincronizar por un olvido de la aplicación.
ALTER TABLE proformas ADD COLUMN IF NOT EXISTS paid NUMERIC(14,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN proformas.paid IS
  'Suma de los adelantos VIGENTES. La mantiene el disparador trg_proforma_paid; no se escribe a mano.';

CREATE OR REPLACE FUNCTION recalcular_proforma_paid() RETURNS TRIGGER AS $$
DECLARE
  pid UUID := COALESCE(NEW.proforma_id, OLD.proforma_id);
BEGIN
  UPDATE proformas SET paid = COALESCE((
    SELECT SUM(amount) FROM proforma_payments
    WHERE proforma_id = pid AND voided_at IS NULL
  ), 0)
  WHERE id = pid;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_proforma_paid ON proforma_payments;
CREATE TRIGGER trg_proforma_paid
  AFTER INSERT OR UPDATE OR DELETE ON proforma_payments
  FOR EACH ROW EXECUTE FUNCTION recalcular_proforma_paid();

-- Las 152 proformas que ya existen arrancan en 0, que es la verdad: nunca se
-- pudo anotar un adelanto sobre ellas.
