/**
 * CONEXIÓN CON «VERIFICADOR SINPE» — la app del teléfono del dueño de ColónClick.
 *
 * Le entrega dos cosas y nada más: los negocios activos y los pagos registrados.
 * Es de SOLO LECTURA: no hay forma de renovar, cobrar ni cambiar nada desde acá.
 *
 * ── Por qué una llave propia ───────────────────────────────────────────────
 * Con la service key de Supabase, o con la sesión del administrador, perder el
 * teléfono sería perder toda la plataforma. Con esta llave, lo peor que puede
 * pasar es que alguien vea esta lista; se cambia la variable y deja de servir.
 *
 * Variable de entorno: SINPE_APP_TOKEN (la genera la app; mínimo 32 caracteres).
 * Sin ella, la ruta contesta 404, como si no existiera.
 */
import { Hono } from 'hono';
import { createHash, timingSafeEqual } from 'node:crypto';
import { db } from '../db/client.js';
import { ok, fail } from '../utils/response.js';

const sinpeApp = new Hono();

const resumen = (s: string) => createHash('sha256').update(s).digest();
const PAGINA = 1000;          // tope de filas por respuesta de PostgREST
const DIAS_MAX = 120;
const SIN_ACCESO = new Set(['suspended', 'inactive', 'cancelled']);

sinpeApp.use('*', async (c, next) => {
  const llave = (process.env.SINPE_APP_TOKEN ?? '').trim();
  if (llave.length < 32) return fail(c, 'Conexión no configurada en el servidor (falta SINPE_APP_TOKEN)', 404);
  const dada = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  // Comparación de tiempo constante, para no ir revelando la llave letra por letra.
  if (!dada || !timingSafeEqual(resumen(dada), resumen(llave))) return fail(c, 'Llave incorrecta', 401);
  c.header('Cache-Control', 'no-store');
  await next();
});

/** Todas las filas, de a página: PostgREST corta en 1000 sin avisar. */
async function todas(consulta: (desde: number, hasta: number) => PromiseLike<{ data: any[] | null; error: any }>): Promise<any[]> {
  const filas: any[] = [];
  for (let i = 0; ; i += PAGINA) {
    const { data, error } = await consulta(i, i + PAGINA - 1);
    if (error) throw new Error(error.message);
    filas.push(...(data ?? []));
    if ((data ?? []).length < PAGINA) return filas;
  }
}

/**
 * GET /sync?desde=ISO
 *
 * `pagos` trae TODOS los registrados desde esa fecha. La app cuenta con eso: si
 * uno que ya tenía no viene, es que se borró en el panel. Por eso, si algo
 * falla, se contesta error y nunca una lista a medias.
 */
sinpeApp.get('/sync', async (c) => {
  try {
    const minimo = Date.now() - DIAS_MAX * 86_400_000;
    const pedido = Date.parse(c.req.query('desde') ?? '');
    const desde = new Date(Number.isFinite(pedido) ? Math.max(pedido, minimo) : minimo).toISOString();

    const [negocios, miembros, grupos, planes, recibos] = await Promise.all([
      db.rpc('admin_get_owners').then(({ data, error }) => {
        if (error) throw new Error(error.message);
        return (data ?? []) as any[];
      }),
      todas((a, b) => db.from('tenant_group_members').select('tenant_id, group_id, role').order('tenant_id').range(a, b)),
      todas((a, b) => db.from('tenant_groups').select('id, kind').order('id').range(a, b)),
      todas((a, b) => db.from('subscription_plans').select('id, name, features').order('id').range(a, b)),
      todas((a, b) => db.from('payment_receipts')
        .select('id, tenant_id, type, amount, payment_date, period_start, period_end, payment_method, reference, created_at')
        .gte('created_at', desde).order('created_at').order('id').range(a, b)),
    ]);

    const nombre = new Map(negocios.map(n => [String(n.id), String(n.name ?? '')]));
    const plan = new Map(planes.map(p => [String(p.id), p]));
    // En una cartera de contador cada empresa es un cliente aparte: no son sucursales.
    const deSucursales = new Set(grupos.filter(g => (g.kind ?? 'branches') === 'branches').map(g => String(g.id)));
    const principalDelGrupo = new Map(miembros.filter(m => m.role === 'main').map(m => [String(m.group_id), String(m.tenant_id)]));
    const principalDe = new Map<string, string>();
    for (const m of miembros) {
      const jefe = principalDelGrupo.get(String(m.group_id));
      if (m.role === 'branch' && deSucursales.has(String(m.group_id)) && jefe && nombre.has(jefe)) {
        principalDe.set(String(m.tenant_id), jefe);
      }
    }

    return ok(c, {
      desde,
      negocios: negocios
        .filter(n => !n.is_demo && !SIN_ACCESO.has(String(n.status)) && !principalDe.has(String(n.id))
          && plan.get(String(n.sub_plan_id ?? n.plan_id))?.features?.admin_dashboard !== true)
        .map(n => ({
          id: n.id, nombre: n.name, vence: n.ends_at ?? null,
          plan: plan.get(String(n.sub_plan_id ?? n.plan_id))?.name ?? null,
        })),
      pagos: recibos.map(r => {
        const id = principalDe.get(String(r.tenant_id)) ?? String(r.tenant_id);
        return {
          id: r.id, negocio_id: id, negocio: nombre.get(id) ?? '',
          sucursal: id === String(r.tenant_id) ? null : nombre.get(String(r.tenant_id)) ?? null,
          tipo: r.type, monto: Number(r.amount), fecha: r.payment_date,
          periodo_desde: r.period_start, periodo_hasta: r.period_end,
          metodo: r.payment_method, referencia: r.reference, registrado: r.created_at,
        };
      }),
    });
  } catch (err: any) {
    console.error('[sinpe-app]', err?.message);
    return fail(c, 'No se pudieron leer los datos. Probá de nuevo en un momento.', 500);
  }
});

export default sinpeApp;
