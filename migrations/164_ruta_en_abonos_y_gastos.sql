-- ╔══════════════════════════════════════════════════════════════════════════╗
-- ║ A QUÉ RUTA PERTENECE UN ABONO Y UN GASTO                                 ║
-- ╚══════════════════════════════════════════════════════════════════════════╝
--
-- LA RAÍZ DE TODO LO QUE SE DESCUADRÓ ESTOS DÍAS.
--
-- El cierre de ruta nunca supo qué abonos y qué gastos eran suyos: los
-- ADIVINABA, buscando «lo que registró este chofer entre tal hora y tal otra».
-- Esa inferencia falla de cuatro maneras distintas, y las cuatro pasaron:
--
--  1. La ruta asignada al chofer equivocado → la liquidación entera mira a la
--     persona que no hizo la ruta. (Quepos, 1-dic: ₡221.660 en el aire.)
--  2. Dos rutas del mismo chofer el mismo día → la ventana es ambigua y lo
--     mismo se cuenta dos veces, o ninguna.
--  3. Lo registrado después de cerrar queda fuera de la ventana para siempre.
--     (₡26.200 de combustible, 30-nov.)
--  4. Cualquier error al calcular la ventana vacía el cierre en silencio.
--     (Parrita, 1-dic: cerró en ₡0 con todo registrado dos minutos antes.)
--
-- Las cuatro desaparecen si el abono y el gasto DICEN a qué ruta pertenecen, en
-- vez de dejar que alguien lo deduzca después. Es lo mismo que ya hacen con la
-- caja (`cash_session_id`): el vínculo se guarda cuando se sabe —en el momento
-- de registrarlo— y no se reconstruye cuando ya nadie se acuerda.
--
-- La ventana NO se elimina: queda para las filas viejas, que no tienen ruta y
-- nunca la van a tener. Pero cuando la fila trae ruta, manda la ruta.

ALTER TABLE public.accounts_receivable_payments
  -- Nulo = abono que no se cobró en una ruta (en caja, en la oficina), o uno
  -- viejo de antes de esta columna. No es un error: la mayoría de los negocios
  -- no tiene rutas.
  ADD COLUMN IF NOT EXISTS route_id UUID REFERENCES public.routes(id) ON DELETE SET NULL;

ALTER TABLE public.expenses
  ADD COLUMN IF NOT EXISTS route_id UUID REFERENCES public.routes(id) ON DELETE SET NULL;

-- La consulta del cierre: «los abonos de ESTA ruta». Parcial porque la enorme
-- mayoría de los abonos no son de ruta y no tienen por qué ocupar el índice.
CREATE INDEX IF NOT EXISTS arp_por_ruta
  ON public.accounts_receivable_payments (route_id)
  WHERE route_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS expenses_por_ruta
  ON public.expenses (route_id)
  WHERE route_id IS NOT NULL;

COMMENT ON COLUMN public.accounts_receivable_payments.route_id IS
  'Ruta en la que se cobró. Se pone al registrarlo; el cierre ya no tiene que adivinarlo por chofer y hora.';
COMMENT ON COLUMN public.expenses.route_id IS
  'Ruta en la que se gastó. Se pone al registrarlo; el cierre ya no tiene que adivinarlo por chofer y hora.';
