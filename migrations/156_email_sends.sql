-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ REGISTRO DE CORREOS ENVIADOS (para saber si hay que pagar Resend)       ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- El sistema manda correos por Resend —el comprobante electrónico al cliente,
-- los avisos de cobro, los recordatorios— y nadie sabía CUÁNTOS. El plan
-- gratuito de Resend tiene un tope mensual y otro diario: pasarse del diario
-- hace que los correos de ese día simplemente no salgan, y el cliente se queda
-- sin su factura sin que nadie se dé cuenta.
--
-- Resend tiene API para listar los correos, pero con cursor y de 100 en 100, y
-- sin filtro por fecha: contar un mes son treinta llamadas. Y además no sabe
-- repartir por negocio, que es lo que dice a quién se le está yendo la cuota.
-- Así que se registra acá, que es exacto para lo que nosotros mandamos y
-- cuesta una consulta.
--
-- Se guardan los FALLIDOS también, a propósito: un correo que no salió por
-- cuota agotada es el dato más importante de esta tabla.

CREATE TABLE IF NOT EXISTS public.email_sends (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- El negocio al que corresponde, cuando se sabe. Null = correo del sistema
  -- (un aviso a un interesado de la landing, una prueba del panel).
  tenant_id   UUID REFERENCES public.tenants(id) ON DELETE SET NULL,
  -- Para qué era: 'comprobante', 'cobro', 'aviso', 'prueba'…
  kind        TEXT,
  -- Cuántos destinatarios llevaba. Resend cuenta por envío, pero el reparto
  -- por destinatario es lo que explica un salto en el consumo.
  recipients  INTEGER NOT NULL DEFAULT 1,
  subject     TEXT,
  -- Id que devolvió Resend. Null si falló antes de salir.
  resend_id   TEXT,
  ok          BOOLEAN NOT NULL DEFAULT TRUE,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- El índice que importa: todas las cuentas son «cuántos en este rango».
CREATE INDEX IF NOT EXISTS email_sends_created_idx
  ON public.email_sends (created_at DESC);
CREATE INDEX IF NOT EXISTS email_sends_tenant_created_idx
  ON public.email_sends (tenant_id, created_at DESC);

COMMENT ON TABLE public.email_sends IS
  'Un renglón por correo que el sistema intentó enviar por Resend. Sirve para '
  'saber cuánta cuota se consume y a qué negocio, y para ver los que no salieron.';
