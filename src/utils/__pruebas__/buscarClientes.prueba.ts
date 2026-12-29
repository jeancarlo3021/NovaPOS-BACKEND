/**
 * LA BÚSQUEDA DE CLIENTES, CASO POR CASO.
 *
 * Se corre con `npx tsx src/utils/__pruebas__/buscarClientes.prueba.ts`.
 * No hay runner de tests en el servidor, así que esto es un programa: imprime
 * cada caso y sale con código 1 si alguno falla, que es lo que necesita un CI.
 *
 * Los nombres salen de un negocio real (los de un tenant de producción), que es
 * donde apareció el problema: 19 de 80 clientes con tilde o ñ.
 */
import { coincide, pelado } from '../buscarClientes.js';

const AGENDA = [
  { name: '  Praxair costarica ' },
  { name: ' julio César Jarquin ' },
  { name: 'Asociación solidarista de empleados de praxaircostarrica ' },
  { name: 'Belina Nutrición animal' },
  { name: 'Berny Rodríguez Arias ' },
  { name: 'Café rey' },
  { name: 'Almacenes El Colono', commercial_name: 'El Colono' },
  { name: 'Ferretería Muñoz', identification: '3101123456' },
  { name: 'Sin Tilde SA', email: 'pagos@sintilde.cr' },
];

type Caso = { q: string; espera: number; porque: string };

const CASOS: Caso[] = [
  // Lo que estaba roto: la misma búsqueda con y sin tilde tiene que dar igual.
  { q: 'Asociacion', espera: 1, porque: 'sin tilde encuentra «Asociación»' },
  { q: 'Asociación', espera: 1, porque: 'con tilde también' },
  { q: 'Rodriguez',  espera: 1, porque: 'sin tilde encuentra «Rodríguez»' },
  { q: 'nutricion',  espera: 1, porque: 'sin tilde y en minúscula' },
  { q: 'Munoz',      espera: 1, porque: 'la ñ se busca con n' },
  { q: 'ferreteria', espera: 1, porque: 'sin tilde en la primera palabra' },

  // La coma reventaba la consulta y dejaba la lista vacía: ahora no encuentra
  // nada, que es lo correcto, pero sin romper.
  { q: 'mar,', espera: 0, porque: 'una coma no revienta la búsqueda' },
  { q: '(mar)', espera: 0, porque: 'los paréntesis tampoco' },

  // Lo que ya funcionaba y no se puede perder.
  { q: 'praxair',      espera: 2, porque: 'coincide en medio del nombre' },
  { q: 'JULIO cesar',  espera: 1, porque: 'mayúsculas, tilde y espacios de sobra' },
  { q: 'El Colono',    espera: 1, porque: 'también busca por nombre comercial' },
  { q: '3101123456',   espera: 1, porque: 'también por cédula' },
  { q: 'pagos@',       espera: 1, porque: 'también por correo' },
  { q: '',             espera: AGENDA.length, porque: 'sin búsqueda salen todos' },
  { q: '   ',          espera: AGENDA.length, porque: 'solo espacios es lo mismo que vacío' },
  { q: 'zzz',          espera: 0, porque: 'lo que no está, no está' },
];

let fallaron = 0;
for (const caso of CASOS) {
  const dio = AGENDA.filter(cl => coincide(cl, caso.q)).length;
  const bien = dio === caso.espera;
  if (!bien) fallaron++;
  console.log(`${bien ? '  ok  ' : ' FALLA'} ${JSON.stringify(caso.q).padEnd(14)} dio ${dio}, esperaba ${caso.espera} — ${caso.porque}`);
}

/* Y que `pelado` no se coma nada que importe. */
const PELADOS: Array<[string, string]> = [
  ['José', 'jose'], ['MUÑOZ', 'munoz'], ['  Café rey ', 'cafe rey'],
  ['3101-123456', '3101-123456'], ['', ''],
];
for (const [entra, sale] of PELADOS) {
  const dio = pelado(entra);
  const bien = dio === sale;
  if (!bien) fallaron++;
  console.log(`${bien ? '  ok  ' : ' FALLA'} pelado(${JSON.stringify(entra)}) = ${JSON.stringify(dio)}`);
}

console.log(fallaron === 0
  ? `\n${CASOS.length + PELADOS.length} casos, todos bien.`
  : `\n${fallaron} caso(s) mal.`);
process.exit(fallaron === 0 ? 0 : 1);
