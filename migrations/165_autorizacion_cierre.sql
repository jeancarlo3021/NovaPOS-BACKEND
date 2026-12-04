-- ════════════════════════════════════════════════════════════════════════════
-- MODIFICAR UN CIERRE DE CAJA, CON PERMISO DEL ADMIN
-- ════════════════════════════════════════════════════════════════════════════
--
-- Un cierre mal hecho no se podía arreglar. El cajero teclea ₡39.210 donde
-- contó ₡29.210 y el turno queda con un faltante de diez mil que no existe;
-- registra una salida de cajón de más, y el arqueo del día arrastra el error
-- para siempre. Hasta hoy la única salida era dejarlo mal.
--
-- Pero un cierre es lo que se archiva: si el cajero puede cambiar lo que
-- contó, el arqueo deja de valer como control. De ahí las dos tablas:
--
--   `cash_close_auth_requests` — el permiso. El cajero PIDE el cambio, al
--      admin le llega un código por WhatsApp con el detalle de qué se quiere
--      cambiar, y el cambio solo se aplica con ese código. El código vale
--      para ESE cambio y nada más (de ahí `payload_hash`): si no, un código
--      aprobado para corregir ₡100 serviría para corregir ₡100.000.
--
--   `cash_close_edits` — el rastro. Qué había antes, qué quedó después, quién
--      lo pidió, quién lo autorizó y por qué. Un cierre corregido sin rastro
--      es peor que un cierre malo: el malo se nota.
--
-- Nada se borra ni se sobreescribe sin quedar escrito acá.

-- ── El permiso ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cash_close_auth_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  cash_session_id  uuid NOT NULL REFERENCES cash_sessions(id) ON DELETE CASCADE,

  -- Qué se quiere hacer: 'arqueo' (corregir lo contado) o 'movimientos'
  -- (corregir o quitar un gasto o un abono del turno).
  action           text NOT NULL CHECK (action IN ('arqueo', 'movimientos')),

  -- El cambio exacto que se pidió, tal como se le describió al admin. Se
  -- guarda para poder mostrar después QUÉ fue lo que se aprobó, no solo que
  -- algo se aprobó.
  payload          jsonb NOT NULL,

  -- La huella del cambio. El código se valida contra ESTA huella: cambiar el
  -- monto después de que el admin dijo sí invalida el código.
  payload_hash     text NOT NULL,

  -- El motivo que escribió el cajero. Va en el WhatsApp del admin: sin el
  -- motivo, autorizar es decir sí a un número suelto.
  reason           text,

  -- El código NO se guarda en claro. Si la base se filtra, un código vivo es
  -- permiso para cambiar un arqueo.
  code_hash        text NOT NULL,

  requested_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  requested_name   text,
  -- A qué teléfono se avisó, enmascarado, para poder decirle al cajero «le
  -- llegó al ****1234» sin exponer el número completo en la pantalla.
  notified_to      text,
  notify_status    text,            -- 'enviado' | 'sin_whatsapp' | el error

  expires_at       timestamptz NOT NULL,
  -- Cuántas veces se erró el código. A los 5 el permiso muere: un código de 6
  -- dígitos se adivina a fuerza bruta en un rato si se deja probar sin tope.
  attempts         integer NOT NULL DEFAULT 0,

  used_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cash_close_auth_sesion_idx
  ON cash_close_auth_requests (cash_session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS cash_close_auth_vivos_idx
  ON cash_close_auth_requests (tenant_id, expires_at)
  WHERE used_at IS NULL;

-- ── El rastro ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cash_close_edits (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  cash_session_id  uuid NOT NULL REFERENCES cash_sessions(id) ON DELETE CASCADE,
  request_id       uuid REFERENCES cash_close_auth_requests(id) ON DELETE SET NULL,

  action           text NOT NULL,
  -- El cierre ANTES y DESPUÉS, completos. Ocupa más que guardar el diff, y es
  -- a propósito: de un arqueo lo que se necesita después es poder reimprimir
  -- el original, no deducirlo.
  before_state     jsonb NOT NULL,
  after_state      jsonb NOT NULL,
  reason           text,

  edited_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  edited_name      text,
  -- Quién autorizó: el dueño del teléfono al que se le mandó el código.
  authorized_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  authorized_name  text,

  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cash_close_edits_sesion_idx
  ON cash_close_edits (cash_session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS cash_close_edits_tenant_idx
  ON cash_close_edits (tenant_id, created_at DESC);

-- Marca en la caja: que se vea de un vistazo —en la lista de cierres y en el
-- papel— que ese arqueo se corrigió. Sin esto hay que ir a buscar el rastro
-- para saber si el número que uno está leyendo es el que se contó esa noche.
ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS edited_at timestamptz;
ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS edit_count integer NOT NULL DEFAULT 0;
