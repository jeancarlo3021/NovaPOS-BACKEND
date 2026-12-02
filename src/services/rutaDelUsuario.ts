import { db } from '../db/client.js';

/**
 * ¿EN QUÉ RUTA ESTÁ ESTE USUARIO AHORA?
 *
 * Existe para que un abono y un gasto queden marcados con su ruta en el momento
 * de registrarlos, en vez de dejar que el cierre lo deduzca después por
 * «chofer + ventana de hora». Esa deducción es la raíz de todo lo que se
 * descuadró: basta con que la ruta esté asignada a otra persona, que el chofer
 * tenga dos rutas el mismo día, o que el gasto se anote después de cerrar, para
 * que la plata aparezca en el cierre equivocado o en ninguno.
 *
 * El vínculo se guarda cuando se SABE y no se reconstruye cuando ya nadie se
 * acuerda. Es lo mismo que estos registros ya hacen con la caja.
 */
export async function rutaAbiertaDe(
  tenantId: string, userId: string | null | undefined,
): Promise<string | null> {
  if (!tenantId || !userId) return null;

  /**
   * Un fallo acá NO impide registrar el abono ni el gasto.
   *
   * Perder el vínculo con la ruta es molesto; perder un abono es un descuadre
   * de plata. El cierre todavía tiene la ventana por chofer como respaldo.
   */
  const buscar = async (abierta: boolean): Promise<string | null> => {
    let q = db.from('routes')
      .select('id')
      .eq('tenant_id', tenantId).eq('driver_id', userId);
    q = abierta
      ? q.eq('status', 'open')
      /* Cerrada y de HOY. La fecha de la ruta en hora de Costa Rica: el día
         del negocio no es el UTC, y a las 18:05 el UTC ya es mañana. */
      : q.eq('route_date', new Date(Date.now() - 6 * 3600 * 1000).toISOString().slice(0, 10));
    const { data, error } = await q
      /* La más reciente. No debería haber dos abiertas —se bloquea al
         crearlas— pero las que ya existían sí pueden estar, y entre dos la
         última es la que el chofer está haciendo. */
      .order('route_date', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return null;
    return (data as any)?.id ?? null;
  };

  const abierta = await buscar(true);
  if (abierta) return abierta;

  /**
   * SIN RUTA ABIERTA, LA DE HOY.
   *
   * Es el caso que de verdad dolía: el chofer cierra la ruta, se acuerda del
   * recibo de la gasolina y lo anota. Ya no tiene ruta abierta, así que sin
   * esto el gasto quedaba sin marcar y volvía a depender de la ventana —y un
   * gasto anotado después del cierre no entraba en ningún cierre: pasó con
   * ₡26.200 de combustible el 30-nov—.
   *
   * Marcarlo con la ruta de hoy es lo que el chofer quiso decir. Si al día
   * siguiente anota algo, ya será la ruta de ese día.
   */
  return await buscar(false);
}

export default rutaAbiertaDe;
