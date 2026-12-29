/**
 * BUSCAR CLIENTES SIN TROPEZAR CON LAS TILDES.
 *
 * Esto lo hacía la base con `ilike %q%`, y `ilike` no ignora los acentos:
 * «Asociación» no aparecía buscando «Asociacion», ni «Rodríguez» buscando
 * «Rodriguez». En un país donde se escribe con tilde eso es un cuarto de la
 * agenda invisible —19 de los 80 clientes de un negocio real— y el cajero
 * concluye, con razón, que «no están todos los clientes».
 *
 * De paso se arregla el otro tropiezo: la `q` iba cruda dentro del `or()` de
 * PostgREST, así que una coma en lo tecleado reventaba la consulta con un 400
 * y la pantalla mostraba la lista VACÍA.
 *
 * Vive acá, sin depender de la base ni del servidor, para poder probarlo.
 */

/** El texto sin tildes, sin mayúsculas y sin espacios de sobra. */
export function pelado(v: unknown): string {
  return String(v ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')   // fuera las tildes
    .toLowerCase().trim();
}

export type ClienteBuscable = {
  name?: unknown; identification?: unknown;
  email?: unknown; commercial_name?: unknown;
};

/**
 * ¿Este cliente coincide con lo tecleado?
 *
 * Los mismos cuatro campos de siempre: nombre, cédula, correo y nombre
 * comercial. Una búsqueda vacía los acepta a todos, como el listado sin filtro.
 */
export function coincide(cliente: ClienteBuscable | null | undefined, q: string): boolean {
  const aguja = pelado(q);
  if (!aguja) return true;
  return [cliente?.name, cliente?.identification, cliente?.email, cliente?.commercial_name]
    .some(campo => pelado(campo).includes(aguja));
}
