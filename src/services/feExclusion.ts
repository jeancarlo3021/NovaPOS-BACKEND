/**
 * QUÉ LÍNEAS SE QUEDAN FUERA DEL COMPROBANTE ELECTRÓNICO.
 *
 * La casilla «No enviar a Hacienda» del producto dice para qué es: regalías y
 * muestras, productos SIN precio. Se venden, salen en el tiquete, y no van en
 * el comprobante porque no hay monto que declarar.
 *
 * El filtro no miraba el monto. Puesta sobre un producto que SÍ se cobra —un
 * calzado de ₡40 000— la marca hacía dos cosas que nadie pidió: el comprobante
 * salía sin esa línea, y el total de la factura se calculaba de las líneas que
 * quedaban. El cliente pagaba ₡355 500, Hacienda recibía ₡322 400, y la venta
 * quedaba registrada por ₡322 400 —con ella la caja, el cierre y los reportes—.
 * Nada lo avisaba: el tiquete y el PDF mostraban las cuatro líneas.
 *
 * La regla: si la línea tiene plata, va al comprobante, haya marca o no.
 * Declarar de menos no es algo que una casilla de producto pueda activar sin
 * querer.
 *
 * @param neto    Lo que se cobró por la línea (subtotal, con sus descuentos).
 * @param marcada Si el producto tiene `exclude_from_fe`.
 */
export function fueraDelComprobante(neto: unknown, marcada: boolean): boolean {
  if (!marcada) return false;
  const n = Number(neto);
  return !(Number.isFinite(n) && n > 0);
}
