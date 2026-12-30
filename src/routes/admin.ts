import { Hono } from 'hono';
import { finISOSegunCiclo, esVitalicio } from '../utils/planCiclo.js';
import { db, anonClient } from '../db/client.js';
import { medirInfraestructura } from '../services/infraUsage.js';
import { economiaDeLosPlanes } from '../services/planEconomics.js';
import { analizarPlan } from '../services/analizarPlan.js';
import { respuesta as respuestaIA, modoIA, pedirAlModelo } from '../services/ia.js';
import { leerGlobal, guardarGlobal } from '../services/globalSettings.js';
import { landingAdmin } from './landing.js';
import { anuncios } from './anuncios.js';
import { ok, fail } from '../utils/response.js';
import { sendEmail, paymentReceiptEmailHtml, customInvoiceEmailHtml, planFeatureLabels } from '../services/emailService.js';
import { alanube, AlanubeError, tenantAlanubeToken } from '../services/alanube.js';
import { revisarP12, resumenP12 } from '../services/p12Check.js';
import { endOfDay } from '../utils/dateRange.js';
import { whatsappEnabled, sendTemplate, normalizePhone } from '../services/whatsapp.js';
import { refreshInvoiceStatus, refreshNoteStatus, emitInvoiceCore, emitCreditNoteCore, configuredNextConsecutivo, computeFeQuota, loadFEConfig } from './hacienda.js';
import { notifyPaymentDue, businessContact } from '../services/whatsappNotify.js';
import { clearPermissionCache } from '../middleware/permissions.js';
import { forgetCachedTenant } from '../middleware/tenantStatus.js';
import { forgetCachedUser } from '../middleware/auth.js';
import { configEfectiva, guardarRepartido, principalFiscal, actividadesDeLaSociedad, normalizarActividad, razonSocialDe } from '../services/feCompartida.js';
import { crearActividadesNuevas } from '../services/actividadesSucursal.js';

const admin = new Hono<{ Variables: { userId: string; tenantId: string; role: string } }>();

/**
 * PORTÓN del panel de administración del SaaS.
 *
 * ── Lo que estaba pasando ──────────────────────────────────────────────────
 * De las rutas de este archivo, solo una parte comprobaba quién llamaba. El
 * resto se conformaba con que hubiera un token válido — y `GET /admin/owners`
 * devuelve TODOS los negocios de la plataforma con su plan, su precio y su
 * facturación. Cualquier cajero de cualquier cliente podía pedirla y ver el
 * negocio de la competencia.
 *
 * Peor: el middleware de autenticación, para dejar pasar al administrador (que
 * no tiene negocio propio), le asigna rol «admin» a cualquier usuario SIN
 * negocio asignado que toque una ruta /admin/. Sumado a la falta de
 * verificación, alcanzaba con una cuenta huérfana para entrar.
 *
 * Ahora se comprueba UNA vez, acá, y vale para las 77 rutas: solo pasa quien
 * tiene `admin_dashboard` en su plan, que es la misma condición con la que el
 * frontend decide mostrar el panel.
 */
const adminCache = new Map<string, { at: number; ok: boolean }>();
const ADMIN_TTL_MS = 60_000;

async function esAdminDelSaas(userId: string): Promise<boolean> {
  const hit = adminCache.get(userId);
  if (hit && Date.now() - hit.at < ADMIN_TTL_MS) return hit.ok;
  let permitido = false;
  try {
    /**
     * Se miran TODOS los negocios del usuario, no solo su negocio «principal».
     *
     * Antes se leía únicamente `users.tenant_id`. A quien se agrega al negocio
     * administrador el vínculo le queda en `user_tenants`, y su `tenant_id`
     * apunta a otro lado o está vacío: el menú le mostraba el Panel Admin
     * —porque el plan del negocio activo sí lo trae— y el servidor le respondía
     * 403. Alcanza con que UNO de sus negocios tenga el panel habilitado.
     */
    const tenantIds = new Set<string>();
    const { data: u } = await db.from('users').select('tenant_id').eq('id', userId).maybeSingle();
    const tid = (u as any)?.tenant_id;
    if (tid) tenantIds.add(String(tid));
    try {
      const { data: ut } = await db.from('user_tenants').select('tenant_id').eq('user_id', userId);
      for (const r of (ut ?? []) as any[]) if (r.tenant_id) tenantIds.add(String(r.tenant_id));
    } catch { /* sin la tabla: queda el tenant_id de siempre */ }

    if (tenantIds.size > 0) {
      const { data: ts } = await db.from('tenants')
        .select('plan_id').in('id', [...tenantIds]);
      const planIds = [...new Set((ts ?? []).map((t: any) => t.plan_id).filter(Boolean))] as string[];
      if (planIds.length) {
        const { data: ps } = await db.from('subscription_plans')
          .select('features').in('id', planIds);
        permitido = (ps ?? []).some((p: any) => (p?.features)?.admin_dashboard === true);
      }
    } else {
      // Sin negocio propio: es dueño de la plataforma solo si además figura como
      // dueño de algún tenant. Una cuenta huérfana no alcanza.
      const { data: own } = await db.from('tenants')
        .select('id').eq('owner_id', userId).limit(1).maybeSingle();
      permitido = !!own;
    }
  } catch { permitido = false; }
  adminCache.set(userId, { at: Date.now(), ok: permitido });
  return permitido;
}

admin.use('*', async (c, next) => {
  const userId = c.get('userId');
  if (!userId || !(await esAdminDelSaas(userId))) {
    return fail(c, 'Solo el administrador de la plataforma puede usar esta sección', 403);
  }
  await next();
});

// Correo + nombre del dueño y nombre del negocio (para comprobantes por email).
async function ownerAndBusiness(tenantId: string): Promise<{ email?: string; businessName: string }> {
  const { data: t } = await db.from('tenants').select('name, owner_id').eq('id', tenantId).maybeSingle();
  let businessName = (t as any)?.name || 'ColónClick';
  try {
    const { data: s } = await db.from('settings').select('config').eq('tenant_id', tenantId).eq('type', 'general').maybeSingle();
    const bn = (s?.config as any)?.businessName;
    if (bn) businessName = bn;
  } catch { /* ignore */ }
  const ownerId = (t as any)?.owner_id;
  let email: string | undefined;
  if (ownerId) {
    const { data: u } = await db.from('users').select('email').eq('id', ownerId).maybeSingle();
    email = u?.email ?? undefined;
    if (!email) {
      try { const { data: au } = await db.auth.admin.getUserById(ownerId); email = au?.user?.email ?? undefined; } catch { /* ignore */ }
    }
  }
  return { email, businessName };
}

// GET /owners — call admin_get_owners() RPC (SECURITY DEFINER)
// Enriquece cada tenant con info del grupo al que pertenece (si pertenece) +
// cuota mensual del grupo (saas × #sucursales + suma de planes FE).
admin.get('/owners', async (c) => {
  try {
    const { data, error } = await db.rpc('admin_get_owners');
    if (error) throw new Error(error.message);
    const owners = Array.isArray(data) ? data : [];
    if (owners.length === 0) return ok(c, owners);

    // ── Membresía: 2 queries simples + merge en JS para evitar problemas
    //    con la sintaxis de joins anidados de PostgREST. ──
    const tenantIds = owners.map((o: any) => o.id);
    const membership: Record<string, { group_id: string; group_name: string; group_kind?: string; role: string }> = {};
    try {
      // a) Filas de tenant_group_members para nuestros tenants
      const { data: members, error: mErr } = await db.from('tenant_group_members')
        .select('tenant_id, group_id, role')
        .in('tenant_id', tenantIds);
      if (mErr) console.warn('[owners] members lookup error:', mErr.message);

      // b) Datos de los grupos involucrados
      const groupIds = Array.from(new Set((members ?? []).map((r: any) => r.group_id))).filter(Boolean);
      const groupsById: Record<string, { id: string; name: string; kind?: string }> = {};
      if (groupIds.length > 0) {
        const { data: groups, error: gErr } = await db.from('tenant_groups')
          .select('id, name, kind').in('id', groupIds);
        if (gErr) console.warn('[owners] groups lookup error:', gErr.message);
        for (const g of (groups ?? []) as Array<{ id: string; name: string; kind?: string }>) {
          groupsById[g.id] = g;
        }
      }

      // c) Indexar por tenant_id
      for (const m of (members ?? []) as Array<{ tenant_id: string; group_id: string; role: string }>) {
        const g = groupsById[m.group_id];
        membership[m.tenant_id] = {
          group_id:   m.group_id,
          group_name: g?.name ?? '(grupo sin nombre)',
          group_kind: g?.kind ?? 'branches',
          role:       m.role,
        };
      }
    } catch (e: any) { console.warn('[owners] group lookup exception:', e?.message); }

    // Precio de venta personalizado por tenant (override del precio del plan).
    const customPriceByTenant: Record<string, number> = {};
    try {
      const { data: subs } = await db.from('subscriptions')
        .select('tenant_id, custom_price, created_at')
        .in('tenant_id', tenantIds)
        .order('created_at', { ascending: false });
      for (const s of (subs ?? []) as any[]) {
        // Tomar la suscripción más reciente por tenant (las vienen ordenadas desc).
        if (!(s.tenant_id in customPriceByTenant) && s.custom_price != null) {
          customPriceByTenant[s.tenant_id] = Number(s.custom_price);
        }
      }
    } catch (e: any) { console.warn('[owners] custom_price lookup:', e?.message); }

    // Proveedor de FE por tenant (para mostrar/ocultar acciones de Alanube).
    const feProviderByTenant: Record<string, string> = {};
    try {
      const { data: feRows } = await db.from('settings')
        .select('tenant_id, config').eq('type', 'electronic-invoice').in('tenant_id', tenantIds);
      for (const r of (feRows ?? []) as any[]) {
        feProviderByTenant[r.tenant_id] = 'alanube';
      }
    } catch (e: any) { console.warn('[owners] fe_provider lookup:', e?.message); }

    // Cuota mensual por grupo (memoizado)
    const groupBillingCache: Record<string, number> = {};
    const getGroupBilling = async (gid: string): Promise<number> => {
      if (groupBillingCache[gid] != null) return groupBillingCache[gid];
      try {
        const { data: b } = await db.rpc('group_billing', { p_group_id: gid });
        const row = Array.isArray(b) ? b[0] : b;
        const total = Number(row?.grand_total ?? 0);
        groupBillingCache[gid] = total;
        return total;
      } catch { return 0; }
    };

    const enriched = await Promise.all(
      owners.map(async (o: any) => {
        const g = membership[o.id] ?? null;
        // La cuota del grupo solo tiene sentido en SUCURSALES. En una cartera de
        // contador cada empresa es de un cliente distinto y paga lo suyo: sumarlas
        // daría una cifra que no le corresponde cobrar a nadie.
        const groupBilling = (g?.group_id && g?.group_kind !== 'accounting')
          ? await getGroupBilling(g.group_id) : null;
        const customPrice = customPriceByTenant[o.id];
        return {
          ...o,
          group_id:      g?.group_id ?? null,
          group_name:    g?.group_name ?? null,
          group_role:    g?.role ?? null,        // 'main' | 'branch' | null
          group_kind:    g?.group_kind ?? null,  // 'branches' | 'accounting'
          group_billing: groupBilling,            // total mensual del grupo (saas + FE)
          custom_price:  customPrice ?? null,     // precio personalizado (si hay)
          fe_provider:   feProviderByTenant[o.id] ?? 'alanube',
          // El precio efectivo de venta: personalizado si existe, si no el del plan.
          plan_price:    customPrice ?? o.plan_price,
        };
      }),
    );

    return ok(c, enriched);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /users-lite — lista compacta de usuarios para selectores de owner.
// Devuelve id + email + full_name. No expone datos sensibles. Sirve para
// dropdowns en panel admin (ej. transferir propiedad de un grupo).
admin.get('/users-lite', async (c) => {
  try {
    const { data, error } = await db.from('users')
      .select('id, email, full_name')
      .order('full_name', { ascending: true });
    if (error) throw new Error(error.message);
    return ok(c, data ?? []);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /tenants/:id/backups — los respaldos que hay de un negocio.
 *
 * Un respaldo que nadie puede ver no tranquiliza a nadie: esto lista los días
 * guardados con su peso, para saber de un vistazo que el respaldo está corriendo.
 */
admin.get('/tenants/:id/backups', async (c) => {
  try {
    const { id } = c.req.param();
    const { respaldosDe, DIAS_QUE_SE_GUARDAN } = await import('../services/tenantBackup.js');
    return ok(c, { respaldos: await respaldosDe(id), se_guardan: DIAS_QUE_SE_GUARDAN });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /tenants/:id/backups/:dia — enlace temporal para bajarlo.
 *
 * El bucket es privado (tiene los clientes, los precios y las ventas), así que se
 * firma un enlace que vive diez minutos en vez de exponer el archivo.
 */
admin.get('/tenants/:id/backups/:dia', async (c) => {
  try {
    const { id, dia } = c.req.param();
    const { enlaceDeRespaldo } = await import('../services/tenantBackup.js');
    return ok(c, { url: await enlaceDeRespaldo(id, dia) });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/** POST /tenants/:id/backups — respaldar AHORA (antes de algo riesgoso). */
admin.post('/tenants/:id/backups', async (c) => {
  try {
    const { id } = c.req.param();
    const { respaldarNegocio } = await import('../services/tenantBackup.js');
    return ok(c, await respaldarNegocio(id));
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /tenants/:id/products/count — cuántos productos tiene a la vista.
 *
 * Se pregunta ANTES de borrar: una confirmación que no dice el número («¿borrar
 * todos los productos?») no alcanza para una acción que no se puede deshacer.
 * Con el número a la vista, 5.065 se lee distinto que 12.
 */
admin.get('/tenants/:id/products/count', async (c) => {
  try {
    const { id } = c.req.param();
    const { count, error } = await db.from('products')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', id).is('deleted_at', null);
    if (error) throw new Error(error.message);
    const { count: ocultos } = await db.from('products')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', id).not('deleted_at', 'is', null);
    return ok(c, { activos: count ?? 0, ocultos: ocultos ?? 0 });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /tenants/:id/stock/summary — qué hay en existencias antes de ponerlo en 0.
 *
 * Se pregunta ANTES de borrar, igual que en el borrado de productos: una
 * confirmación que no dice el número no alcanza para algo que no se deshace.
 * «1.240 productos con existencias, 18.650 unidades» se lee muy distinto de
 * «3 productos».
 */
admin.get('/tenants/:id/stock/summary', async (c) => {
  try {
    const { id } = c.req.param();

    /* Las existencias viven en DOS lados: `products.stock_quantity` (la del
       negocio) y `warehouse_stock` (la de cada bodega, cuando usa bodegas).
       Dejar una de las dos sin tocar es lo que deja un inventario que se
       contradice consigo mismo según qué pantalla se mire. */
    const PAGINA = 1000;
    let productos = 0, conExistencias = 0, unidades = 0;
    for (let desde = 0; ; desde += PAGINA) {
      const { data, error } = await db.from('products')
        .select('stock_quantity, tracks_stock')
        .eq('tenant_id', id).is('deleted_at', null)
        .range(desde, desde + PAGINA - 1);
      if (error) throw new Error(error.message);
      const lote = (data as any[]) ?? [];
      productos += lote.length;
      for (const p of lote) {
        const q = Number(p.stock_quantity ?? 0);
        if (q !== 0) { conExistencias++; unidades += q; }
      }
      if (lote.length < PAGINA) break;
    }

    const { data: bodegas } = await db.from('warehouses').select('id').eq('tenant_id', id);
    const idsBodega = ((bodegas as any[]) ?? []).map(b => b.id);
    let enBodegas = 0;
    if (idsBodega.length) {
      const { count } = await db.from('warehouse_stock')
        .select('id', { count: 'exact', head: true })
        .in('warehouse_id', idsBodega).neq('quantity', 0);
      enBodegas = count ?? 0;
    }

    const cuenta = async (tabla: string) => {
      const { count, error } = await db.from(tabla)
        .select('id', { count: 'exact', head: true }).eq('tenant_id', id);
      return error ? 0 : (count ?? 0);
    };
    const [movimientos, ajustes] = await Promise.all([
      cuenta('stock_movements'), cuenta('stock_adjustments'),
    ]);

    return ok(c, {
      productos, con_existencias: conExistencias,
      unidades: Math.round(unidades * 1000) / 1000,
      bodegas: idsBodega.length, en_bodegas: enBodegas,
      movimientos, ajustes,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /tenants/:id/stock/reset — pone TODAS las existencias en 0.
 *
 * Es para la toma física: el cliente va a contar lo que tiene de verdad y las
 * cantidades que arrastra del sistema viejo —o de una importación mal armada—
 * no sirven de punto de partida. Borrar los productos no es lo mismo: acá se
 * conservan nombre, precio, costo, CABYS y categoría; solo se va la cantidad.
 *
 * El HISTORIAL de movimientos y ajustes NO se borra salvo que se pida: es la
 * trazabilidad de por qué el stock llegó a donde estaba, y perderla por defecto
 * en una herramienta que ya es destructiva no es una decisión que deba tomar el
 * programa. El reinicio queda anotado en la bitácora del negocio.
 */
/**
 * POST /tenants/:id/demo-restaurante — carga el menú de demostración.
 *
 * Enseñar el módulo de restaurante con el catálogo vacío no demuestra nada: el
 * mapa sin mesas, el menú sin platos y las comandas sin a dónde ir. Armarlo a
 * mano antes de cada demostración toma media hora y siempre falta algo.
 *
 * Deja el negocio listo para mostrar: categorías, doce platos con su precio y
 * su estación de cocina, diez insumos con existencias, dos preparaciones base,
 * el salón con ocho mesas, los extras de cada plato, cuatro promociones (una de
 * cada clase que el salón cobra), ColónTab configurado y el cobro del domicilio
 * con sus zonas. Se puede correr dos veces: no duplica nada.
 */
admin.post('/tenants/:id/demo-restaurante', async (c) => {
  try {
    const id = c.req.param('id');
    const { data: t } = await db.from('tenants').select('id, name').eq('id', id).maybeSingle();
    if (!t) return fail(c, 'Negocio no encontrado', 404);

    const { sembrarRestaurante } = await import('../services/demoRestaurante.js');
    const r = await sembrarRestaurante(id);

    try {
      await db.from('user_activity_log').insert({
        tenant_id: id, user_id: c.get('userId'),
        action: 'demo_restaurante_cargada',
        details: { ...r },
      });
    } catch { /* el registro es deseable, no obligatorio */ }

    return ok(c, { negocio: (t as any).name, ...r });
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.post('/tenants/:id/stock/reset', async (c) => {
  try {
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({} as any));
    const borrarHistorial = body?.borrar_historial === true;

    const { data: t } = await db.from('tenants').select('id, name').eq('id', id).maybeSingle();
    if (!t) return fail(c, 'Negocio no encontrado', 404);

    // Solo las que NO están ya en 0: así el número que se devuelve es lo que de
    // verdad cambió, y no «se reiniciaron 21.000 productos» cuando había 12.
    const { data: tocados, error: eProd } = await db.from('products')
      .update({ stock_quantity: 0, updated_at: new Date().toISOString() })
      .eq('tenant_id', id).is('deleted_at', null).neq('stock_quantity', 0)
      .select('id');
    if (eProd) throw new Error(eProd.message);
    const productos = ((tocados as any[]) ?? []).length;

    const { data: bodegas } = await db.from('warehouses').select('id').eq('tenant_id', id);
    const idsBodega = ((bodegas as any[]) ?? []).map(b => b.id);
    let enBodegas = 0;
    if (idsBodega.length) {
      const { data: wb, error: eW } = await db.from('warehouse_stock')
        .update({ quantity: 0, updated_at: new Date().toISOString() })
        .in('warehouse_id', idsBodega).neq('quantity', 0)
        .select('id');
      if (eW) throw new Error(eW.message);
      enBodegas = ((wb as any[]) ?? []).length;
    }

    let movimientos = 0, ajustes = 0;
    if (borrarHistorial) {
      const borrar = async (tabla: string) => {
        const { data, error } = await db.from(tabla).delete().eq('tenant_id', id).select('id');
        if (error) return 0;                       // tabla sin migrar: no es motivo de fallo
        return ((data as any[]) ?? []).length;
      };
      movimientos = await borrar('stock_movements');
      ajustes = await borrar('stock_adjustments');
    }

    /* Queda anotado en la bitácora DEL NEGOCIO: el día que el dueño pregunte por
       qué su inventario está en cero, la respuesta tiene que estar en su propio
       registro de actividad y no solo en la memoria de quien lo hizo. */
    try {
      await db.from('user_activity_log').insert({
        tenant_id: id,
        user_id: c.get('userId') ?? null,
        user_name: 'Panel Admin',
        action: 'stock_reset',
        entity_type: 'inventory',
        details: {
          productos, bodegas: enBodegas,
          historial_borrado: borrarHistorial, movimientos, ajustes,
        },
      });
    } catch { /* sin bitácora no se detiene el reinicio */ }

    console.log(`[STOCK RESET] ${(t as any).name}: ${productos} productos, ${enBodegas} filas de bodega`
      + (borrarHistorial ? `, historial borrado (${movimientos} mov., ${ajustes} ajustes)` : ''));

    return ok(c, {
      ok: true, negocio: (t as any).name,
      productos, en_bodegas: enBodegas,
      historial_borrado: borrarHistorial, movimientos, ajustes,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /tenants/:id/products/purge — borra el catálogo de un negocio, POR TANDAS.
 *
 * Se usa cuando un catálogo entró mal: la importación equivocada, el archivo del
 * sistema viejo con los precios corridos, la demo que quedó con productos de
 * prueba. Borrarlos a mano es imposible —hay negocios con más de cinco mil— y
 * una sola petición para todos se corta por tiempo a la mitad, dejando el
 * catálogo peor que antes: medio borrado y sin saber dónde quedó.
 *
 * Por eso va por tandas: el navegador llama hasta que `restantes` llega a cero y
 * muestra el avance. Cada tanda es independiente, así que si se corta la red se
 * retoma donde quedó.
 *
 * Un producto CON ventas o compras no se borra de verdad —se perdería el
 * historial, y las facturas ya emitidas tienen que seguir cuadrando—: se OCULTA,
 * igual que al borrarlo uno por uno desde el inventario. La respuesta dice
 * cuántos se borraron y cuántos se ocultaron, que no es lo mismo.
 */
admin.post('/tenants/:id/products/purge', async (c) => {
  try {
    const { id: tenantId } = c.req.param();
    const body = await c.req.json().catch(() => ({}));
    const porTanda = Math.min(500, Math.max(10, Number(body?.limit ?? 200) || 200));

    const { data: t } = await db.from('tenants').select('id, name').eq('id', tenantId).maybeSingle();
    if (!t) return fail(c, 'Negocio no encontrado', 404);

    /** Cuántos quedan a la vista (los ocultos ya no cuentan). */
    const cuantosQuedan = async (): Promise<number> => {
      const { count } = await db.from('products')
        .select('id', { count: 'exact', head: true })
        .eq('tenant_id', tenantId).is('deleted_at', null);
      return count ?? 0;
    };

    const total = await cuantosQuedan();
    if (total === 0) return ok(c, { total: 0, borrados: 0, ocultados: 0, restantes: 0, fallidos: [] });

    const { data: lote, error: eLote } = await db.from('products')
      .select('id, sku')
      .eq('tenant_id', tenantId).is('deleted_at', null)
      .order('id', { ascending: true }).limit(porTanda);
    if (eLote) throw new Error(eLote.message);
    const ids = (lote ?? []).map((p: any) => String(p.id));
    if (ids.length === 0) return ok(c, { total, borrados: 0, ocultados: 0, restantes: 0, fallidos: [] });

    let borrados = 0, ocultados = 0;
    const fallidos: Array<{ id: string; motivo: string }> = [];

    // Primero se intenta la tanda completa: cuando ningún producto tiene
    // historial —el caso de una importación recién hecha— es una sola consulta.
    const enBloque = await db.from('products').delete().eq('tenant_id', tenantId).in('id', ids);
    if (!enBloque.error) {
      borrados = ids.length;
    } else {
      // Alguno tiene ventas o compras: hay que ir uno por uno para salvar los
      // que sí se pueden borrar y ocultar los que no.
      for (const pid of ids) {
        const uno = await db.from('products').delete().eq('tenant_id', tenantId).eq('id', pid);
        if (!uno.error) { borrados++; continue; }
        const esFk = /foreign key|violates|_items|_fkey|23503/i.test(uno.error.message ?? '');
        if (!esFk) { fallidos.push({ id: pid, motivo: uno.error.message }); continue; }
        /**
         * Se libera el código al ocultar.
         *
         * El `sku` es único por negocio: si el producto oculto se lo queda, el
         * catálogo nuevo no puede volver a usar ese código. Al original se le
         * pega un sufijo para no perder la referencia del historial.
         */
        const sku = (lote ?? []).find((p: any) => String(p.id) === pid)?.sku;
        const sufijo = `#x${Date.now().toString(36)}`;
        const soft = await db.from('products').update({
          deleted_at: new Date().toISOString(),
          sku: sku ? String(sku).slice(0, 40) + sufijo : `del${sufijo}`,
          sku2: null,
        }).eq('tenant_id', tenantId).eq('id', pid);
        if (soft.error) fallidos.push({ id: pid, motivo: soft.error.message });
        else ocultados++;
      }
    }

    const restantes = await cuantosQuedan();
    return ok(c, {
      negocio: (t as any).name,
      total, borrados, ocultados, restantes,
      fallidos: fallidos.slice(0, 20),
      /** Nada avanzó y todavía quedan: el navegador tiene que parar. */
      atascado: borrados === 0 && ocultados === 0 && restantes > 0,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /usage — REPORTE DE USO POR NEGOCIO.
 *
 * Responde a una pregunta que antes había que contestar a mano, negocio por
 * negocio: ¿quién está usando el sistema y quién no?
 *
 * Importa para dos cosas. Para cobrar: un negocio que factura mil veces al mes
 * no puede estar en el mismo plan que uno que factura veinte. Y para no perder
 * clientes: el que dejó de vender hace tres semanas no avisa que se va, se va
 * callado, y cuando llega la factura la cancela. Con la última venta y el último
 * ingreso a la vista, se puede llamar antes.
 *
 * Parámetro `days` (por defecto 30): la ventana que se mide.
 */
admin.get('/usage', async (c) => {
  try {
    const dias = Math.min(365, Math.max(1, Number(c.req.query('days') ?? 30) || 30));
    const hasta = new Date();
    const desde = new Date(hasta.getTime() - dias * 86_400_000);
    const desdeISO = desde.toISOString();

    // ── Negocios ──
    const { data: tenants, error: eT } = await db.from('tenants')
      .select('id, name, is_demo, status, created_at');
    if (eT) throw new Error(eT.message);
    const negocios = (tenants ?? []) as any[];
    if (negocios.length === 0) return ok(c, { desde: desdeISO, dias, negocios: [] });

    // ── Plan de cada uno (la suscripción activa más reciente) ──
    const plan = new Map<string, string | null>();
    {
      const { data: subs } = await db.from('subscriptions')
        .select('tenant_id, created_at, subscription_plans(name)')
        .eq('status', 'active').order('created_at', { ascending: false });
      for (const s of (subs ?? []) as any[]) {
        if (!plan.has(String(s.tenant_id))) plan.set(String(s.tenant_id), s.subscription_plans?.name ?? null);
      }
    }

    /**
     * Las facturas se traen POR PÁGINAS.
     *
     * Supabase corta en 1000 filas por consulta: sin paginar, el reporte diría
     * que los negocios grandes venden menos que los chicos —justo al revés— y
     * nadie lo notaría, porque el número igual se ve razonable.
     */
    const PAGE = 1000;
    interface Uso {
      ventas: number; monto: number; electronicos: number; anuladas: number;
      ultima_venta: string | null; cajas: number;
    }
    const uso = new Map<string, Uso>();
    const deNegocio = (tid: string): Uso => {
      let u = uso.get(tid);
      if (!u) {
        u = { ventas: 0, monto: 0, electronicos: 0, anuladas: 0, ultima_venta: null, cajas: 0 };
        uso.set(tid, u);
      }
      return u;
    };

    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db.from('invoices')
        .select('tenant_id, status, issued_at, total, fe_clave, fe_status')
        .gte('issued_at', desdeISO)
        .order('id', { ascending: true }).range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      const chunk = (data ?? []) as any[];
      for (const r of chunk) {
        const u = deNegocio(String(r.tenant_id));
        if (r.status === 'cancelled') { u.anuladas++; continue; }
        u.ventas++;
        u.monto += Number(r.total || 0);
        // Electrónico solo si de verdad se emitió: el tipo elegido no alcanza.
        if (r.fe_clave && r.fe_status !== 'rejected' && r.fe_status !== 'error') u.electronicos++;
        const f = String(r.issued_at ?? '');
        if (f && (!u.ultima_venta || f > u.ultima_venta)) u.ultima_venta = f;
      }
      if (chunk.length < PAGE) break;
    }

    // ── Cajas abiertas en la ventana (señal de que alguien trabajó) ──
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db.from('cash_sessions')
        .select('tenant_id, opening_date')
        .gte('opening_date', desdeISO)
        .order('id', { ascending: true }).range(from, from + PAGE - 1);
      if (error) break;   // sin cajas no se cae el reporte entero
      const chunk = (data ?? []) as any[];
      for (const r of chunk) deNegocio(String(r.tenant_id)).cajas++;
      if (chunk.length < PAGE) break;
    }

    // ── Usuarios y último ingreso ──
    const usuarios = new Map<string, { total: number; activos: number; ultimo: string | null }>();
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db.from('users')
        .select('tenant_id, last_login_at')
        .order('id', { ascending: true }).range(from, from + PAGE - 1);
      if (error) break;
      const chunk = (data ?? []) as any[];
      for (const u of chunk) {
        const tid = String(u.tenant_id ?? '');
        if (!tid) continue;
        const acc = usuarios.get(tid) ?? { total: 0, activos: 0, ultimo: null };
        acc.total++;
        const l = u.last_login_at ? String(u.last_login_at) : null;
        if (l) {
          if (l >= desdeISO) acc.activos++;
          if (!acc.ultimo || l > acc.ultimo) acc.ultimo = l;
        }
        usuarios.set(tid, acc);
      }
      if (chunk.length < PAGE) break;
    }

    const hoy = Date.now();
    const diasDesde = (f: string | null) =>
      f ? Math.floor((hoy - new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(f) ? f : `${f}Z`).getTime()) / 86_400_000) : null;

    const filas = negocios.map(t => {
      const u = uso.get(String(t.id));
      const us = usuarios.get(String(t.id));
      return {
        tenant_id: t.id,
        name: t.name,
        is_demo: !!t.is_demo,
        status: t.status,
        plan_name: plan.get(String(t.id)) ?? null,
        creado: t.created_at,
        ventas: u?.ventas ?? 0,
        monto: Math.round(u?.monto ?? 0),
        electronicos: u?.electronicos ?? 0,
        anuladas: u?.anuladas ?? 0,
        cajas: u?.cajas ?? 0,
        ultima_venta: u?.ultima_venta ?? null,
        dias_sin_vender: diasDesde(u?.ultima_venta ?? null),
        usuarios: us?.total ?? 0,
        usuarios_activos: us?.activos ?? 0,
        ultimo_ingreso: us?.ultimo ?? null,
        dias_sin_entrar: diasDesde(us?.ultimo ?? null),
      };
    }).sort((a, b) => b.ventas - a.ventas || b.monto - a.monto);

    return ok(c, { desde: desdeISO, hasta: hasta.toISOString(), dias, negocios: filas });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /fe-usage?months=6 — USO DE FACTURACIÓN ELECTRÓNICA, por razón social.
 *
 * Para qué: saber a quién le queda chica la bolsa (y hay que ofrecerle el plan
 * de arriba), a quién le sobra la mitad (y se va a quejar del precio), quién
 * paga FE y no emite —el que cancela el mes que viene— y a quién le están
 * rechazando comprobantes sin que nadie se haya dado cuenta.
 *
 * Se agrupa por RAZÓN SOCIAL, no por negocio, porque la bolsa se cobra así: una
 * sociedad con tres actividades tiene una sola bolsa y la gastan entre las tres.
 * Mostrarlo por negocio daría tres filas, cada una diciendo que usó un tercio.
 *
 * La cuenta de la bolsa vigente (incluidos + arrastre − usados) es la misma de
 * `computeFeQuota`, pero hecha en bloque: esa función resuelve la razón social
 * con varias consultas POR NEGOCIO, y con cien negocios el reporte no cargaba.
 * Si se cambia la regla de la bolsa, hay que cambiarla en los dos lados.
 */
admin.get('/fe-usage', async (c) => {
  try {
    const meses = Math.min(24, Math.max(1, Number(c.req.query('months') ?? 6) || 6));
    const PAGE = 1000;

    // Primer día del mes, hace `meses-1` meses, en hora de Costa Rica (00:00 CR = 06:00 UTC).
    const crNow = new Date(Date.now() - 6 * 3_600_000);
    const desdeMes = new Date(Date.UTC(crNow.getUTCFullYear(), crNow.getUTCMonth() - (meses - 1), 1, 6, 0, 0));
    const desdeISO = desdeMes.toISOString();
    /** Etiqueta de mes (2026-10) de una fecha, en hora de Costa Rica. */
    const mesDe = (f: string): string => {
      const d = new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(f) ? f : `${f}Z`);
      if (isNaN(d.getTime())) return '';
      const cr = new Date(d.getTime() - 6 * 3_600_000);
      return `${cr.getUTCFullYear()}-${String(cr.getUTCMonth() + 1).padStart(2, '0')}`;
    };
    const etiquetas: string[] = [];
    for (let i = 0; i < meses; i++) {
      const d = new Date(Date.UTC(crNow.getUTCFullYear(), crNow.getUTCMonth() - (meses - 1 - i), 1));
      etiquetas.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    }

    // ── Negocios, planes y config de FE (todo en bloque) ──
    const { data: tenants, error: eT } = await db.from('tenants')
      .select('id, name, is_demo, status, created_at');
    if (eT) throw new Error(eT.message);
    const negocios = (tenants ?? []) as any[];
    const nombre = new Map<string, any>(negocios.map(t => [String(t.id), t]));

    const planSaaS = new Map<string, { name: string | null; price: number | null }>();
    {
      const { data: subs } = await db.from('subscriptions')
        .select('tenant_id, created_at, subscription_plans(name, price)')
        .eq('status', 'active').order('created_at', { ascending: false });
      for (const s of (subs ?? []) as any[]) {
        const k = String(s.tenant_id);
        if (!planSaaS.has(k)) planSaaS.set(k, {
          name: s.subscription_plans?.name ?? null,
          price: s.subscription_plans?.price ?? null,
        });
      }
    }

    const cfgDe = new Map<string, any>();
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db.from('settings').select('tenant_id, config')
        .eq('type', 'electronic-invoice')
        .order('tenant_id', { ascending: true }).range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      const chunk = (data ?? []) as any[];
      for (const r of chunk) cfgDe.set(String(r.tenant_id), r.config ?? {});
      if (chunk.length < PAGE) break;
    }

    const catalogo = new Map<string, any>();
    {
      const { data } = await db.from('fe_plan_catalog').select('*');
      for (const p of (data ?? []) as any[]) catalogo.set(String(p.id), p);
    }

    // Matriz del grupo de cada negocio: la bolsa de una sucursal es de la matriz.
    const matrizDe = new Map<string, string>();
    {
      const { data: miembros } = await db.from('tenant_group_members').select('tenant_id, group_id');
      const { data: grupos } = await db.from('tenant_groups').select('id, main_tenant_id');
      const mainDeGrupo = new Map<string, string>();
      for (const g of (grupos ?? []) as any[]) {
        if (g.main_tenant_id) mainDeGrupo.set(String(g.id), String(g.main_tenant_id));
      }
      for (const m of (miembros ?? []) as any[]) {
        const main = mainDeGrupo.get(String(m.group_id));
        if (main && main !== String(m.tenant_id)) matrizDe.set(String(m.tenant_id), main);
      }
    }

    const cedula = (id: string): string => {
      const propia = cfgDe.get(id) ?? {};
      const comp = String(propia.fe_shared_from ?? '').trim();
      const fuente = comp && comp !== id ? (cfgDe.get(comp) ?? propia) : propia;
      return String(fuente?.emisor_identification ?? '').replace(/\D/g, '').replace(/^0+/, '');
    };

    /** Mismo criterio que `razonSocialDe`, resuelto con lo ya cargado. */
    const titularDe = (id: string): string => {
      const cfg = cfgDe.get(id) ?? {};
      const comp = String(cfg.fe_shared_from ?? '').trim();
      if (comp && comp !== id && nombre.has(comp)) return comp;
      const matriz = matrizDe.get(id);
      if (matriz && nombre.has(matriz)) {
        const propia = cedula(id);
        // Sin cédula propia (aún sin FE) o con la misma: es de la sociedad de la matriz.
        if (!propia || propia === cedula(matriz)) return matriz;
      }
      return id;
    };

    // ── Comprobantes electrónicos, por negocio y por mes ──
    interface Cuenta { docs: number; nc: number; nd: number; rechazados: number; monto: number; ultimo: string | null; }
    const nuevaCuenta = (): Cuenta => ({ docs: 0, nc: 0, nd: 0, rechazados: 0, monto: 0, ultimo: null });
    /** tenant → mes → cuenta. */
    const porNegocio = new Map<string, Map<string, Cuenta>>();
    const cuenta = (tid: string, mes: string): Cuenta => {
      let m = porNegocio.get(tid);
      if (!m) { m = new Map(); porNegocio.set(tid, m); }
      let a = m.get(mes);
      if (!a) { a = nuevaCuenta(); m.set(mes, a); }
      return a;
    };

    /**
     * Comprobantes de la BOLSA VIGENTE, contados por fecha.
     *
     * La bolsa arranca en `fe_quota_start` del titular (se reinicia al renovar).
     * Agrupando por mes no alcanzaba: una bolsa que arrancó el 18 contaría
     * también lo del 1 al 17, que ya se cobró en la bolsa anterior.
     */
    const inicioBolsaDe = new Map<string, string>();
    for (const t of negocios) {
      const cfgTit = cfgDe.get(titularDe(String(t.id))) ?? {};
      const ini = String(cfgTit.fe_quota_start ?? '').trim();
      if (ini) inicioBolsaDe.set(String(t.id), ini);
    }
    const bolsaDe = new Map<string, number>();

    /**
     * Desde dónde se piden las facturas.
     *
     * Normalmente, la ventana del reporte. Pero una bolsa puede haber arrancado
     * ANTES —se renueva cuando el cliente paga, no el primero de mes—: pidiendo
     * solo la ventana, a esa bolsa le faltarían comprobantes y el reporte diría
     * que le queda saldo cuando ya se pasó.
     */
    let desdeConsulta = desdeISO;
    for (const ini of inicioBolsaDe.values()) if (ini < desdeConsulta) desdeConsulta = ini;

    const falló = (s: any) => s === 'rejected' || s === 'error';
    const COLS = 'tenant_id, created_at, issued_at, total, fe_clave, fe_status, fe_nc_clave, fe_nc_status, fe_nd_clave, fe_nd_status';
    let columnasCompletas = true;
    for (let from = 0; ; from += PAGE) {
      let q = db.from('invoices').select(columnasCompletas ? COLS : 'tenant_id, created_at, issued_at, total, fe_clave, fe_status')
        .gte('created_at', desdeConsulta)
        .order('id', { ascending: true }).range(from, from + PAGE - 1);
      q = columnasCompletas
        ? q.or('fe_clave.not.is.null,fe_nc_clave.not.is.null,fe_nd_clave.not.is.null')
        : q.not('fe_clave', 'is', null);
      const { data, error } = await q;
      if (error) {
        // Columnas de NC/ND sin migrar: se cuenta lo que sí existe y se sigue.
        if (columnasCompletas) { columnasCompletas = false; from -= PAGE; continue; }
        throw new Error(error.message);
      }
      const chunk = (data ?? []) as any[];
      for (const r of chunk) {
        const mes = mesDe(String(r.issued_at ?? r.created_at ?? ''));
        if (!mes) continue;
        const a = cuenta(String(r.tenant_id), mes);
        if (r.fe_clave) {
          if (falló(r.fe_status)) a.rechazados++;
          else { a.docs++; a.monto += Number(r.total || 0); }
        }
        if (r.fe_nc_clave && !falló(r.fe_nc_status)) a.nc++;
        if (r.fe_nd_clave && !falló(r.fe_nd_status)) a.nd++;
        const f = String(r.issued_at ?? r.created_at ?? '');
        if (f && (!a.ultimo || f > a.ultimo)) a.ultimo = f;

        const tid = String(r.tenant_id);
        const ini = inicioBolsaDe.get(tid);
        const creada = String(r.created_at ?? r.issued_at ?? '');
        if (!ini || (creada && creada >= ini)) {
          let n = 0;
          if (r.fe_clave && !falló(r.fe_status)) n++;
          if (r.fe_nc_clave && !falló(r.fe_nc_status)) n++;
          if (r.fe_nd_clave && !falló(r.fe_nd_status)) n++;
          if (n) bolsaDe.set(tid, (bolsaDe.get(tid) ?? 0) + n);
        }
      }
      if (chunk.length < PAGE) break;
    }

    // ── Una fila por razón social ──
    interface Fila {
      titular: string; name: string; is_demo: boolean; status: string;
      cedula: string; miembros: { id: string; name: string }[];
      plan_saas: string | null; plan_saas_precio: number | null;
      fe_plan_id: string | null; fe_plan_name: string | null; fe_plan_precio: number | null;
      incluidos_plan: number; arrastre: number; incluidos: number;
      precio_extra: number; bolsa_desde: string | null;
      usados_bolsa: number; disponibles: number | null; excedente: number; cargo_extra: number;
      pct_bolsa: number | null;
      por_mes: Record<string, number>;
      total_periodo: number; promedio_mes: number; mejor_mes: number;
      notas: number; rechazados: number; monto_facturado: number;
      ultimo: string | null; dias_sin_emitir: number | null;
      /** Qué conviene hacer con este cliente. */
      senal: 'sobre_cuota' | 'al_limite' | 'holgado' | 'paga_y_no_usa' | 'sin_plan' | 'ilimitado' | 'normal';
    }

    const grupos = new Map<string, string[]>();
    for (const t of negocios) {
      const tit = titularDe(String(t.id));
      const g = grupos.get(tit) ?? [];
      g.push(String(t.id));
      grupos.set(tit, g);
    }

    const hoy = Date.now();
    const filas: Fila[] = [];
    for (const [titular, miembros] of grupos) {
      const cfg = cfgDe.get(titular) ?? {};
      const planFe = cfg.fe_plan_id ? catalogo.get(String(cfg.fe_plan_id)) : null;

      // Suma de todos los negocios de la razón social.
      const porMes: Record<string, number> = {};
      for (const e of etiquetas) porMes[e] = 0;
      let notas = 0, rechazados = 0, monto = 0, ultimo: string | null = null;
      for (const id of miembros) {
        for (const [mes, a] of (porNegocio.get(id) ?? new Map<string, Cuenta>())) {
          // Puede haber meses anteriores a la ventana (se piden por la bolsa
          // vigente): esos no entran en los totales del período.
          if (!(mes in porMes)) continue;
          porMes[mes] += a.docs + a.nc + a.nd;
          notas += a.nc + a.nd;
          rechazados += a.rechazados;
          monto += a.monto;
          if (a.ultimo && (!ultimo || a.ultimo > ultimo)) ultimo = a.ultimo;
        }
      }
      const total = etiquetas.reduce((s, e) => s + porMes[e], 0);

      // Nada de FE y nada emitido: no es cliente de FE, no ensucia el reporte.
      const incluidosPlan = Number(cfg.fe_included_docs ?? 0);
      if (!cfg.fe_plan_id && !incluidosPlan && total === 0 && rechazados === 0) continue;

      // Bolsa VIGENTE: desde `fe_quota_start` (se reinicia al renovar).
      const bolsaDesde = String(cfg.fe_quota_start ?? '').trim() || null;
      // Sin `fe_quota_start` la bolsa arranca con el negocio: vale todo el período.
      let usadosBolsa = 0;
      for (const id of miembros) usadosBolsa += bolsaDe.get(id) ?? 0;
      const arrastre = Math.max(0, Number(cfg.fe_quota_carryover ?? 0));
      const incluidos = incluidosPlan > 0 ? incluidosPlan + arrastre : 0;
      const disponibles = incluidos > 0 ? incluidos - usadosBolsa : null;
      const excedente = incluidos > 0 ? Math.max(0, usadosBolsa - incluidos) : 0;
      const precioExtra = Number(cfg.fe_extra_fee ?? 0);
      const pct = incluidos > 0 ? Math.round((usadosBolsa / incluidos) * 100) : null;
      const t = nombre.get(titular) ?? { name: titular, is_demo: false, status: '—' };
      const dias = ultimo
        ? Math.floor((hoy - new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(ultimo) ? ultimo : `${ultimo}Z`).getTime()) / 86_400_000)
        : null;

      /**
       * La señal es el reporte: es lo que hay que hacer con el cliente.
       *
       * «Paga y no usa» es la más valiosa y la que nunca se veía: tiene plan de
       * FE contratado y no emitió nada en el período. Ese es el que no renueva.
       */
      const senal: Fila['senal'] =
        excedente > 0 ? 'sobre_cuota'
        : (cfg.fe_plan_id || incluidos > 0) && total === 0 ? 'paga_y_no_usa'
        : pct !== null && pct >= 85 ? 'al_limite'
        : pct !== null && pct <= 35 && total > 0 ? 'holgado'
        : incluidos === 0 && total > 0 ? (cfg.fe_plan_id ? 'ilimitado' : 'sin_plan')
        : 'normal';

      filas.push({
        titular, name: t.name, is_demo: !!t.is_demo, status: t.status,
        cedula: cedula(titular),
        miembros: miembros.map(id => ({ id, name: nombre.get(id)?.name ?? id })),
        plan_saas: planSaaS.get(titular)?.name ?? null,
        plan_saas_precio: planSaaS.get(titular)?.price ?? null,
        fe_plan_id: cfg.fe_plan_id ?? null,
        fe_plan_name: planFe?.name ?? null,
        fe_plan_precio: planFe?.price == null ? null : Number(planFe.price),
        incluidos_plan: incluidosPlan, arrastre, incluidos,
        precio_extra: precioExtra, bolsa_desde: bolsaDesde,
        usados_bolsa: usadosBolsa, disponibles, excedente,
        cargo_extra: precioExtra * excedente,
        pct_bolsa: pct,
        por_mes: porMes,
        total_periodo: total,
        promedio_mes: Math.round(total / meses),
        mejor_mes: etiquetas.reduce((m, e) => Math.max(m, porMes[e]), 0),
        notas, rechazados, monto_facturado: Math.round(monto),
        ultimo, dias_sin_emitir: dias,
        senal,
      });
    }

    filas.sort((a, b) => b.total_periodo - a.total_periodo || b.usados_bolsa - a.usados_bolsa);

    // El catálogo va en la respuesta para poder ofrecer «el plan de arriba» sin
    // tener que ir a buscarlo a otra pantalla.
    const planes = [...catalogo.values()]
      .filter(p => p.is_active !== false)
      .map(p => ({
        id: p.id, name: p.name, price: Number(p.price ?? 0),
        docs_per_month: p.docs_per_month == null ? null : Number(p.docs_per_month),
        extra_doc_price: Number(p.extra_doc_price ?? 0),
      }))
      .sort((a, b) => (a.docs_per_month ?? 1e9) - (b.docs_per_month ?? 1e9));

    return ok(c, { meses: etiquetas, desde: desdeISO, negocios: filas, planes });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /invoices-monthly — conteo de facturas no anuladas del mes en curso por
// tenant. Reservado para tracking de Facturación Electrónica futura, donde
// el costo del servicio suele ir por volumen mensual.
// Respuesta: [{ tenant_id, count, period_start, period_end }]
admin.get('/invoices-monthly', async (c) => {
  try {
    // Mes actual en HORA COSTA RICA (UTC-6, sin horario de verano): del día 1 a las
    // 00:00 CR hasta el 1° del mes siguiente 00:00 CR. Como issued_at se guarda en
    // UTC, 00:00 CR = 06:00 UTC.
    const crNow = new Date(Date.now() - 6 * 3600 * 1000);
    const y = crNow.getUTCFullYear(), m = crNow.getUTCMonth();
    const periodStart = new Date(Date.UTC(y, m, 1, 6, 0, 0)).toISOString();
    const periodEnd   = new Date(Date.UTC(y, m + 1, 1, 6, 0, 0)).toISOString();

    // ⚠️ Paginado: Supabase devuelve máx 1000 filas por query. Con muchos
    // comprobantes en el mes se truncaba y SUBCONTABA. Traemos TODO por páginas.
    const PAGE = 1000;
    const fetchAll = async (cols: string): Promise<{ data?: any[]; error?: any }> => {
      const all: any[] = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await db.from('invoices').select(cols)
          .gte('issued_at', periodStart).lt('issued_at', periodEnd)
          .order('id', { ascending: true }).range(from, from + PAGE - 1);
        if (error) return { error };
        const chunk = data ?? [];
        all.push(...chunk);
        if (chunk.length < PAGE) break;   // última página
      }
      return { data: all };
    };
    let sel = await fetchAll('tenant_id, status, issued_at, route_id, document_type, fe_clave, fe_status');
    // Si las columnas fe_clave/document_type no existen aún, reintenta sin ellas.
    // OJO: en ese caso NINGÚN comprobante puede contarse como electrónico (no hay
    // con qué distinguirlo) → todos los negocios saldrían con 0. Se reporta en
    // `?debug=1` para no quedarse adivinando.
    let feColumnsMissing = false;
    const firstError = sel.error?.message ?? null;
    if (sel.error && /fe_clave|document_type|fe_status/.test(sel.error.message ?? '')) {
      feColumnsMissing = true;
      sel = await fetchAll('tenant_id, status, issued_at, route_id');
    }
    if (sel.error) throw new Error(sel.error.message);

    // Un comprobante es ELECTRÓNICO solo si REALMENTE se emitió a Hacienda (tiene
    // clave) y NO fue rechazado / con error. NO basta con que el document_type sea
    // electrónico: ese campo guarda lo que el usuario SELECCIONÓ. Un electrónico
    // rechazado no es válido → cuenta como corriente (la venta igual ocurrió).
    const isElectronic = (r: any) => !!r.fe_clave && r.fe_status !== 'rejected' && r.fe_status !== 'error';

    const total: Record<string, number> = {};   // facturas del mes SIN anuladas NI distribución
    const electronic: Record<string, number> = {};
    const corriente: Record<string, number> = {};
    const distCounts: Record<string, number> = {};
    for (const row of (sel.data ?? []) as any[]) {
      if (row.status === 'cancelled') continue;   // anuladas NO cuentan
      const tid = row.tenant_id as string;
      if (row.route_id) {                         // distribución va aparte, NO en el total
        distCounts[tid] = (distCounts[tid] ?? 0) + 1;
        continue;
      }
      total[tid] = (total[tid] ?? 0) + 1;         // solo no-anuladas y no-distribución
      if (isElectronic(row)) {
        electronic[tid] = (electronic[tid] ?? 0) + 1;
      } else {
        corriente[tid] = (corriente[tid] ?? 0) + 1;
      }
    }
    const tids = new Set([...Object.keys(total), ...Object.keys(electronic), ...Object.keys(corriente), ...Object.keys(distCounts)]);
    const out = Array.from(tids).map((tenant_id) => {
      const el = electronic[tenant_id] ?? 0;
      const co = corriente[tenant_id] ?? 0;
      return {
        tenant_id,
        count: total[tenant_id] ?? 0,         // TODAS las facturas del mes (CR)
        electronic_count: el,                 // facturas/tiquetes electrónicos
        corriente_count: co,                  // tiquetes corrientes
        distribution_count: distCounts[tenant_id] ?? 0,
        period_start: periodStart, period_end: periodEnd,
      };
    });
    // ?debug=1 — por qué el conteo de ELECTRÓNICOS sale en 0. Muestra si faltan las
    // columnas FE, cuántas filas traen clave y cómo se reparten los fe_status.
    if (c.req.query('debug') === '1') {
      const rows = (sel.data ?? []) as any[];
      const statusCount: Record<string, number> = {};
      let withClave = 0, withIssuedAt = 0;
      for (const r of rows) {
        const st = r.fe_status == null ? '(null)' : String(r.fe_status);
        statusCount[st] = (statusCount[st] ?? 0) + 1;
        if (r.fe_clave) withClave++;
        if (r.issued_at) withIssuedAt++;
      }
      return ok(c, {
        counts: out,
        debug: {
          period: { start: periodStart, end: periodEnd },
          rows_in_period: rows.length,
          fe_columns_missing: feColumnsMissing,
          first_query_error: firstError,
          rows_with_fe_clave: withClave,
          rows_with_issued_at: withIssuedAt,
          fe_status_breakdown: statusCount,
          hint: feColumnsMissing
            ? 'Las columnas fe_clave/fe_status/document_type no se pudieron leer: sin ellas TODO se cuenta como corriente.'
            : withClave === 0
              ? 'Ninguna factura del mes tiene fe_clave: o no se emitió a Hacienda, o la clave no se está guardando.'
              : 'Hay comprobantes con clave; revisá fe_status_breakdown (rejected/error NO cuentan como electrónicos).',
        },
      });
    }
    return ok(c, out);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /renew — call admin_renew_subscription() RPC
admin.post('/renew', async (c) => {
  try {
    const { p_tenant_id, p_plan_id, p_ends_at } = await c.req.json();

    /**
     * SIN VENCIMIENTO: `ends_at` en null.
     *
     * Es como el sistema representa «no vence»: el control de acceso deja pasar
     * cualquier suscripción sin fecha de fin. La función de la base exige una
     * fecha, así que este caso se inserta directo.
     */
    if (!p_ends_at) {
      const { data: sub, error: eSub } = await db.from('subscriptions').insert({
        tenant_id: p_tenant_id, plan_id: p_plan_id ?? null, status: 'active',
        auto_renew: false, ends_at: null,
      }).select('id').single();
      if (eSub) throw new Error(eSub.message);
      await db.from('tenants')
        .update({ subscription_id: (sub as any).id, updated_at: new Date().toISOString() })
        .eq('id', p_tenant_id);
      return ok(c, { subscription_id: (sub as any).id, ends_at: null, sin_vencimiento: true });
    }

    const { data, error } = await db.rpc('admin_renew_subscription', { p_tenant_id, p_plan_id, p_ends_at });
    if (error) throw new Error(error.message);

    // Link subscription_id on tenant (non-critical)
    if (data?.subscription_id) {
      await db.from('tenants').update({ subscription_id: data.subscription_id }).eq('id', p_tenant_id);
    }

    /**
     * La fecha que quedó guardada tiene que ser la que se pidió.
     *
     * El panel manda la fecha FINAL ya calculada. La función de la base le
     * sumaba además su propio plazo, así que renovar «1 mes» dejaba la
     * suscripción vencida dos meses después. Acá se comprueba y se corrige: así
     * queda bien aunque la base todavía tenga la versión vieja de la función
     * (migración 112 sin correr).
     */
    let corregido = false;
    const pedida = String(p_ends_at ?? '').slice(0, 10);
    const subId = (data as any)?.subscription_id;
    if (subId && /^\d{4}-\d{2}-\d{2}$/.test(pedida)) {
      const { data: sub } = await db.from('subscriptions')
        .select('ends_at').eq('id', subId).maybeSingle();
      const guardada = String((sub as any)?.ends_at ?? '').slice(0, 10);
      if (guardada && guardada !== pedida) {
        // Fin de ESE día: «vence el 13» significa que el 13 todavía se trabaja.
        const finDelDia = `${pedida}T23:59:59`;
        await db.from('subscriptions').update({ ends_at: finDelDia }).eq('id', subId);
        corregido = true;
        console.warn(`[renew] la base guardó ${guardada} en vez de ${pedida}: corregido. `
          + 'Corré la migración 112 para arreglarlo en el origen.');
      }
    }

    return ok(c, { ...(data as any), ends_at_pedida: pedida, corregido });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PATCH /tenants/:id/status — toggle active/suspended
admin.patch('/tenants/:id/status', async (c) => {
  try {
    const { id } = c.req.param();
    const { status, subscription_id } = await c.req.json();

    const { error: te } = await db.from('tenants').update({ status }).eq('id', id);
    // Suspender o reactivar tiene que sentirse YA, no cuando venza la memoria
    // corta del middleware.
    forgetCachedTenant(id);
    if (te) throw new Error(te.message);

    if (subscription_id) {
      const subStatus = status === 'suspended' ? 'inactive' : 'active';
      await db.from('subscriptions').update({ status: subStatus, updated_at: new Date().toISOString() }).eq('id', subscription_id);
    }
    return ok(c, { ok: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PATCH /tenants/:id/subscription — link subscription_id on tenant
admin.patch('/tenants/:id/subscription', async (c) => {
  try {
    const { id } = c.req.param();
    const { subscription_id } = await c.req.json();
    const { error } = await db.from('tenants').update({ subscription_id }).eq('id', id);
    if (error) throw new Error(error.message);
    return ok(c, { ok: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * PUT /tenants/:id/name — cambiarle el nombre al negocio.
 *
 * Es el nombre con el que el negocio aparece en el panel, en el selector de
 * empresa y —salvo que tenga uno propio en Configuración— el que sale impreso en
 * el ticket. Hasta ahora había que corregirlo en la base.
 *
 * NO toca la razón social ni el nombre comercial de los datos de FE: esos tienen
 * que coincidir con lo inscrito ante Hacienda, y cambiarlos acá haría que los
 * comprobantes salgan a nombre equivocado.
 */
admin.put('/tenants/:id/name', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const { id } = c.req.param();
    const b = await c.req.json().catch(() => ({} as any));
    const nombre = String(b?.name ?? '').trim();
    if (nombre.length < 2) return fail(c, 'El nombre tiene que tener al menos 2 caracteres.', 422);
    if (nombre.length > 120) return fail(c, 'El nombre es demasiado largo (máximo 120 caracteres).', 422);

    const { data: antes } = await db.from('tenants').select('name').eq('id', id).maybeSingle();
    if (!antes) return fail(c, 'Negocio no encontrado', 404);

    const { error } = await db.from('tenants')
      .update({ name: nombre, updated_at: new Date().toISOString() }).eq('id', id);
    if (error) throw new Error(error.message);
    // El middleware guarda el negocio en memoria corta: sin esto, el nombre viejo
    // seguiría apareciendo un rato.
    forgetCachedTenant(id);

    /**
     * El ticket imprime `general.businessName`. Se actualiza SOLO si venía igual
     * al nombre anterior (o vacío): si el negocio puso ahí otro rótulo a
     * propósito, no se le pisa.
     */
    let ticket_actualizado = false;
    try {
      const { data: row } = await db.from('settings').select('config')
        .eq('tenant_id', id).eq('type', 'general').maybeSingle();
      const cfg: Record<string, any> = { ...((row as any)?.config ?? {}) };
      const actual = String(cfg.businessName ?? '').trim();
      if (!actual || actual === String((antes as any).name ?? '').trim() || actual === 'Mi Negocio') {
        cfg.businessName = nombre;
        await db.from('settings').upsert({
          tenant_id: id, type: 'general', config: cfg, updated_at: new Date().toISOString(),
        }, { onConflict: 'tenant_id,type' });
        ticket_actualizado = true;
      }
    } catch (e: any) { console.warn('[admin] nombre en settings general:', e?.message); }

    return ok(c, { ok: true, name: nombre, anterior: (antes as any).name ?? null, ticket_actualizado });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /delete-owner — delete tenant and all data via edge function
admin.post('/delete-owner', async (c) => {
  try {
    const { tenantId, ownerId } = await c.req.json();
    if (!tenantId) return fail(c, 'Falta el negocio a eliminar', 422);

    const { data: negocio } = await db.from('tenants').select('id, name').eq('id', tenantId).maybeSingle();
    if (!negocio) return ok(c, { deleted: true, ya_no_existia: true });

    /**
     * El borrado va ENTERO en la base, en una sola transacción.
     *
     * La migración 109 impide borrar facturas ya emitidas a Hacienda y la
     * válvula que lo permite (`permitir_borrado_masivo`) dura solo lo que dura
     * la transacción. Como cada consulta del backend es su propia transacción,
     * abrirla desde acá no servía de nada: la factura emitida no se borraba, el
     * negocio quedaba con datos colgando y el panel decía «eliminado» igual.
     */
    const cascada = await db.rpc('delete_tenant_cascade', { p_tenant: tenantId });
    if (!cascada.error) {
      return ok(c, { deleted: true, detalle: cascada.data ?? null });
    }
    const faltaLaFuncion = /delete_tenant_cascade|does not exist|schema cache|PGRST202/i.test(cascada.error.message ?? '');
    if (!faltaLaFuncion) {
      return fail(c,
        `No se pudo eliminar "${(negocio as any).name}".\n\nDetalle: ${cascada.error.message}`
        + '\n\nEl negocio quedó como estaba.', 409);
    }
    // Sin la migración 114: se intenta como antes, avisando si no alcanza.
    console.warn('[delete-owner] falta la migración 114 (delete_tenant_cascade); se borra por partes');
    try { await db.rpc('permitir_borrado_masivo'); }
    catch { /* migración 109 sin correr */ }

    // Orden de dependencias conocido. Se ignoran los errores de tabla o columna
    // que no existan: cada instalación tiene módulos distintos.
    const enOrden = [
      'invoice_items', 'invoices', 'expenses', 'purchases', 'accounts_payable',
      'reservation_payments', 'reservation_items', 'reservations',
      'products', 'product_categories', 'categories', 'unit_types', 'suppliers',
      'cash_sessions', 'settings', 'user_tenants', 'tenant_group_members',
      'tenant_fe_plans', 'subscriptions', 'users',
    ];
    const borrar = async (tabla: string) => {
      const { error } = await db.from(tabla).delete().eq('tenant_id', tenantId);
      if (error && !/does not exist|relation|column/i.test(error.message)) {
        console.warn(`[delete-owner] ${tabla}:`, error.message);
      }
      return error ?? null;
    };
    for (const tabla of enOrden) await borrar(tabla);

    /**
     * Y ahora el negocio, de verdad.
     *
     * Antes se intentaba borrar y se respondía «eliminado» sin mirar el
     * resultado: con cualquier tabla que todavía apuntara al negocio —una
     * bodega, una ruta, un apartado— la base rechazaba el borrado, el negocio
     * seguía ahí y el panel decía que se había eliminado. El usuario lo borraba
     * una y otra vez y volvía a aparecer.
     *
     * El rechazo de la base dice EN QUÉ TABLA quedó la referencia. Se usa eso
     * para limpiarla y reintentar; si después de varias vueltas sigue sin poder,
     * se devuelve el motivo en vez de fingir que se borró.
     */
    let ultimoError: string | null = null;
    const limpiadas: string[] = [];
    for (let intento = 0; intento < 12; intento++) {
      const { error } = await db.from('tenants').delete().eq('id', tenantId);
      if (!error) { ultimoError = null; break; }
      ultimoError = error.message;
      const m = /on table "([^"]+)"/i.exec(error.message);
      const tabla = m?.[1];
      if (!tabla || limpiadas.includes(tabla)) break;
      limpiadas.push(tabla);
      const { error: e2 } = await db.from(tabla).delete().eq('tenant_id', tenantId);
      // La tabla puede no tener `tenant_id` (cuelga de otra fila, no del negocio).
      if (e2) { ultimoError = `${error.message} · no se pudo limpiar ${tabla}: ${e2.message}`; break; }
    }

    // Se comprueba: si sigue existiendo, NO se dice que se borró.
    const { data: sigue } = await db.from('tenants').select('id').eq('id', tenantId).maybeSingle();
    if (sigue) {
      const porFactura = /emitida a Hacienda|restrict_violation/i.test(ultimoError ?? '');
      return fail(c,
        `No se pudo eliminar "${(negocio as any).name}": todavía hay datos que dependen de él.`
        + (ultimoError ? `\n\nDetalle: ${ultimoError}` : '')
        + (porFactura
          ? '\n\nEl negocio tiene comprobantes ya emitidos a Hacienda. Para poder borrarlo hace falta '
            + 'correr la migración 114 (delete_tenant_cascade), que hace el borrado completo en una sola transacción.'
          : '\n\nEl negocio quedó como estaba. Pasalo a inactivo o avisá para borrar esos datos primero.'),
        409);
    }

    void ownerId;
    return ok(c, { deleted: true, tablas_limpiadas: limpiadas });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /send-password-reset — envía al dueño un correo (vía Supabase) para que
// él mismo cambie su contraseña. body: { ownerId?, tenantId? }.
admin.post('/send-password-reset', async (c) => {
  try {
    const { ownerId, tenantId } = await c.req.json();
    // Resolver email del dueño.
    let uid: string | null = ownerId ?? null;
    if (!uid && tenantId) {
      const { data: t } = await db.from('tenants').select('owner_id').eq('id', tenantId).maybeSingle();
      uid = (t as any)?.owner_id ?? null;
    }
    if (!uid) return fail(c, 'No se encontró el usuario dueño', 422);

    let email: string | undefined;
    const { data: u } = await db.from('users').select('email').eq('id', uid).maybeSingle();
    email = u?.email ?? undefined;
    if (!email) {
      try { const { data: au } = await db.auth.admin.getUserById(uid); email = au?.user?.email ?? undefined; } catch { /* ignore */ }
    }
    if (!email) return fail(c, 'El dueño no tiene un correo válido', 422);

    // Enviar el correo de restablecimiento por medio de Supabase.
    const frontend = (process.env.FRONTEND_URL ?? '').split(',')[0]?.trim() || '';
    const redirectTo = frontend ? `${frontend}/auth/reset-password` : undefined;
    const { error } = await anonClient.auth.resetPasswordForEmail(email, redirectTo ? { redirectTo } : undefined);
    if (error) throw new Error(error.message);
    return ok(c, { message: 'Correo de cambio de contraseña enviado', email });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /set-subscription-price — fija el monto de venta del plan para un negocio.
// body: { tenantId, price }  (price null/'' = volver al precio del plan).
admin.post('/set-subscription-price', async (c) => {
  try {
    const { tenantId, price } = await c.req.json();
    if (!tenantId) return fail(c, 'tenantId requerido', 422);
    const value = (price === null || price === '' || price === undefined) ? null : Number(price);
    if (value != null && (isNaN(value) || value < 0)) return fail(c, 'Precio inválido', 422);

    // Suscripción más reciente del tenant.
    const { data: sub } = await db.from('subscriptions')
      .select('id').eq('tenant_id', tenantId)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (!sub) return fail(c, 'El negocio no tiene suscripción', 404);

    const { error } = await db.from('subscriptions')
      .update({ custom_price: value, updated_at: new Date().toISOString() })
      .eq('id', (sub as any).id);
    if (error) throw new Error(error.message);
    return ok(c, { custom_price: value });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /set-subscription-days — fija los DÍAS RESTANTES de la suscripción.
// body: { tenantId, days }  → ends_at = hoy + days, status 'active'.
admin.post('/set-subscription-days', async (c) => {
  try {
    const { tenantId, days } = await c.req.json();
    if (!tenantId) return fail(c, 'tenantId requerido', 422);
    const d = Number(days);
    if (isNaN(d) || d < 0 || d > 3650) return fail(c, 'Días inválidos (0 a 3650)', 422);

    // Suscripción más reciente del tenant.
    const { data: sub } = await db.from('subscriptions')
      .select('id').eq('tenant_id', tenantId)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (!sub) return fail(c, 'El negocio no tiene suscripción', 404);

    const endsAt = new Date(Date.now() + d * 24 * 60 * 60 * 1000).toISOString();
    const { error } = await db.from('subscriptions')
      .update({ ends_at: endsAt, status: 'active', updated_at: new Date().toISOString() })
      .eq('id', (sub as any).id);
    if (error) throw new Error(error.message);
    return ok(c, { ends_at: endsAt, days: d });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /change-plan — update plan for a tenant
admin.post('/change-plan', async (c) => {
  try {
    const { tenantId, newPlanId } = await c.req.json();
    if (!tenantId || !newPlanId) return fail(c, 'tenantId y newPlanId requeridos', 422);

    const { error: te } = await db.from('tenants').update({ plan_id: newPlanId }).eq('id', tenantId);
    if (te) throw new Error(te.message);

    // Actualizar la suscripción ACTIVA. Si no hay ninguna (sucursales enlazadas o
    // creadas sin plan), se CREA una — antes solo se actualizaba y quedaba el
    // tenant con plan_id pero sin suscripción activa ("básico pero a la vez no").
    const { data: updated } = await db.from('subscriptions')
      .update({ plan_id: newPlanId, status: 'active', updated_at: new Date().toISOString() })
      .eq('tenant_id', tenantId).eq('status', 'active').select('id');

    if (!updated || updated.length === 0) {
      const { data: plan } = await db.from('subscription_plans')
        .select('billing_cycle').eq('id', newPlanId).maybeSingle();
      const nowISO = new Date().toISOString();
      // Vitalicio → sin fecha de fin (ver utils/planCiclo).
      const endsAt = finISOSegunCiclo((plan as any)?.billing_cycle);
      const { data: sub, error: sErr } = await db.from('subscriptions').insert({
        tenant_id: tenantId, plan_id: newPlanId, status: 'active',
        started_at: nowISO, ends_at: endsAt, auto_renew: true,
      }).select('id').single();
      if (sErr) throw new Error(sErr.message);
      if ((sub as any)?.id) {
        await db.from('tenants').update({ subscription_id: (sub as any).id }).eq('id', tenantId);
      }
    }
    return ok(c, { ok: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── Comprobantes de pago de tenants ────────────────────────────────────────
// Ver migrations/10_payment_receipts.sql

// GET /payment-receipts?tenant_id=&type=&from=&to=
admin.get('/payment-receipts', async (c) => {
  try {
    const tenantId = c.req.query('tenant_id');
    const type     = c.req.query('type');     // 'subscription' | 'invoicing'
    const from     = c.req.query('from');
    const to       = c.req.query('to');

    let query = db
      .from('payment_receipts')
      .select('*, tenant:tenants(id, name)')
      .order('payment_date', { ascending: false });

    if (tenantId) query = query.eq('tenant_id', tenantId);
    if (type)     query = query.eq('type', type);
    if (from)     query = query.gte('payment_date', from);
    if (to)       query = query.lte('payment_date', to);

    const { data, error } = await query;
    if (error) throw new Error(error.message);
    return ok(c, data ?? []);
  } catch (err: any) {
    return fail(c, err.message, 500);
  }
});

// POST /payment-receipts — registrar un comprobante
admin.post('/payment-receipts', async (c) => {
  try {
    const userId = c.get('userId');
    const body = await c.req.json() as {
      tenant_id: string;
      type: 'subscription' | 'invoicing';
      amount: number;
      payment_date?: string;
      period_start?: string | null;
      period_end?: string | null;
      payment_method?: string | null;
      reference?: string | null;
      notes?: string | null;
      file_url?: string | null;
      /** false = la suscripción YA se renovó aparte; este pago no le suma otro período. */
      extend_subscription?: boolean;
    };

    if (!body.tenant_id) return fail(c, 'tenant_id requerido', 422);
    if (body.type !== 'subscription' && body.type !== 'invoicing') {
      return fail(c, "type debe ser 'subscription' o 'invoicing'", 422);
    }
    if (!body.amount || Number(body.amount) <= 0) {
      return fail(c, 'amount debe ser mayor a 0', 422);
    }

    const paymentDate = body.payment_date ?? new Date().toISOString().slice(0, 10);

    const { data, error } = await db
      .from('payment_receipts')
      .insert({
        tenant_id: body.tenant_id,
        type: body.type,
        amount: body.amount,
        payment_date: paymentDate,
        period_start: body.period_start ?? null,
        period_end: body.period_end ?? null,
        payment_method: body.payment_method ?? null,
        reference: body.reference ?? null,
        notes: body.notes ?? null,
        file_url: body.file_url ?? null,
        created_by: userId ?? null,
      })
      .select('*, tenant:tenants(id, name)')
      .single();

    if (error) throw new Error(error.message);

    // ── Extender la suscripción cuando el comprobante es de tipo "subscription"
    // Esto hace que el "Próximo cobro" del panel admin avance automáticamente
    // tras registrar el pago, en vez de quedar congelado en la fecha vencida.
    // (Los comprobantes "invoicing" — facturación electrónica — no afectan
    // la fecha de cobro mensual del SaaS.)
    let nextBilling: string | null = null;
    if (body.type === 'subscription') {
      try {
        // 1) Suscripción más reciente del tenant
        const { data: sub } = await db
          .from('subscriptions')
          .select('id, plan_id, ends_at, status')
          .eq('tenant_id', body.tenant_id)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (sub) {
          // 2) Ciclo del plan
          let cycleDays = 30;
          let vitalicio = false;
          if (sub.plan_id) {
            const { data: plan } = await db
              .from('subscription_plans')
              .select('billing_cycle')
              .eq('id', sub.plan_id)
              .maybeSingle();
            const cycle = (plan?.billing_cycle ?? 'monthly').toLowerCase();
            cycleDays = cycle === 'yearly' ? 365 : 30;
            vitalicio = esVitalicio(cycle);
          }

          /**
           * «Renovar» ya puso la fecha elegida y DESPUÉS registra el pago. Si acá
           * se volvía a sumar un ciclo, renovar un mes con el pago marcado
           * regalaba otro. El pago suelto (tab Comprobantes) sí extiende.
           */
          const yaRenovada = body.extend_subscription === false;

          // 3) Base de cálculo: si la suscripción ya estaba vencida (o sin
          //    ends_at), sumar desde la fecha del pago. Si seguía vigente,
          //    sumar desde ends_at para no perder días pagados.
          const now = Date.now();
          const currentEnds = sub.ends_at ? new Date(sub.ends_at).getTime() : null;
          const paymentMs   = new Date(paymentDate + 'T12:00:00').getTime();
          const baseMs = (currentEnds && currentEnds > now) ? currentEnds : paymentMs;
          // Un plan vitalicio no vence: el pago no le pone fecha.
          const newEndsAt = yaRenovada ? (sub.ends_at ?? null)
            : vitalicio ? null : new Date(baseMs + cycleDays * 86400000).toISOString();
          nextBilling = newEndsAt;

          await db.from('subscriptions')
            .update({
              ends_at: newEndsAt,
              status: 'active',
              updated_at: new Date().toISOString(),
            })
            .eq('id', sub.id);

          // 4) Si el tenant estaba suspendido por morosidad, reactivarlo.
          await db.from('tenants')
            .update({ status: 'active', updated_at: new Date().toISOString() })
            .eq('id', body.tenant_id)
            .in('status', ['suspended', 'inactive']);
        }
      } catch (extendErr: any) {
        // No tiramos el endpoint — el comprobante se registró bien. Solo
        // logueamos para que el admin sepa que debe renovar manualmente.
        console.warn('No se pudo extender la suscripción:', extendErr?.message);
      }
    }

    // Enviar comprobante de pago por correo al dueño (fire-and-forget).
    (async () => {
      try {
        const { email, businessName } = await ownerAndBusiness(body.tenant_id);
        if (!email) return;
        const html = paymentReceiptEmailHtml({
          businessName,
          type: body.type,
          amount: Number(body.amount ?? 0),
          paymentDate,
          periodStart: body.period_start ?? null,
          periodEnd: body.period_end ?? null,
          paymentMethod: body.payment_method ?? null,
          reference: body.reference ?? null,
          nextBilling,
          notes: body.notes ?? null,
        });
        await sendEmail({ to: email, subject: `Comprobante de pago · ${businessName}`, html });
      } catch (e: any) { console.warn('[payment-receipt email] no se pudo enviar:', e?.message); }
    })();

    return ok(c, data, 201);
  } catch (err: any) {
    return fail(c, err.message, 500);
  }
});

// POST /send-custom-invoice — factura/cobro personalizado (primer cobro) por correo,
// con las líneas que defina el admin + lo que incluye el plan del negocio.
admin.post('/send-custom-invoice', async (c) => {
  try {
    const body = await c.req.json() as {
      tenant_id: string;
      items: Array<{ description: string; amount: number }>;
      due_date?: string | null;
      notes?: string | null;
      payment_info?: string | null;
      include_plan_features?: boolean;
    };
    if (!body.tenant_id) return fail(c, 'tenant_id requerido', 422);
    const items = (body.items ?? []).filter(it => it.description?.trim() && Number(it.amount) > 0)
      .map(it => ({ description: it.description.trim(), amount: Number(it.amount) }));
    if (items.length === 0) return fail(c, 'Agregá al menos una línea con monto', 422);
    const total = items.reduce((s, it) => s + it.amount, 0);

    const { email, businessName } = await ownerAndBusiness(body.tenant_id);
    if (!email) return fail(c, 'El negocio no tiene correo de dueño', 422);

    // Nombre del dueño + plan + features.
    let ownerName: string | null = null;
    let planName: string | null = null;
    let planFeatures: string[] = [];
    try {
      const { data: t } = await db.from('tenants').select('owner_id').eq('id', body.tenant_id).maybeSingle();
      if ((t as any)?.owner_id) {
        const { data: u } = await db.from('users').select('full_name').eq('id', (t as any).owner_id).maybeSingle();
        ownerName = (u as any)?.full_name ?? null;
      }
    } catch { /* ignore */ }
    if (body.include_plan_features !== false) {
      try {
        const { data: sub } = await db.from('subscriptions')
          .select('plan_id').eq('tenant_id', body.tenant_id).order('created_at', { ascending: false }).limit(1).maybeSingle();
        if ((sub as any)?.plan_id) {
          const { data: plan } = await db.from('subscription_plans')
            .select('name, features').eq('id', (sub as any).plan_id).maybeSingle();
          planName = (plan as any)?.name ?? null;
          planFeatures = planFeatureLabels((plan as any)?.features);
        }
      } catch { /* ignore */ }
    }

    const html = customInvoiceEmailHtml({
      businessName, ownerName, planName, items, total,
      dueDate: body.due_date ?? null, notes: body.notes ?? null,
      planFeatures, paymentInfo: body.payment_info ?? null,
    });
    await sendEmail({ to: email, subject: `Cobro · ${businessName}`, html });
    return ok(c, { sent: true, to: email, total });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// DELETE /payment-receipts/:id
admin.delete('/payment-receipts/:id', async (c) => {
  try {
    const { id } = c.req.param();
    const { error } = await db.from('payment_receipts').delete().eq('id', id);
    if (error) throw new Error(error.message);
    return ok(c, { deleted: true });
  } catch (err: any) {
    return fail(c, err.message, 500);
  }
});

// ── FE / Kiosk config por tenant ────────────────────────────────────────────
// El admin gestiona settings de sucursales que pueden NO ser su propio
// tenant. Usa service-role (db) y no filtra por tenant del JWT.

// ── Configuración GLOBAL de FE (cédula del proveedor de sistemas) ────────────
admin.get('/global-fe', async (c) => {
  try {
    const { data } = await db.from('app_config').select('value').eq('key', 'fe').maybeSingle();
    return ok(c, (data as any)?.value ?? {});
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.put('/global-fe', async (c) => {
  try {
    const body = await c.req.json();
    const value = { proveedor_sistemas: String(body?.proveedor_sistemas ?? '').replace(/\D/g, '') };
    await db.from('app_config').upsert(
      { key: 'fe', value, updated_at: new Date().toISOString() },
      { onConflict: 'key' });
    return ok(c, value);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── Planes de Facturación Electrónica (tabla fe_plans) ───────────────────────
/**
 * Cómo funciona la cuota del plan. 'bolsa' es lo de siempre —N comprobantes
 * hasta agotarse—; 'mes' se reinicia cada mes y 'unico' vence a los
 * `vigencia_meses` meses. Ver migración 128 y `computeFeQuota`.
 */
const PERIODOS_FE = ['bolsa', 'mes', 'unico'] as const;
const periodoFe = (v: any): 'bolsa' | 'mes' | 'unico' =>
  (PERIODOS_FE as readonly string[]).includes(String(v)) ? v : 'bolsa';

const feOut = (r: any) => ({
  id: r.id, name: r.name, description: r.description ?? '',
  price: Number(r.price ?? 0),
  docsPerMonth: r.docs_per_month == null ? null : Number(r.docs_per_month),
  extraDocPrice: Number(r.extra_doc_price ?? 0),
  periodo: periodoFe(r.periodo),
  vigenciaMeses: r.vigencia_meses == null ? null : Number(r.vigencia_meses),
  features: Array.isArray(r.features) ? r.features : [],
  is_active: r.is_active !== false,
});
const feIn = (p: any) => {
  const periodo = periodoFe(p.periodo);
  return {
    id: p.id, name: p.name ?? '', description: p.description ?? '',
    price: Number(p.price ?? 0),
    docs_per_month: p.docsPerMonth == null || p.docsPerMonth === '' ? null : Number(p.docsPerMonth),
    extra_doc_price: Number(p.extraDocPrice ?? 0),
    periodo,
    // La vigencia solo significa algo en 'unico': en los otros queda nula para
    // que no aparezca un vencimiento donde no hay ninguno.
    vigencia_meses: periodo === 'unico'
      ? Math.max(1, Number(p.vigenciaMeses ?? 1) || 1) : null,
    features: Array.isArray(p.features) ? p.features : [],
    is_active: p.is_active !== false,
    updated_at: new Date().toISOString(),
  };
};
/** Las columnas de la migración 128, para guardar sin ellas si no se corrió. */
const sinPeriodo = (row: any) => {
  const { periodo, vigencia_meses, ...resto } = row;
  return resto;
};

admin.get('/fe-plans', async (c) => {
  try {
    const { data, error } = await db.from('fe_plan_catalog').select('*').order('price', { ascending: true });
    if (error) throw new Error(error.message);
    return ok(c, (data ?? []).map(feOut));
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.put('/fe-plans', async (c) => {
  try {
    const body = await c.req.json();
    const plans: any[] = Array.isArray(body?.plans) ? body.plans : (Array.isArray(body) ? body : []);
    // Borrar los que ya no están, y upsertar el resto.
    const { data: existing } = await db.from('fe_plan_catalog').select('id');
    const keep = new Set(plans.map(p => p.id));
    for (const row of (existing ?? []) as any[]) {
      if (!keep.has(row.id)) await db.from('fe_plan_catalog').delete().eq('id', row.id);
    }
    let faltanColumnas = false;
    for (const p of plans) {
      const fila = feIn(p);
      let { error } = await db.from('fe_plan_catalog').upsert(fila, { onConflict: 'id' });
      /* Sin la migración 128 se guarda el resto del plan en vez de perder lo que
         el usuario acaba de escribir. Queda como bolsa —el comportamiento de
         siempre— y la respuesta lo dice para poder avisarlo en pantalla. */
      if (error && /periodo|vigencia_meses/.test(error.message ?? '')) {
        faltanColumnas = true;
        ({ error } = await db.from('fe_plan_catalog')
          .upsert(sinPeriodo(fila), { onConflict: 'id' }));
      }
      if (error) throw new Error(error.message);
    }
    return ok(c, { plans, falta_migracion_128: faltanColumnas });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PUT /tenants/:id/fe-plan — asigna (o quita) un plan FE al negocio. Copia la
// cuota del catálogo a la config FE del tenant. fe_plan_id vacío = sin FE.
admin.put('/tenants/:id/fe-plan', async (c) => {
  try {
    const { id } = c.req.param();
    const { fe_plan_id } = await c.req.json().catch(() => ({}));

    const { data: prev } = await db.from('settings').select('config')
      .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: any = { ...((prev?.config as any) ?? {}) };

    if (!fe_plan_id) {
      // Quitar el plan FE (deja la config pero sin plan ni cuota).
      cfg.fe_plan_id = null;
    } else {
      const { data: plan } = await db.from('fe_plan_catalog').select('*').eq('id', fe_plan_id).maybeSingle();
      if (!plan) return fail(c, 'Plan FE no encontrado', 404);
      cfg.fe_plan_id = (plan as any).id;
      cfg.fe_included_docs = (plan as any).docs_per_month == null ? 0 : Number((plan as any).docs_per_month);
      cfg.fe_included_nc = cfg.fe_included_nc ?? 0;
      cfg.fe_extra_fee = Number((plan as any).extra_doc_price ?? 0);
      /* El período viaja con la asignación: `computeFeQuota` lo lee de la config
         del negocio, no del catálogo, para que cambiarle el plan al catálogo no
         le mueva la cuota a quien ya pagó la anterior. */
      cfg.fe_periodo = periodoFe((plan as any).periodo);
      cfg.fe_vigencia_meses = cfg.fe_periodo === 'unico'
        ? Math.max(1, Number((plan as any).vigencia_meses ?? 1) || 1) : null;
      /* Una cuota que vence o se reinicia arranca HOY: sin esto heredaría el
         `fe_quota_start` de la bolsa anterior y el mes que se acaba de pagar
         podría aparecer vencido el mismo día. */
      if (cfg.fe_periodo === 'unico') cfg.fe_quota_start = new Date().toISOString();
      cfg.enabled = true;
    }

    await db.from('settings').upsert(
      { tenant_id: id, type: 'electronic-invoice', config: cfg, updated_at: new Date().toISOString() },
      { onConflict: 'tenant_id,type' });
    return ok(c, { ok: true, fe_plan_id: cfg.fe_plan_id ?? null });
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.get('/tenants/:id/fe-config', async (c) => {
  try {
    const { id } = c.req.param();
    const { data: feRow } = await db.from('settings')
      .select('config').eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const { data: kioskRow } = await db.from('settings')
      .select('config').eq('tenant_id', id).eq('type', 'pos-kiosk').maybeSingle();
    return ok(c, {
      fe:    await configEfectiva(id, (feRow?.config as any) ?? {}),
      kiosk: kioskRow?.config ?? {},
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * RÉGIMEN TRIBUTARIO del negocio: tradicional o simplificado.
 *
 * Antes esto no existía como dato: se deducía de tres banderas que significan
 * cosas distintas y que nadie mantenía sincronizadas —`fe.enabled`,
 * `fe.simplificado` y `general.taxEnabled`—. El resultado medido: 10 negocios
 * con el impuesto apagado y NINGUNO marcado como simplificado. Con eso, el día
 * que el sistema calcule un impuesto, lo va a calcular mal.
 *
 * Qué significa cada régimen, y por eso las tres banderas se mueven juntas:
 *
 *   SIMPLIFICADO — no cobra IVA al cliente (impuesto apagado), no emite
 *   factura electrónica (FE apagada) y el tiquete lleva la leyenda del oficio
 *   1197. Declara sobre sus COMPRAS, no sobre sus ventas.
 *
 *   TRADICIONAL — cobra IVA y puede emitir comprobantes electrónicos. La FE no
 *   se enciende acá: eso es una decisión aparte (y se paga aparte), así que
 *   pasar a tradicional solo devuelve el impuesto, no activa la facturación.
 *
 * Va en un endpoint y no en la pantalla a propósito: si el frontend tuviera que
 * acordarse de escribir tres cosas, en la cuarta pantalla que lo use se va a
 * olvidar de una.
 */
admin.put('/tenants/:id/tax-regime', async (c) => {
  try {
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({}));
    const regimen = String(body?.regimen ?? '').trim().toLowerCase();
    if (regimen !== 'simplificado' && regimen !== 'tradicional') {
      return fail(c, "El régimen debe ser 'simplificado' o 'tradicional'", 422);
    }
    const esSimplificado = regimen === 'simplificado';

    // ── Facturación electrónica + leyenda del tiquete ──
    const { data: feRow } = await db.from('settings').select('config')
      .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const fe: Record<string, any> = { ...(((feRow as any)?.config) ?? {}) };
    fe.simplificado = esSimplificado;
    // Un simplificado no emite comprobantes electrónicos. Al volver a
    // tradicional NO se enciende sola: encenderla es otra decisión.
    if (esSimplificado) fe.enabled = false;
    await db.from('settings').upsert({
      tenant_id: id, type: 'electronic-invoice', config: fe, updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,type' });

    // ── Impuesto en las ventas ──
    const { data: genRow } = await db.from('settings').select('config')
      .eq('tenant_id', id).eq('type', 'general').maybeSingle();
    const gen: Record<string, any> = { ...(((genRow as any)?.config) ?? {}) };
    gen.taxEnabled = !esSimplificado;
    // Al volver a tradicional, si nunca tuvo porcentaje, queda el 13% de ley.
    if (!esSimplificado && !(Number(gen.taxPercentage) > 0)) gen.taxPercentage = 13;
    await db.from('settings').upsert({
      tenant_id: id, type: 'general', config: gen, updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,type' });

    return ok(c, {
      ok: true, regimen,
      fe_enabled: fe.enabled === true,
      tax_enabled: gen.taxEnabled === true,
      tax_percentage: gen.taxPercentage ?? null,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * Régimen de TODOS los negocios, para pintarlo en la lista sin una consulta
 * por fila. Mismo patrón que `/admin/fe-quotas`.
 *
 * Un negocio sin la bandera puesta se informa como `tradicional`, que es lo que
 * es mientras nadie diga lo contrario; `impuesto_apagado` viaja aparte para
 * poder ver los casos que no concuerdan —impuesto apagado sin ser
 * simplificado— sin tener que adivinar cuál de los dos manda.
 */
admin.get('/tax-regimes', async (c) => {
  try {
    const salida: Record<string, { regimen: 'simplificado' | 'tradicional'; impuesto_apagado: boolean; fe_enabled: boolean }> = {};
    const { data: fes } = await db.from('settings').select('tenant_id, config').eq('type', 'electronic-invoice');
    const { data: gens } = await db.from('settings').select('tenant_id, config').eq('type', 'general');
    const genDe = new Map<string, any>();
    for (const g of (gens ?? []) as any[]) genDe.set(String(g.tenant_id), g.config ?? {});
    const ids = new Set<string>([
      ...((fes ?? []) as any[]).map(f => String(f.tenant_id)),
      ...genDe.keys(),
    ]);
    const feDe = new Map<string, any>();
    for (const f of (fes ?? []) as any[]) feDe.set(String(f.tenant_id), f.config ?? {});
    for (const id of ids) {
      const fe = feDe.get(id) ?? {};
      const gen = genDe.get(id) ?? {};
      salida[id] = {
        regimen: fe.simplificado === true ? 'simplificado' : 'tradicional',
        impuesto_apagado: gen.taxEnabled === false,
        fe_enabled: fe.enabled === true,
      };
    }
    return ok(c, salida);
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.put('/tenants/:id/fe-config', async (c) => {
  try {
    const { id } = c.req.param();
    const body = await c.req.json();
    const { fe, kiosk } = body ?? {};
    let actividades: { creadas: any[]; avisos: string[] } = { creadas: [], avisos: [] };

    if (fe) {
      // MERGE con la config existente para no pisar campos administrados por
      // otros endpoints (certificado .p12, secretos, cuota FE, id de Alanube).
      // Solo las claves presentes en `fe` sobreescriben; el resto se conserva.
      const { data: prev } = await db.from('settings').select('config')
        .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
      const antes = await configEfectiva(id, (prev?.config as any) ?? {});
      const merged = { ...antes, ...fe };
      // En una sucursal de actividad, los datos de la sociedad van al principal.
      await guardarRepartido(id, merged);
      // Cada actividad nueva de la lista pasa a ser su negocio, ligado a este.
      try { actividades = await crearActividadesNuevas(id, antes, merged, c.get('userId')); }
      catch (e: any) { actividades = { creadas: [], avisos: [e?.message ?? 'No se pudieron crear las actividades.'] }; }
    }
    if (kiosk) {
      await db.from('settings').upsert({
        tenant_id: id, type: 'pos-kiosk', config: kiosk,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'tenant_id,type' });
    }

    // Al guardar los datos de Hacienda del negocio, refrescar su ficha de CLIENTE en
    // el POS del admin (cédula, nombre, correo, teléfono, ubicación, actividad) para
    // poder facturarle la suscripción con los datos correctos. No bloquea el guardado.
    let customer_synced = false;
    if (fe) {
      try { await syncTenantsToCustomers(c.get('tenantId'), id); customer_synced = true; }
      catch (e: any) { console.warn('[fe-config] sync customer:', e?.message); }
    }
    /**
     * Los datos también viajan a Alanube.
     *
     * Es Alanube quien arma el comprobante: cambiar la dirección o el teléfono
     * solo en la base dejaba la factura saliendo con los datos viejos, y el
     * cambio parecía aplicado. Solo se intenta si la empresa ya está creada.
     */
    let alanube_synced: boolean | null = null;
    let alanube_motivo: string | undefined;
    if (fe) {
      const r = await sincronizarEmpresaEnAlanube(id);
      alanube_synced = r.ok;
      if (!r.ok) alanube_motivo = r.motivo;
    }
    return ok(c, {
      ok: true, customer_synced, alanube_synced, alanube_motivo,
      actividades_creadas: actividades.creadas, actividades_avisos: actividades.avisos,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── Certificado criptográfico (.p12) por empresa — Supabase Storage PRIVADO ─────
export const FE_CERT_BUCKET = 'fe-certificates';

// Certificado .p12 del ambiente activo del tenant (con fallback al legacy).
export function resolveCert(cfg: Record<string, any>): { path: string; filename?: string } | null {
  const isSandbox = String(cfg.environment ?? 'production') === 'sandbox';
  const cert = (isSandbox ? cfg.certificate_sandbox : cfg.certificate_production) ?? cfg.certificate;
  return cert?.path ? cert : null;
}

// POST /tenants/:id/fe-certificate — sube el .p12 (base64) a Storage y guarda
// metadata + PIN/clave en la config FE. body: { file_base64, filename, p12_password, hacienda_pin }.
admin.post('/tenants/:id/fe-certificate', async (c) => {
  try {
    const { id } = c.req.param();
    const body = await c.req.json();
    const { file_base64, filename, p12_password, hacienda_pin, environment } = body ?? {};
    if (!file_base64) return fail(c, 'Falta el archivo del certificado (.p12)', 422);
    const buf = Buffer.from(String(file_base64).replace(/^data:[^;]*;base64,/, ''), 'base64');
    if (buf.length === 0) return fail(c, 'El archivo del certificado está vacío', 422);

    // Ambiente del .p12: producción o QA/sandbox (cada uno su archivo).
    const env: 'production' | 'sandbox' = environment === 'sandbox' ? 'sandbox' : 'production';

    // Bucket privado (idempotente).
    await db.storage.createBucket(FE_CERT_BUCKET, { public: false }).catch(() => {});
    const path = `${id}/certificado-${env}.p12`;
    const { error: upErr } = await db.storage.from(FE_CERT_BUCKET)
      .upload(path, buf, { contentType: 'application/x-pkcs12', upsert: true });
    if (upErr) throw new Error(upErr.message);

    // Metadata + secretos en la config FE (electronic-invoice), por ambiente.
    const { data: row } = await db.from('settings').select('config')
      .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: Record<string, any> = { ...((row as any)?.config ?? {}) };
    const certMeta = { path, filename: filename || `certificado-${env}.p12`, uploaded_at: new Date().toISOString() };
    if (env === 'sandbox') {
      cfg.certificate_sandbox = certMeta;
      if (p12_password !== undefined) cfg.p12_password_sandbox = String(p12_password);
      if (hacienda_pin !== undefined) cfg.hacienda_pin_sandbox = String(hacienda_pin);
    } else {
      cfg.certificate_production = certMeta;
      if (p12_password !== undefined) cfg.p12_password_production = String(p12_password);
      if (hacienda_pin !== undefined) cfg.hacienda_pin_production = String(hacienda_pin);
    }
    // Compat: mantené `certificate`/`p12_password` apuntando al de producción.
    if (env === 'production') {
      cfg.certificate = certMeta;
      if (p12_password !== undefined) cfg.p12_password = String(p12_password);
      if (hacienda_pin !== undefined) cfg.hacienda_pin = String(hacienda_pin);
    }
    await db.from('settings').upsert({
      tenant_id: id, type: 'electronic-invoice', config: cfg, updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,type' });

    return ok(c, { ok: true, certificate: certMeta });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// DELETE /tenants/:id/fe-certificate?environment=production|sandbox — borra el
// .p12 de ese ambiente. Sin `environment` borra todo (compat).
admin.delete('/tenants/:id/fe-certificate', async (c) => {
  try {
    const { id } = c.req.param();
    const environment = c.req.query('environment');
    const { data: row } = await db.from('settings').select('config')
      .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: Record<string, any> = { ...((row as any)?.config ?? {}) };

    if (environment === 'sandbox') {
      await db.storage.from(FE_CERT_BUCKET).remove([`${id}/certificado-sandbox.p12`]).catch(() => {});
      delete cfg.certificate_sandbox; delete cfg.p12_password_sandbox;
    } else if (environment === 'production') {
      await db.storage.from(FE_CERT_BUCKET).remove([`${id}/certificado-production.p12`, `${id}/certificado.p12`]).catch(() => {});
      delete cfg.certificate_production; delete cfg.p12_password_production;
      delete cfg.certificate; delete cfg.p12_password;
    } else {
      // Sin ambiente: limpia todo (compat con el flujo viejo).
      await db.storage.from(FE_CERT_BUCKET).remove([
        `${id}/certificado.p12`, `${id}/certificado-production.p12`, `${id}/certificado-sandbox.p12`,
      ]).catch(() => {});
      delete cfg.certificate; delete cfg.p12_password; delete cfg.hacienda_pin;
      delete cfg.certificate_production; delete cfg.p12_password_production;
      delete cfg.certificate_sandbox; delete cfg.p12_password_sandbox;
    }
    await db.from('settings').upsert({
      tenant_id: id, type: 'electronic-invoice', config: cfg, updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,type' });
    return ok(c, { ok: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /tenants/:id/fe-certificate-url — URL firmada temporal para descargar el
// .p12 (ej. para subirlo a Alanube en el Paso 2). Solo super-admin.
admin.get('/tenants/:id/fe-certificate-url', async (c) => {
  try {
    const { id } = c.req.param();
    const { data, error } = await db.storage.from(FE_CERT_BUCKET)
      .createSignedUrl(`${id}/certificado.p12`, 300); // 5 min
    if (error) throw new Error(error.message);
    return ok(c, { url: data?.signedUrl ?? null });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /alanube/ping — verifica el token/ambiente de Alanube del servidor.
// No hay GET de listado en CRI, así que probamos POST /companies con body vacío:
//   401/403 → token inválido · 400/422 → token OK (llegó a la validación) · 2xx → OK.
admin.get('/alanube/ping', async (c) => {
  // ?env=production|sandbox para probar cualquiera de los dos ambientes.
  const client = alanube.forEnv(c.req.query('env') ?? alanube.defaultEnv());
  const env = client.env; const url = client.baseUrl();
  try {
    await client.createCompany({});
    return ok(c, { ok: true, authenticated: true, env, base_url: url, note: 'Conexión y token OK' });
  } catch (err: any) {
    const status = err instanceof AlanubeError ? err.status : 500;
    if (status === 401 || status === 403) {
      return fail(c, `Token de Alanube inválido o sin permisos (401). ambiente=${env}`, 401);
    }
    if (status === 400 || status === 422) {
      return ok(c, { ok: true, authenticated: true, env, base_url: url, note: 'Token OK (Alanube respondió validación del payload de prueba)' });
    }
    return fail(c, `${err.message} · ambiente=${env} · url=${url}`, status);
  }
});

// GET /tenants/:id/alanube/verify — DIAGNÓSTICO: ¿la empresa que usa la emisión
// existe en la cuenta/ambiente que apunta el token? Consulta GET /companies/{id}
// con el MISMO ambiente + company_id que usaría la emisión.
admin.get('/tenants/:id/alanube/verify', async (c) => {
  try {
    const { id } = c.req.param();
    const { data: row } = await db.from('settings').select('config')
      .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: Record<string, any> = { ...((row as any)?.config ?? {}) };
    const isSandbox = String(cfg.environment ?? 'production') === 'sandbox';
    const companyId = (isSandbox ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id;
    const client = alanube.forTenant(cfg);
    let effectiveId = companyId;
    const out: any = { environment: client.env, base_url: client.baseUrl(), company_id: companyId ?? null };

    // Sin id guardado: intentamos recuperar la empresa 'main' del token (GET /company).
    // Si aparece, la GUARDAMOS para futuras emisiones/actualizaciones.
    if (!effectiveId) {
      try {
        const main: any = await client.getMainCompany();
        const mainId = findCompanyId(main?.company ?? main?.data ?? main);
        const apiStatus = main?.company?.apiStatus ?? main?.apiStatus ?? null;
        const cedula = main?.company?.identificationNumber ?? main?.identificationNumber
          ?? main?.company?.identification?.identificationNumber ?? null;
        /**
         * La empresa principal de la cuenta es de OTRA cédula.
         *
         * Guardarla acá dejaría a este negocio apuntando a la empresa de otro
         * emisor, y terminaría facturando con la cédula ajena. Se informa el
         * conflicto en vez de adoptarla: es el dato que explica por qué «Crear
         * empresa» falla, porque en CRI cada cuenta admite UNA sola principal.
         */
        const miCedula = String(cfg.emisor_identification ?? '').replace(/\D/g, '');
        const suCedula = String(cedula ?? '').replace(/\D/g, '');
        if (mainId && miCedula && suCedula && miCedula !== suCedula) {
          return ok(c, { ...out, company_id: null, exists: false, api_status: apiStatus,
            identification: cedula,
            note: `⚠️ Esta cuenta de Alanube (${client.env}) YA tiene su empresa principal, `
              + `pero es de la cédula ${cedula} — NO la de este negocio (${miCedula}).\n\n`
              + `Por eso «Crear empresa» falla: cada cuenta/token de Alanube admite UNA sola `
              + `empresa emisora. No se guardó nada, para no dejar este negocio facturando con `
              + `la cédula ajena.\n\n`
              + `SOLUCIÓN: creá una cuenta nueva en Alanube para ${miCedula}, copiá su token de `
              + `${client.env === 'sandbox' ? 'QA/Sandbox' : 'producción'} y pegalo en «Datos de FE» `
              + `→ «Token de la cuenta de Alanube». Después volvé a «Crear empresa».` });
        }
        if (mainId) {
          cfg.alanube_env = client.env;
          if (client.env === 'sandbox') cfg.alanube_company_id_sandbox = mainId;
          else cfg.alanube_company_id_production = mainId;
          cfg.alanube_company_id = mainId;
          await db.from('settings').upsert({
            tenant_id: id, type: 'electronic-invoice', config: cfg, updated_at: new Date().toISOString(),
          }, { onConflict: 'tenant_id,type' });
          return ok(c, { ...out, company_id: mainId, exists: true, api_status: apiStatus,
            identification: cedula,
            note: `Empresa principal recuperada del token y guardada (id ${mainId}${cedula ? `, cédula ${cedula}` : ''}). Ya podés «Actualizar empresa».` });
        }
      } catch { /* la cuenta no expone /company → mensaje normal */ }
      return ok(c, { ...out, exists: false, note: 'No hay company_id guardado y el token no devolvió una empresa principal.' });
    }
    try {
      const company = await client.getCompany(String(effectiveId));
      return ok(c, { ...out, exists: true, api_status: company?.company?.apiStatus ?? company?.apiStatus ?? null });
    } catch (e: any) {
      const status = e instanceof AlanubeError ? e.status : 500;
      return ok(c, { ...out, exists: false, error: e?.message, status,
        note: status === 404 ? 'La empresa NO existe en este ambiente/cuenta. El token de emisión apunta a otra cuenta o la empresa se creó en otro ambiente.' : undefined });
    }
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /tenants/:id/fe-test — PROBAR CONEXIÓN: diagnóstico completo de FE para un
// tenant. Revisa token, empresa dada de alta y si está LISTA para emitir (apiStatus).
// Explica por qué los comprobantes se quedan en "sent" (empresa no activa / cuenta
// distinta / credenciales ATV).
admin.get('/tenants/:id/fe-test', async (c) => {
  try {
    const { id } = c.req.param();
    const { data: row } = await db.from('settings').select('config')
      .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: Record<string, any> = { ...((row as any)?.config ?? {}) };
    const enabled = !!cfg.enabled;
    const provider = 'alanube';
    const checks: Array<{ label: string; ok: boolean; detail?: string }> = [];
    const add = (label: string, okv: boolean, detail?: string) => checks.push({ label, ok: okv, detail });

    add('Facturación electrónica activada', enabled, enabled ? undefined : 'Actívala en Datos de FE');

    if (provider === 'alanube') {
      const isSandbox = String(cfg.environment ?? 'production') === 'sandbox';
      const companyId = (isSandbox ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id;
      const client = alanube.forTenant(cfg);

      // 1) Token del ambiente válido.
      let tokenOk = false;
      try { await client.createCompany({}); tokenOk = true; }
      catch (e: any) { const st = e instanceof AlanubeError ? e.status : 0; tokenOk = (st === 400 || st === 422); }
      add(`Token de Alanube (${client.env})`, tokenOk, tokenOk ? 'Conexión OK' : 'Token inválido o sin permisos (401/403)');

      // 2) Empresa dada de alta.
      add('Empresa dada de alta (company_id)', !!companyId, companyId ? String(companyId) : 'Usá «Crear empresa en Alanube»');

      // 3) La empresa existe en ESA cuenta/ambiente + está lista para emitir.
      if (companyId) {
        try {
          const company: any = await client.getCompany(String(companyId));
          const apiStatus = company?.company?.apiStatus ?? company?.apiStatus ?? null;
          const st = String(apiStatus ?? '').toUpperCase();
          const ready = st.includes('ACTIVE') || st.includes('PRODUCTION') || st.includes('READY') || st === 'ON';
          add('Empresa existe en Alanube', true, `apiStatus: ${apiStatus ?? '—'}`);
          add('Empresa lista para emitir a Hacienda', ready,
            ready ? undefined : `apiStatus=${apiStatus ?? '—'}. Revisá el certificado .p12 y las credenciales ATV de la empresa en Alanube — mientras no esté activa, los comprobantes quedan en «sent».`);
        } catch (e: any) {
          const st = e instanceof AlanubeError ? e.status : 500;
          add('Empresa existe en Alanube', false,
            st === 404 ? 'La empresa NO existe en este ambiente/cuenta. El token apunta a otra cuenta o la empresa se creó en otro ambiente.' : (e?.message ?? 'error'));
        }
      }
      const allOk = checks.every(x => x.ok);
      return ok(c, { provider, environment: client.env, company_id: companyId ?? null, ok: allOk, checks });
    }

    // Sin empresa en Alanube no hay nada más que revisar.
    add('Empresa en Alanube', false, 'Creá la empresa desde «Crear empresa en Alanube»');
    return ok(c, { provider, ok: false, checks });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── Alanube: dar de alta la empresa (emisor) — Paso 3 ─────────────────────────
// Construye el payload de POST /cri/v1/companies desde la config FE del tenant:
//  · datos del emisor (nombre, identificación, dirección, actividad, email)
//  · certificate: el .p12 (bajado de Storage → base64) + su contraseña
//  · token: credenciales API generadas en ATV (usuario/contraseña)
// Guarda el id de la empresa que devuelve Alanube en cfg.alanube_company_id.
//
// NOTA: los nombres de los sub-objetos `certificate` y `token` siguen las
// convenciones CRI de Alanube; si el sandbox reporta un campo distinto, se
// ajusta SOLO en `buildAlanubeCompanyPayload`.
// Normalización de códigos de ubicación Hacienda (deben coincidir con Tributación
// o se rechaza con -37): provincia = 1 dígito (1-7), cantón/distrito = 2 dígitos.
const provDigit = (s: any) => (String(s ?? '').replace(/\D/g, '').replace(/^0+/, '') || '').slice(0, 1);
const pad2Code = (s: any) => { const d = String(s ?? '').replace(/\D/g, ''); return d ? d.padStart(2, '0').slice(-2) : ''; };

export { normalizarActividad } from '../services/feCompartida.js';

export function buildAlanubeCompanyPayload(cfg: Record<string, any>, p12Base64: string, env: 'sandbox' | 'production' = 'production') {
  const others = String(cfg.emisor_address ?? '').trim();
  const activity = String(cfg.economic_activity_code ?? '').trim();
  const email = String(cfg.emisor_email ?? '').trim();
  const phone = String(cfg.emisor_phone ?? '').replace(/\D/g, '');

  // Credenciales POR AMBIENTE (con fallback a las genéricas). Las de producción y
  // pruebas de Hacienda son distintas.
  const prod = env === 'production';
  const atvUser = String((prod ? cfg.atv_username_production : cfg.atv_username_sandbox) || cfg.atv_username || '').trim();
  /*
   * La contraseña ATV es su PROPIO valor (NO el PIN del certificado — eran cosas
   * distintas y el fallback anterior causaba "Invalid credentials").
   *
   * Y va RECORTADA. El usuario sí se recortaba y la contraseña no: estas
   * credenciales se copian y pegan del portal de ATV, y un espacio o un salto
   * de línea invisible al final viajaba dentro de la contraseña. Hacienda
   * responde exactamente lo mismo que con una contraseña equivocada —«Invalid
   * credentials»— así que el dueño revisa el dato, lo ve bien, y no hay forma
   * de darse cuenta. Las contraseñas que genera ATV no llevan espacios.
   */
  const atvPass = String((prod ? cfg.atv_password_production : cfg.atv_password_sandbox) || cfg.atv_password || '').trim();
  const p12Pass = String(
    (prod ? cfg.p12_password_production : cfg.p12_password_sandbox)
    || (prod ? cfg.hacienda_pin_production : cfg.hacienda_pin_sandbox)
    || cfg.p12_password || cfg.hacienda_pin || '');

  const payload: Record<string, any> = {
    name: String(cfg.emisor_name ?? '').trim(),
    // Mismo criterio que la validación: si no se guardó, se deduce de la cédula.
    identificationType: String(cfg.emisor_identification_type ?? '').trim()
      || inferIdType(cfg.emisor_identification) || '02',
    identificationNumber: String(cfg.emisor_identification ?? '').replace(/\D/g, ''),
    // CRI EMITE SIEMPRE con la empresa 'main' (no hay parámetro idCompany en la
    // emisión), así que la empresa emisora del tenant DEBE crearse como 'main'.
    // (En CRI cada emisor necesita su propia cuenta/token de Alanube.)
    // Se puede forzar 'associated' con cfg.alanube_company_type === 'associated'.
    type: (cfg.alanube_company_type === 'associated' ? 'associated' : 'main'),
    address: {
      province: provDigit(cfg.emisor_province_code),
      canton: pad2Code(cfg.emisor_canton_code),
      district: pad2Code(cfg.emisor_district_code),
      otrasSenas: others,
    },
    // Certificado de firma (.p12) — clave criptográfica + su PIN/contraseña.
    certificate: {
      extension: 'p12',
      content: p12Base64,
      password: p12Pass,
    },
    // Credenciales del token de Hacienda generadas en ATV (por ambiente).
    token: {
      username: atvUser,
      password: atvPass,
    },
  };
  if (cfg.emisor_commercial_name) payload.tradeName = String(cfg.emisor_commercial_name).trim();

  /**
   * VARIAS actividades económicas y VARIOS correos.
   *
   * Un contribuyente puede tener más de una actividad inscrita ante Hacienda —una
   * soda que además alquila salón, una ferretería que también da servicio— y el
   * comprobante se rechaza si declara una que no le corresponde. Alanube ya
   * recibe listas; acá se mandaba una sola porque el sistema solo guardaba una.
   *
   * `economic_activity_code` sigue siendo la PRINCIPAL, la que va por defecto en
   * cada factura. Las demás quedan disponibles para elegir.
   */
  const actividades = [
    activity,
    ...(Array.isArray(cfg.economic_activities) ? cfg.economic_activities : []),
  ].map((x: any) => normalizarActividad(x))
    .filter(Boolean)
    .filter((v, i, a) => a.indexOf(v) === i);
  if (actividades.length) payload.economicActivities = actividades;

  const correos = [
    email,
    ...(Array.isArray(cfg.emisor_emails) ? cfg.emisor_emails : []),
  ].map((x: any) => String(x ?? '').trim())
    .filter(Boolean)
    .filter((v, i, a) => a.indexOf(v) === i);
  if (correos.length) payload.emails = correos;

  /**
   * El teléfono de Hacienda es UNO SOLO.
   *
   * El formato del comprobante electrónico admite un único número, así que acá
   * va el principal. Los demás se guardan igual y salen en el tiquete y en la
   * factura en PDF, que es donde al cliente le sirven para llamar.
   */
  if (phone) payload.phone = { countryCode: '506', phoneNumber: phone };

  // Webhook de RECEPCIÓN: Alanube nos avisa cuando un proveedor emite un
  // comprobante hacia esta cédula, y lo guardamos en la bandeja.
  const apiBase = String(process.env.PUBLIC_API_URL ?? process.env.BACKEND_URL ?? '').replace(/\/+$/, '');
  const whSecret = String(process.env.ALANUBE_WEBHOOK_SECRET ?? '').trim();
  if (apiBase && whSecret) {
    payload.webhooks = {
      documents: {
        reception: {
          status: 'active',
          url: `${apiBase}/webhooks/alanube`,
          headers: { 'x-api-key': whSecret },
        },
      },
    };
  }
  return payload;
}

// Busca el id de la empresa en la respuesta de Alanube (rutas comunes + escaneo).
function findCompanyId(result: any): string | null {
  if (!result || typeof result !== 'object') return null;
  const direct = result.id ?? result.companyId ?? result.company?.id
    ?? result.data?.id ?? result.data?.companyId ?? result.data?.company?.id ?? result._id;
  if (direct) return String(direct);
  // Escaneo en profundidad: primera clave id/_id/*Id con valor string/number.
  const seen = new Set<any>();
  const walk = (o: any): string | null => {
    if (!o || typeof o !== 'object' || seen.has(o)) return null;
    seen.add(o);
    for (const [k, v] of Object.entries(o)) {
      if (/(^id$|_id$|Id$)/.test(k) && (typeof v === 'string' || typeof v === 'number') && String(v).length >= 6) {
        return String(v);
      }
    }
    for (const v of Object.values(o)) { const r = walk(v); if (r) return r; }
    return null;
  };
  return walk(result);
}

// Recupera el id de la empresa del tenant en Alanube cuando no quedó guardado en
// la config. CRI NO tiene un endpoint para listar la empresa 'main', así que:
//   1) verificamos los ids que YA tengamos guardados (sandbox/producción/legacy/
//      respuesta cruda) contra GET /companies/{id} en el ambiente actual, y
//   2) como respaldo, buscamos por cédula en GET /companies/associated.
/** Cédula (solo dígitos) de una empresa devuelta por Alanube, mire donde mire. */
export function companyCedula(co: any): string {
  if (!co || typeof co !== 'object') return '';
  const direct = co.identificationNumber ?? co.identification?.identificationNumber
    ?? co.company?.identificationNumber ?? co.data?.identificationNumber;
  if (direct) return String(direct).replace(/\D/g, '');
  const seen = new Set<any>();
  const walk = (o: any): string => {
    if (!o || typeof o !== 'object' || seen.has(o)) return '';
    seen.add(o);
    for (const [k, v] of Object.entries(o)) {
      if (/identificationNumber/i.test(k) && (typeof v === 'string' || typeof v === 'number')) {
        return String(v).replace(/\D/g, '');
      }
    }
    for (const v of Object.values(o)) { const r = walk(v); if (r) return r; }
    return '';
  };
  return walk(co);
}

/** Empresa 'main' de la cuenta/token, con su cédula (para saber DE QUIÉN es). */
export async function getMainCompanyInfo(client: any): Promise<{ id: string | null; cedula: string; raw: any }> {
  try {
    const main: any = await client.getMainCompany?.();
    const body = main?.company ?? main?.data ?? main;
    return { id: findCompanyId(body), cedula: companyCedula(body), raw: body };
  } catch { return { id: null, cedula: '', raw: null }; }
}

export async function findExistingCompanyId(client: any, cfg: Record<string, any>): Promise<string | null> {
  const cedula = String(cfg.emisor_identification ?? '').replace(/\D/g, '');

  // 0) Empresa 'main' del token (GET /company, sin id). SOLO se adopta si su cédula
  //    es la MISMA que la de este tenant. En CRI cada cuenta/token tiene una sola
  //    empresa main: si es de OTRO emisor y la adoptáramos, la actualizaríamos con
  //    los datos de este negocio y los dos tenants quedarían apuntando al mismo id
  //    (uno de los dos emitiendo con la cédula del otro).
  try {
    const main = await getMainCompanyInfo(client);
    if (main.id && (!main.cedula || !cedula || main.cedula === cedula)) return main.id;
  } catch { /* la cuenta no expone /company o no hay main → seguir */ }

  // 1) Ids candidatos ya conocidos → verificar que existan en este ambiente.
  const candidates = [
    cfg.alanube_company_id_sandbox, cfg.alanube_company_id_production,
    cfg.alanube_company_id, findCompanyId(cfg.alanube_company_raw),
  ].filter((v, i, a) => v && a.indexOf(v) === i) as string[];
  for (const cid of candidates) {
    try {
      const co: any = await client.getCompany(String(cid));
      const body = co?.company ?? co;
      const found = findCompanyId(body);
      const ced = companyCedula(body);
      // Mismo control que arriba: no adoptar la empresa de otro emisor.
      if (found && (!ced || !cedula || ced === cedula)) return found;
    } catch { /* no existe en este ambiente → seguir */ }
  }

  // 2) Respaldo: buscar por cédula entre las empresas asociadas.
  try {
    const list: any = await client.getAssociated(100);
    const arr: any[] = Array.isArray(list) ? list
      : (list?.data ?? list?.companies ?? list?.results ?? list?.rows ?? []);
    const co = (arr ?? []).find((x: any) =>
      String(x?.identificationNumber ?? x?.identification?.identificationNumber ?? '').replace(/\D/g, '') === cedula
    );
    if (co) return findCompanyId(co);
  } catch { /* sin lista de asociadas */ }

  return null;
}

// Valida los datos del emisor ANTES de llamar a Alanube y devuelve una lista de
// problemas legibles (para saber qué campo corregir en Datos de FE).
/** Tipo de identificación deducido de la longitud de la cédula (CR). */
export function inferIdType(identification: any): string {
  const d = String(identification ?? '').replace(/\D/g, '');
  if (d.length === 9) return '01';    // física
  if (d.length === 10) return '02';   // jurídica
  if (d.length === 11 || d.length === 12) return '03';   // DIMEX
  return '';
}

export function validateEmisorForAlanube(cfg: Record<string, any>, env: 'sandbox' | 'production'): string[] {
  const p: string[] = [];
  const prod = env === 'production';

  if (!String(cfg.emisor_name ?? '').trim()) p.push('Nombre del emisor: vacío.');

  // Tipo de identificación. Si nunca se guardó (el <select> lo mostraba por defecto
  // pero no lo persistía), se DEDUCE de la longitud de la cédula en vez de bloquear:
  // 9 = física, 10 = jurídica, 11-12 = DIMEX.
  const idType = String(cfg.emisor_identification_type ?? '').trim() || inferIdType(cfg.emisor_identification);
  if (!['01', '02', '03', '04'].includes(idType))
    p.push(`Tipo de identificación inválido ("${idType || 'vacío'}"): debe ser 01 (física), 02 (jurídica), 03 (DIMEX) o 04 (NITE).`);
  const ced = String(cfg.emisor_identification ?? '').replace(/\D/g, '');
  if (!ced) p.push('Número de identificación (cédula) del emisor: vacío.');
  else {
    const len: Record<string, number[]> = { '01': [9], '02': [10], '03': [11, 12], '04': [10] };
    if (idType && len[idType] && !len[idType].includes(ced.length))
      p.push(`Cédula "${ced}" tiene ${ced.length} dígitos, no coincide con el tipo ${idType} (física=9, jurídica=10, DIMEX=11-12, NITE=10).`);
  }

  const prov = provDigit(cfg.emisor_province_code);
  if (!prov || !/^[1-7]$/.test(String(prov))) p.push('Provincia: falta o inválida (1 a 7). Completá la dirección en Datos de FE.');
  const canton = pad2Code(cfg.emisor_canton_code);
  if (!canton || !/^\d{2}$/.test(String(canton))) p.push('Cantón: falta o inválido (2 dígitos).');
  const distr = pad2Code(cfg.emisor_district_code);
  if (!distr || !/^\d{2}$/.test(String(distr))) p.push('Distrito: falta o inválido (2 dígitos).');
  if (!String(cfg.emisor_address ?? '').trim()) p.push('Otras señas (dirección exacta): vacío.');

  /**
   * Las actividades se revisan UNA POR UNA y por su valor.
   *
   * Cuando el formato no sirve, el proveedor responde con la lista completa de
   * trescientos códigos y un «economicActivities[0]» que no dice cuál es el
   * valor ofensivo. Revisarlo acá permite nombrarlo y decir cómo se escribe.
   */
  const actividadPrincipal = String(cfg.economic_activity_code ?? '').trim();
  if (!actividadPrincipal) {
    p.push('Actividad económica: vacía (código de Hacienda requerido).');
  }
  const todasLasActividades = [
    actividadPrincipal,
    ...(Array.isArray(cfg.economic_activities) ? cfg.economic_activities : []),
  ].map((x: any) => String(x ?? '').trim()).filter(Boolean);

  for (const act of todasLasActividades) {
    if (!normalizarActividad(act)) {
      p.push(
        `Actividad económica "${act}": formato no reconocido. Se escribe con cuatro dígitos, `
        + `punto y uno más — por ejemplo 4752.1 — tal como aparece en el ATV.`);
    }
  }

  const email = String(cfg.emisor_email ?? '').trim();
  if (!email) p.push('Correo del emisor: vacío.');
  else if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) p.push(`Correo del emisor inválido: "${email}".`);

  const atvUser = String((prod ? cfg.atv_username_production : cfg.atv_username_sandbox) || cfg.atv_username || '').trim();
  const atvPass = String((prod ? cfg.atv_password_production : cfg.atv_password_sandbox) || cfg.atv_password || '');
  if (!atvUser) p.push(`Usuario de API de ATV (${prod ? 'Producción' : 'Sandbox'}): vacío.`);
  if (!atvPass) p.push(`Contraseña de API de ATV (${prod ? 'Producción' : 'Sandbox'}): vacía.`);

  /*
   * EL USUARIO DE ATV TIENE QUE SER DEL MISMO AMBIENTE.
   *
   * ATV entrega dos usuarios distintos: uno de pruebas (@stag.…) y uno de
   * producción (@prod.…). Cruzarlos es el error más común al dar de alta un
   * emisor, y Hacienda contesta «Invalid credentials» sin decir que el problema
   * es el ambiente: el dueño revisa la contraseña una y otra vez buscando algo
   * que no está mal.
   */
  if (atvUser) {
    const esStag = /@stag\./i.test(atvUser);
    const esProd = /@prod\./i.test(atvUser);
    if (prod && esStag) {
      p.push(`El usuario de ATV "${atvUser}" es de PRUEBAS (@stag.) y se está emitiendo en PRODUCCIÓN. `
        + 'Generá en ATV el usuario de producción (@prod.) y cargá su contraseña.');
    }
    if (!prod && esProd) {
      p.push(`El usuario de ATV "${atvUser}" es de PRODUCCIÓN (@prod.) y el ambiente activo es PRUEBAS. `
        + 'Usá el usuario @stag. o cambiá el ambiente a producción.');
    }
    /*
     * ...y tiene que ser el de ESTA cédula: ATV lo arma como
     * cpf-01-XXXX-XXXX (física) o cpj-3-101-XXXXXX (jurídica), con los mismos
     * dígitos de la identificación del emisor.
     */
    const digitosUsuario = (atvUser.split('@')[0] ?? '').replace(/\D/g, '');
    if (ced && digitosUsuario && !digitosUsuario.endsWith(ced.replace(/^0+/, ''))
        && !digitosUsuario.includes(ced)) {
      p.push(`El usuario de ATV "${atvUser}" no corresponde a la cédula ${ced} del emisor. `
        + 'Las credenciales de ATV son por contribuyente.');
    }
  }

  const p12Pass = String((prod ? cfg.p12_password_production : cfg.p12_password_sandbox)
    || (prod ? cfg.hacienda_pin_production : cfg.hacienda_pin_sandbox)
    || cfg.p12_password || cfg.hacienda_pin || '');
  if (!p12Pass) p.push(`PIN/contraseña del certificado .p12 (${prod ? 'Producción' : 'Sandbox'}): vacío.`);
  /*
   * El otro clásico: pegar el PIN del certificado como contraseña de ATV. Son
   * dos cosas distintas —el PIN abre el archivo .p12, la contraseña de ATV
   * entra al portal de Hacienda— y el síntoma vuelve a ser «Invalid
   * credentials».
   */
  /*
   * UNA CONTRASEÑA DE ATV NO LLEVA ESPACIOS.
   *
   * ATV genera una cadena larga y aleatoria, sin espacios ni puntos finales.
   * Cuando el campo trae varias palabras, lo que se pegó ahí es otra cosa —una
   * nota, una frase, el texto de un correo— y Hacienda responde «Invalid
   * credentials», igual que con una contraseña equivocada. Visto en producción:
   * un emisor con 68 caracteres repartidos en diez palabras terminadas en
   * punto, y nadie podía saber por qué fallaba.
   */
  if (atvPass && /\s/.test(atvPass)) {
    const palabras = atvPass.trim().split(/\s+/).length;
    p.push(`La contraseña de API de ATV (${prod ? 'Producción' : 'Sandbox'}) tiene espacios `
      + `(${palabras} palabras). ATV genera una clave larga SIN espacios: parece que en ese campo `
      + 'quedó pegado otro texto. Volvé a copiarla del portal de ATV.');
  }
  if (atvPass && p12Pass && atvPass === p12Pass) {
    p.push('La contraseña de API de ATV es idéntica al PIN del certificado .p12. '
      + 'Son dos claves distintas: la de ATV la da el portal al generar el usuario de API.');
  }

  return p;
}

// POST /tenants/:id/alanube/company — crea/da de alta la empresa en Alanube.
admin.post('/tenants/:id/alanube/company', async (c) => {
  const { id } = c.req.param();
  // Resumen de lo enviado a Alanube. Vive fuera del `try` para poder mostrarlo
  // cuando Alanube responde algo genérico y no dice qué campo rechazó.
  let datosEnviados: Record<string, any> | null = null;
  // Diagnóstico del certificado, para poder mostrarlo si el alta falla.
  let certChequeo: string | null = null;
  try {
    const { data: row } = await db.from('settings').select('config')
      .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: Record<string, any> = { ...((row as any)?.config ?? {}) };
    /**
     * Una sucursal de actividad NO crea empresa: usa la de su principal. Crear
     * otra con la misma cédula deja dos empresas en Alanube para un solo
     * contribuyente, y cada una numera por su lado.
     */
    if (cfg.fe_shared_from) {
      const { data: pr } = await db.from('tenants').select('name').eq('id', String(cfg.fe_shared_from)).maybeSingle();
      return fail(c, `Este negocio es una actividad de «${(pr as any)?.name ?? 'otro negocio'}» y emite con su empresa de Alanube. `
        + 'La empresa se crea (o se actualiza) desde el negocio principal.', 422);
    }
    // Con todas las actividades de la sociedad, incluidas las de sus sucursales.
    // Solo para el alta: no se guarda en la config, que sigue siendo del principal.
    const cfgAlta = {
      ...cfg,
      economic_activities: (await actividadesDeLaSociedad(id, normalizarActividad))
        .filter(a => a !== normalizarActividad(cfg.economic_activity_code)),
    };

    // Validación completa de los datos del emisor ANTES de llamar a Alanube.
    // Devuelve TODOS los problemas de una vez para que el usuario sepa exactamente
    // qué campo corregir en Datos de FE (esto es lo que causa el rechazo silencioso).
    const prodEnv = String(cfg.environment ?? 'production') !== 'sandbox';
    const problems = validateEmisorForAlanube(cfg, prodEnv ? 'production' : 'sandbox');
    // El certificado se valida aparte (es un archivo en Storage, no un campo del config).
    const cert = resolveCert(cfg);
    if (!cert) problems.unshift(`Certificado .p12 de ${prodEnv ? 'Producción' : 'QA/Sandbox'}: falta subirlo (Datos de FE).`);
    if (problems.length) {
      return fail(c, 'No se puede crear la empresa en Alanube — revisá estos datos en «Datos de FE»:\n• ' + problems.join('\n• '), 422);
    }

    // Bajar el .p12 de Storage y pasarlo a base64 (sin prefijo data:).
    if (!cert) return fail(c, 'Falta el certificado .p12 (Datos de FE).', 422); // ya cubierto arriba; guarda para el tipo
    const { data: file, error: dlErr } = await db.storage.from(FE_CERT_BUCKET).download(cert.path);
    if (dlErr || !file) return fail(c, `No se pudo leer el certificado del Storage: ${dlErr?.message ?? 'vacío'}`, 500);
    const p12Base64 = Buffer.from(await file.arrayBuffer()).toString('base64');

    // Ambiente del TENANT (producción o QA/sandbox según su config FE).
    const client = alanube.forTenant(cfg);
    const payload = buildAlanubeCompanyPayload(cfgAlta, p12Base64, client.env);

    // Resumen de lo enviado, para poder mostrarlo si Alanube contesta genérico.
    // Solo se dice si los secretos venían o no, nunca su contenido.
    // El .p12 se revisa ACÁ, sin depender de Alanube: si está vencido, la clave
    // no lo abre o es de otra cédula, el error genérico de ellos ya queda explicado.
    try {
      certChequeo = resumenP12(await revisarP12(
        p12Base64,
        String(payload.certificate?.password ?? ''),
        String(cfg.emisor_identification ?? ''),
      ));
    } catch { certChequeo = null; }

    const vino = (v: any) => (v ? 'ok' : 'FALTA');
    datosEnviados = {
      ambiente: client.env,
      cedula: payload.identificationNumber || 'FALTA',
      tipo_cedula: payload.identificationType || 'FALTA',
      nombre: payload.name || 'FALTA',
      nombre_comercial: payload.tradeName || '(vacío)',
      tipo_empresa: payload.type,
      provincia: payload.address?.province || 'FALTA',
      canton: payload.address?.canton || 'FALTA',
      distrito: payload.address?.district || 'FALTA',
      otras_senas: payload.address?.otrasSenas || 'FALTA',
      actividades: (payload.economicActivities ?? []).join(', ') || 'FALTA',
      correos: (payload.emails ?? []).join(', ') || 'FALTA',
      telefono: payload.phone?.phoneNumber || payload.phoneNumber || '(vacío)',
      webhooks: payload.webhooks ? 'sí (recepción)' : 'no',
      certificado_p12: vino(payload.certificate?.content),
      clave_del_p12: vino(payload.certificate?.password),
      usuario_atv: payload.token?.username || 'FALTA',
      clave_atv: vino(payload.token?.password),
    };

    // ?debug=1 — devuelve el payload que se le manda a Alanube, SIN secretos, para
    // poder diagnosticar cuando responden "Something went wrong" sin detalle.
    if (c.req.query('debug') === '1') {
      const mask = (v: any) => (v ? `«${String(v).length} caracteres»` : '(vacío)');
      return ok(c, {
        env: client.env,
        usa_token_propio: !!tenantAlanubeToken(cfg, client.env as any),
        payload: {
          ...payload,
          certificate: payload.certificate
            ? { extension: payload.certificate.extension, content: mask(payload.certificate.content), password: mask(payload.certificate.password) }
            : null,
          token: payload.token
            ? { username: payload.token.username || '(vacío)', password: mask(payload.token.password) }
            : null,
        },
        checklist: {
          cedula: payload.identificationNumber,
          tipo_identificacion: payload.identificationType,
          tipo_empresa: payload.type,
          actividades: payload.economicActivities ?? null,
          provincia_canton_distrito: `${payload.address?.province}-${payload.address?.canton}-${payload.address?.district}`,
          otras_senas_len: String(payload.address?.otrasSenas ?? '').length,
          certificado_bytes: Buffer.from(p12Base64, 'base64').length,
          webhook: payload.webhooks ? 'configurado' : 'sin webhook (falta PUBLIC_API_URL o ALANUBE_WEBHOOK_SECRET)',
        },
      });
    }

    // Empresa ASOCIADA: la cuenta ya tiene su 'main' (otro emisor) y este negocio se
    // registra como una empresa adicional bajo el MISMO token. Es la forma de tener
    // varios emisores sin una cuenta por cada uno. La emisión le pasa `idCompany`.
    const asAssociated = cfg.alanube_company_type === 'associated';

    // En CRI cada cuenta/token solo admite UNA empresa 'main'. Si ya existe (por un
    // alta previa), Alanube responde "already has main company". En ese caso NO
    // fallamos: buscamos la empresa existente en la cuenta y la ACTUALIZAMOS con la
    // config corregida (dirección, certificado, etc.) — así «Crear empresa» es
    // idempotente y no deja al usuario trabado.
    let result: any;
    let updatedExisting = false;
    let variante = '';
    try {
      /**
       * Alta con REINTENTO progresivo.
       *
       * Alanube contesta «Something went wrong» (EPR500) sin decir qué campo le
       * cayó mal, así que no hay forma de corregir a ciegas. Se reintenta
       * quitando los bloques OPCIONALES —los que Hacienda no exige— uno por
       * uno: si una variante pasa, el bloque que se quitó ES el culpable, y
       * queda dicho en la respuesta. Los datos obligatorios (cédula, nombre,
       * dirección, actividades, certificado y token) nunca se tocan.
       */
      const variantes: Array<{ nombre: string; arma: () => Record<string, any> }> = [
        { nombre: '', arma: () => payload },
        { nombre: 'webhooks', arma: () => { const { webhooks, ...r } = payload; return r; } },
        { nombre: 'webhooks + teléfono', arma: () => { const { webhooks, phone, ...r } = payload; return r; } },
        { nombre: 'webhooks + teléfono + nombre comercial', arma: () => { const { webhooks, phone, tradeName, ...r } = payload; return r; } },
      ];
      /**
       * Última variante: SIN las credenciales de ATV.
       *
       * Es la única forma de separar las dos causas que quedan cuando todo lo
       * opcional ya se descartó. Si el alta pasa sin el token, el certificado
       * está bien y el problema son las credenciales de ATV; si también falla,
       * el problema es el certificado. La empresa queda creada pero sin poder
       * emitir hasta cargar el token — se avisa en la respuesta.
       */
      variantes.push({
        nombre: 'credenciales de ATV (¡la empresa queda SIN poder emitir!)',
        arma: () => { const { webhooks, phone, tradeName, token, ...r } = payload; return r; },
      });
      /**
       * El error que se REPORTA es el del envío real (la primera variante).
       *
       * Las demás son sondas: si una falla, solo dice que ESA sonda no sirve, y
       * mostrar su error taparía el problema verdadero. (Pasó: la sonda que
       * probaba otro formato de actividad devolvió un 400 de validación y ese
       * mensaje reemplazó al error original.)
       */
      let primerError: any = null;
      for (const [i, v] of variantes.entries()) {
        if (v.nombre === 'webhooks' && !payload.webhooks) continue;  // nada que quitar
        try {
          result = await client.createCompany(v.arma());
          variante = v.nombre;
          primerError = null;
          break;
        } catch (e2: any) {
          if (i === 0) {
            primerError = e2;
            // Un error que NO es del servidor de ellos ya trae el detalle real:
            // no hay nada que sondear, se reporta tal cual.
            if (!(e2 instanceof AlanubeError && e2.status >= 500)) break;
          }
          // Sonda fallida: se sigue con la siguiente.
        }
      }
      if (primerError) throw primerError;
    } catch (e: any) {
      // Como asociada no hay conflicto con la principal: si Alanube igual se queja,
      // se reporta tal cual en vez de adoptar/pisar la empresa de otro emisor.
      if (asAssociated) throw e;
      const msg = String(e?.message ?? '');
      const alreadyMain = e instanceof AlanubeError
        && (e.status === 400 || e.status === 409)
        && /already has (a )?main company|ya tiene.*empresa|main company/i.test(msg);

      /**
       * Alanube contestó un 500 genérico («Something went wrong», EPR500).
       *
       * Ese error no dice nada, pero la causa más común es que la cuenta YA
       * tenga su empresa principal: en vez de responder «already has main
       * company» revienta. Como no se puede distinguir por el mensaje, se le
       * PREGUNTA a la cuenta qué empresa tiene. Si hay una, el error deja de
       * ser un callejón sin salida y se sigue por el camino normal (adoptarla
       * si es de esta cédula, o avisar que el token es de otro emisor).
       */
      if (!alreadyMain) {
        const genErr = e instanceof AlanubeError && e.status >= 500;
        if (!genErr) throw e;
        const sonda = await getMainCompanyInfo(client);
        if (!sonda.id) {
          // La cuenta está vacía: el 500 es realmente de Alanube, no un choque
          // con una empresa existente. Se reporta tal cual.
          throw e;
        }
      }

      // Ya existe la 'main' en la cuenta: ubicamos su id y la actualizamos.
      //   1) Del CUERPO del error (Alanube suele devolver el id de la empresa
      //      existente en la respuesta 400/409) — verificado contra GET /companies/{id}.
      //   2) Respaldo: por ids guardados / cédula en asociadas.
      const myCedula = String(cfg.emisor_identification ?? '').replace(/\D/g, '');
      let existingId: string | null = null;
      const fromErr = findCompanyId((e as any)?.body);
      if (fromErr) {
        try {
          const co: any = await client.getCompany(String(fromErr));
          const body = co?.company ?? co;
          const ced = companyCedula(body);
          // Solo adoptamos la empresa si es de ESTA cédula (ver findExistingCompanyId).
          if (findCompanyId(body) && (!ced || !myCedula || ced === myCedula)) existingId = String(fromErr);
        } catch { /* el id del error no es válido en este ambiente */ }
      }
      if (!existingId) existingId = await findExistingCompanyId(client, cfg);

      // La cuenta YA tiene una empresa main y NO es la de este negocio: no se puede
      // seguir. Actualizarla pisaría el certificado y la cédula del otro emisor, y
      // los dos tenants quedarían con el mismo company_id.
      if (!existingId) {
        const main = await getMainCompanyInfo(client);
        if (main.id && main.cedula && myCedula && main.cedula !== myCedula) {
          const usandoPropio = !!tenantAlanubeToken(cfg, client.env as any);
          return fail(c,
            `Esta cuenta de Alanube (${client.env}) YA tiene su empresa principal registrada con la cédula `
            + `${main.cedula}, que NO es la de este negocio (${myCedula}).\n\n`
            + `En Costa Rica cada cuenta/token de Alanube admite UNA sola empresa emisora, y la emisión `
            + `usa siempre esa empresa principal. Continuar sobrescribiría los datos y el certificado del `
            + `otro emisor, y ambos negocios quedarían apuntando a la misma empresa (id ${main.id}).\n\n`
            + (usandoPropio
              ? `Este negocio YA tiene un token propio cargado en «Datos de FE», pero ese token apunta a una `
                + `cuenta que ya está ocupada por la cédula ${main.cedula}. Revisá que sea el token de la `
                + `cuenta NUEVA (la creada para este emisor), no el de la cuenta compartida.`
              : `CÓMO ARREGLARLO:\n`
                + `1) Creá una cuenta nueva en Alanube para este emisor (${myCedula}).\n`
                + `2) Copiá su token de ${client.env === 'sandbox' ? 'QA/Sandbox' : 'producción'}.\n`
                + `3) Pegalo acá mismo, en «Datos de FE» → «Token de la cuenta de Alanube» → `
                + `${client.env === 'sandbox' ? 'QA / Sandbox' : 'Producción'}, y guardá.\n`
                + `4) Volvé a darle a «Crear empresa en Alanube».\n\n`
                + `Mientras el token esté vacío se usa el del servidor, que es el de la cédula ${main.cedula}.`),
            409);
        }
      }
      if (!existingId) {
        // La cuenta ya tiene su empresa principal pero no logramos ubicar su id por
        // API (CRI no lista la 'main'). NO es un error que bloquee: la emisión usa la
        // 'main' de la cuenta automáticamente. Marcamos el tenant como registrado y
        // listo para emitir, y guardamos el cuerpo crudo del error de Alanube para
        // depurar dónde viene el id (el usuario puede pegarlo luego en Datos de FE).
        cfg.alanube_env = client.env;
        cfg.alanube_registered_at = new Date().toISOString();
        cfg.alanube_main_exists = true;
        cfg.alanube_create_error_body = (e as any)?.body ?? null;
        await db.from('settings').upsert({
          tenant_id: id, type: 'electronic-invoice', config: cfg, updated_at: new Date().toISOString(),
        }, { onConflict: 'tenant_id,type' });
        return ok(c, {
          ok: true,
          already_main: true,
          env: client.env,
          company_id: null,
          message: 'La empresa principal YA existe en esta cuenta de Alanube. Ya podés emitir '
            + 'comprobantes (la emisión usa esa empresa automáticamente). Si querés actualizar '
            + 'sus datos o activar el webhook de recepción, pegá el ID de la empresa (del panel '
            + 'de Alanube) en Datos de FE y usá «Actualizar empresa».',
          alanube_error_body: (e as any)?.body ?? null,   // diagnóstico: dónde viene el id
        });
      }

      const updPayload: Record<string, any> = { ...payload };
      delete updPayload.type;     // 'type' solo se define al crear
      result = await client.updateCompany(String(existingId), updPayload);
      if (!findCompanyId(result)) result = { ...result, id: existingId };
      updatedExisting = true;
    }

    // Guardar el id de la empresa devuelto por Alanube para emitir después.
    // Buscamos en las rutas comunes y, si no, escaneamos en profundidad cualquier
    // clave `id`/`*Id`/`_id` con valor string (el nombre exacto varía por país).
    const companyId = findCompanyId(result);
    cfg.alanube_env = client.env;
    cfg.alanube_registered_at = new Date().toISOString();
    cfg.alanube_company_raw = result;   // respuesta cruda (para depurar el nombre del id)
    if (companyId) {
      cfg.alanube_company_id = companyId;   // legacy/compat
      // Guardar en el campo del ambiente donde se creó (producción vs sandbox).
      if (client.env === 'sandbox') cfg.alanube_company_id_sandbox = companyId;
      else cfg.alanube_company_id_production = companyId;
    }
    await db.from('settings').upsert({
      tenant_id: id, type: 'electronic-invoice', config: cfg, updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,type' });
    return ok(c, {
      ok: true, company_id: companyId, env: client.env, updated_existing: updatedExisting, result,
      // Si hubo que quitar algo para que Alanube aceptara, se dice cuál fue: ese
      // bloque es el que su API rechaza y hay que reclamarles.
      omitido: variante || null,
      message: variante
        ? `Empresa creada, pero Alanube solo la aceptó al quitar: ${variante}. `
          + `Ese bloque es el que su API está rechazando.`
        : undefined,
      result_final: undefined,
    });
  } catch (err: any) {
    const status = err instanceof AlanubeError ? err.status : 500;
    // El CUERPO del error de Alanube trae el detalle real (qué campo rechazó y por
    // qué). Sin esto solo se veía un mensaje genérico y no había cómo diagnosticar.
    let detail = '';
    const body = (err as any)?.body;
    if (body) {
      const parts: string[] = [];
      const walk = (v: any, depth = 0) => {
        if (depth > 4 || v == null) return;
        if (typeof v === 'string') { if (v.trim() && v.length < 300) parts.push(v.trim()); return; }
        if (Array.isArray(v)) { v.forEach(x => walk(x, depth + 1)); return; }
        if (typeof v === 'object') {
          for (const k of ['message', 'error', 'detail', 'details', 'errors', 'msg', 'description']) {
            if (k in v) walk((v as any)[k], depth + 1);
          }
        }
      };
      walk(body);
      const uniq = [...new Set(parts)].filter(x => x !== err.message);
      if (uniq.length) detail = '\n\nDetalle de Alanube:\n• ' + uniq.join('\n• ');

      /**
       * Alanube contestó algo GENÉRICO: se muestra qué se le mandó.
       *
       * «Something went wrong» no dice qué campo rechazó, y sin ver el envío no
       * hay forma de saber si faltó la cédula, la ubicación, la actividad o el
       * certificado. Se listan los campos con lo que llevaban —el certificado y
       * las contraseñas, solo si venían o no— para poder ubicar el que falta.
       */
      if (datosEnviados && /something went wrong|unexpected error/i.test(JSON.stringify(body))) {
        detail += '\n\nEsto es lo que se le mandó a Alanube:\n'
          + Object.entries(datosEnviados).map(([k, v]) => `• ${k}: ${v}`).join('\n')
          + '\n\nRevisá los que digan FALTA o (vacío): son los candidatos.';
      }
      if (!detail) detail = '\n\nRespuesta cruda de Alanube:\n' + JSON.stringify(body).slice(0, 1200);
      /**
       * EPR500 = error INTERNO de Alanube, no un campo mal puesto.
       *
       * Alanube devuelve este código cuando algo revienta de su lado (a menudo al
       * validar el .p12 contra Hacienda, o cuando la cédula ya tiene empresa
       * creada en su cuenta). No hay campo que corregir a ciegas: lo que sirve es
       * ver qué se mandó y, si todo va completo, escribirles con el código.
       */
      // Resultado de abrir el .p12 acá mismo: convierte «puede ser el certificado»
      // en un dato concreto (abre / no abre / vencido / de otra cédula).
      if (certChequeo) detail += `\n\nREVISIÓN DEL CERTIFICADO (hecha acá, sin Alanube):\n${certChequeo}`;

      if (/EPR500/i.test(JSON.stringify(body))) {
        detail += '\n\n👉 EPR500 es un error INTERNO de Alanube, no un dato mal puesto de acá.\n\n'
          + 'Ya se probó el alta quitando TODO lo opcional (webhooks, teléfono, nombre comercial),\n'
          + 'con la actividad en los dos formatos, y hasta sin las credenciales de ATV.\n'
          + 'Todas las variantes fallaron igual, y la cuenta no tiene ninguna empresa creada.\n\n'
          + 'Mirá la REVISIÓN DEL CERTIFICADO de arriba:\n'
          + '• Si marca un ❌, ese es el problema y se arregla acá (renovar el .p12 o corregir su clave).\n'
          + '• Si sale todo ✅, el certificado está bien y el problema es de Alanube.\n\n'
          + 'QUÉ HACER:\n'
          + '1) Corregí lo que marque la revisión del certificado, si marcó algo.\n'
          + '2) Si el certificado está bien, escribile a soporte de Alanube con: código EPR500,\n'
          + `   cédula ${datosEnviados?.cedula ?? '(la del emisor)'}, ambiente ${datosEnviados?.ambiente ?? ''}, `
          + 'y que el alta falla incluso con el payload mínimo.';
      }

      // Pista concreta para el error más común al dar de alta una empresa: las
      // credenciales de ATV son POR CÉDULA y no son el PIN del .p12.
      if (/invalid credentials|hacienda system/i.test(JSON.stringify(body))) {
        detail += '\n\n👉 Esto NO es el token de Alanube: son las credenciales de ATV (Hacienda) del emisor.\n'
          + 'En «Datos de FE», para el ambiente activo, revisá:\n'
          + '  · Usuario de API de ATV — se genera en ATV para ESA cédula (suele terminar en @stag.comprobanteselectronicos.go.cr o .go.cr)\n'
          + '  · Contraseña de API de ATV — es la que da ATV al generar el usuario, NO el PIN del certificado .p12\n'
          + '  · Que sean las del MISMO contribuyente cuyo certificado subiste.';
      }
    }
    return fail(c, err.message + detail, status);
  }
});

// DELETE /tenants/:id/alanube/company — DA DE BAJA la empresa en Alanube.
// Sirve para liberar la cuenta cuando la empresa principal quedó registrada con la
// cédula equivocada (o con datos de otro emisor) y no hay portal de Alanube a mano.
// Después de borrarla, «Crear empresa» la crea limpia con los datos de este negocio.
// body: { confirm: "<cédula del emisor a borrar>", company_id?: "<id>" }
admin.delete('/tenants/:id/alanube/company', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({} as any));

    const { data: row } = await db.from('settings').select('config')
      .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: Record<string, any> = { ...((row as any)?.config ?? {}) };
    const client = alanube.forTenant(cfg);

    // Qué empresa se va a borrar: la indicada, o la 'main' de la cuenta/token.
    let targetId = String(body?.company_id ?? '').trim();
    let targetCed = '';
    if (targetId) {
      try {
        const co: any = await client.getCompany(targetId);
        targetCed = companyCedula(co?.company ?? co);
      } catch { /* seguimos: puede existir igual */ }
    } else {
      const main = await getMainCompanyInfo(client);
      if (!main.id) {
        return fail(c, `No se encontró ninguna empresa registrada en esta cuenta de Alanube (${client.env}). `
          + 'Si conocés el id, mandalo en company_id.', 404);
      }
      targetId = main.id;
      targetCed = main.cedula;
    }

    // Confirmación EXPLÍCITA con la cédula de la empresa que se va a borrar, para
    // no eliminar por error la empresa de otro emisor.
    const confirm = String(body?.confirm ?? '').replace(/\D/g, '');
    if (!confirm || (targetCed && confirm !== targetCed.replace(/^0+/, '') && confirm !== targetCed)) {
      return fail(c,
        `Confirmación requerida. Se va a dar de baja la empresa ${targetId}`
        + (targetCed ? ` (cédula ${targetCed})` : '')
        + ` en la cuenta de Alanube de ${client.env}.\n\n`
        + `Escribí la cédula ${targetCed || 'de la empresa'} para confirmar.`,
        422);
    }

    let deleted = false;
    let alanubeError: string | null = null;
    try {
      await client.deleteCompany(targetId);
      deleted = true;
    } catch (e: any) {
      alanubeError = e?.message ?? 'Error desconocido';
      // Si Alanube no permite borrar por API, se avisa claro en vez de mentir.
      const st = e instanceof AlanubeError ? e.status : 0;
      if (st === 404) { deleted = true; alanubeError = null; }   // ya no existía
    }

    // Limpiar SIEMPRE las referencias locales al id borrado: aunque Alanube haya
    // fallado, dejar el id apuntando a una empresa ajena es peor.
    let cleaned = false;
    for (const k of ['alanube_company_id', 'alanube_company_id_production', 'alanube_company_id_sandbox']) {
      if (cfg[k] && String(cfg[k]) === targetId) { delete cfg[k]; cleaned = true; }
    }
    if (cleaned || deleted) {
      delete cfg.alanube_main_exists;
      delete cfg.alanube_company_raw;
      await db.from('settings').upsert({
        tenant_id: id, type: 'electronic-invoice', config: cfg, updated_at: new Date().toISOString(),
      }, { onConflict: 'tenant_id,type' });
    }

    if (!deleted) {
      return fail(c,
        `Alanube no permitió dar de baja la empresa ${targetId}: ${alanubeError}\n\n`
        + `Es probable que su API no exponga el borrado de empresas o que la empresa ya tenga `
        + `comprobantes emitidos. Pedile la baja al soporte de Alanube indicando el id ${targetId}.`
        + (cleaned ? '\n\n(La referencia local a esa empresa SÍ se limpió en este negocio.)' : ''),
        502);
    }

    return ok(c, {
      ok: true,
      deleted_company_id: targetId,
      cedula: targetCed || null,
      env: client.env,
      local_refs_cleared: cleaned,
      message: `Empresa ${targetId} dada de baja en Alanube (${client.env}). `
        + 'Ya podés usar «Crear empresa en Alanube» para registrarla con los datos de este negocio.',
    });
  } catch (err: any) {
    const status = err instanceof AlanubeError ? err.status : 500;
    return fail(c, err.message, status);
  }
});

// PUT /tenants/:id/alanube/company — actualiza la empresa en Alanube (ej. para
// activar el webhook de recepción sin volver a registrarla).
/**
 * Empuja a Alanube los datos de la empresa de un negocio.
 *
 * Vive aparte de la ruta del panel porque también se usa cuando el propio
 * negocio corrige sus datos de contacto: si el cambio se guarda solo acá, el
 * comprobante sigue saliendo con el teléfono y la dirección viejos, y quien lo
 * cambió no tiene forma de saberlo.
 *
 * Nunca tira la operación que la llamó: devuelve qué pasó y el llamante decide.
 */
export async function sincronizarEmpresaEnAlanube(tenantId: string): Promise<{
  ok: boolean; motivo?: string; company_id?: string;
}> {
  try {
    /**
     * La empresa en Alanube es de la SOCIEDAD. Si el cambio vino de una sucursal
     * de actividad, se actualiza con los datos del principal y con las
     * actividades de todas: mandar solo las de quien guardó borraba de Alanube
     * las otras, y desde ese momento sus comprobantes se rechazaban.
     */
    tenantId = await principalFiscal(tenantId);
    const { data: row } = await db.from('settings').select('config')
      .eq('tenant_id', tenantId).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: Record<string, any> = { ...((row as any)?.config ?? {}) };
    const isSandbox = String(cfg.environment ?? 'production') === 'sandbox';
    const todas = await actividadesDeLaSociedad(tenantId, normalizarActividad);
    const payloadCfg = { ...cfg, economic_activities: todas.filter(a => a !== normalizarActividad(cfg.economic_activity_code)) };

    const companyId = (isSandbox ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production)
      ?? cfg.alanube_company_id;
    // Sin empresa creada no hay nada que actualizar, y no es un error: el negocio
    // puede estar configurando sus datos antes de darse de alta.
    if (!companyId) return { ok: false, motivo: 'La empresa todavía no está creada en Alanube.' };

    const cert = resolveCert(cfg);
    if (!cert) return { ok: false, motivo: 'Falta el certificado .p12 para poder actualizar la empresa.' };
    const { data: file, error: dlErr } = await db.storage.from(FE_CERT_BUCKET).download(cert.path);
    if (dlErr || !file) return { ok: false, motivo: `No se pudo leer el certificado: ${dlErr?.message ?? 'vacío'}` };

    const client = alanube.forTenant(cfg);
    const payload = buildAlanubeCompanyPayload(payloadCfg, Buffer.from(await file.arrayBuffer()).toString('base64'), client.env);
    // Al ACTUALIZAR, Alanube no acepta `type` (solo se define al crear).
    delete (payload as any).type;
    await client.updateCompany(String(companyId), payload);

    cfg.alanube_updated_at = new Date().toISOString();
    await db.from('settings').upsert({
      tenant_id: tenantId, type: 'electronic-invoice', config: cfg, updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,type' });
    return { ok: true, company_id: String(companyId) };
  } catch (e: any) {
    return { ok: false, motivo: e?.message ?? 'error al actualizar en Alanube' };
  }
}

admin.put('/tenants/:id/alanube/company', async (c) => {
  // Desde una sucursal de actividad se actualiza la empresa de la sociedad.
  const id = await principalFiscal(c.req.param('id'));
  try {
    const { data: row } = await db.from('settings').select('config')
      .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: Record<string, any> = { ...((row as any)?.config ?? {}) };
    // ID de empresa SEGÚN AMBIENTE (con fallback al legacy).
    const isSandbox = String(cfg.environment ?? 'production') === 'sandbox';
    const cert = resolveCert(cfg);
    if (!cert) return fail(c, `Falta el certificado .p12 de ${isSandbox ? 'QA/Sandbox' : 'Producción'} (Datos de FE).`, 422);

    const { data: file, error: dlErr } = await db.storage.from(FE_CERT_BUCKET).download(cert.path);
    if (dlErr || !file) return fail(c, `No se pudo leer el certificado del Storage: ${dlErr?.message ?? 'vacío'}`, 500);
    const p12Base64 = Buffer.from(await file.arrayBuffer()).toString('base64');

    const client = alanube.forTenant(cfg);
    // Si el id no quedó guardado en la config, lo recuperamos de la cuenta de Alanube.
    let companyId = (isSandbox ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id;
    if (!companyId) {
      companyId = await findExistingCompanyId(client, cfg);
      if (!companyId) return fail(c, `La empresa no está registrada en Alanube (${isSandbox ? 'QA/Sandbox' : 'Producción'}) todavía. Usá «Crear empresa».`, 422);
      // Guardar el id recuperado para la próxima.
      if (isSandbox) cfg.alanube_company_id_sandbox = companyId; else cfg.alanube_company_id_production = companyId;
      cfg.alanube_company_id = companyId;
    }
    const payload = buildAlanubeCompanyPayload({
      ...cfg,
      economic_activities: (await actividadesDeLaSociedad(id, normalizarActividad))
        .filter(a => a !== normalizarActividad(cfg.economic_activity_code)),
    }, p12Base64, client.env);
    // Al ACTUALIZAR, Alanube no acepta `type` (solo se define al crear).
    delete (payload as any).type;
    const result: any = await client.updateCompany(String(companyId), payload);

    cfg.alanube_updated_at = new Date().toISOString();
    cfg.alanube_webhook_active = !!payload.webhooks;
    await db.from('settings').upsert({
      tenant_id: id, type: 'electronic-invoice', config: cfg, updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,type' });
    return ok(c, { ok: true, company_id: companyId, webhook_active: !!payload.webhooks, result });
  } catch (err: any) {
    const status = err instanceof AlanubeError ? err.status : 500;
    return fail(c, err.message, status);
  }
});

// GET /tenants/:id/products — preview de los productos de un tenant (para revisar
// la carga por Excel desde el panel admin). Incluye nombres de categoría/unidad/proveedor.
admin.get('/tenants/:id/products', async (c) => {
  try {
    const { id } = c.req.param();

    /**
     * Página, búsqueda y TOTAL de verdad.
     *
     * El `.limit(3000)` de antes era ilusorio: la base corta en 1000 filas por
     * respuesta, así que un catálogo de 5.000 productos se veía como «1000
     * producto(s)» y las otras 4.000 no existían para quien revisaba la carga.
     * Peor: parecía que la importación había fallado.
     *
     * Ahora se pide una página a la vez y se devuelve la CUENTA REAL, así el
     * modal puede decir «101-200 de 5.065» y no mentir. La búsqueda va al
     * servidor por lo mismo: filtrar en pantalla solo filtraría lo que ya bajó.
     */
    /* Hasta 1000 por página: es el tope que devuelve la base de una sola vez,
       y es lo que hace posible EXPORTAR el catálogo completo sin hacer 25
       viajes para 5.000 productos. El modal sigue pidiendo 100 para navegar. */
    const pageSize = Math.min(1000, Math.max(20, parseInt(c.req.query('page_size') ?? '100', 10) || 100));
    const page = Math.max(1, parseInt(c.req.query('page') ?? '1', 10) || 1);
    const search = String(c.req.query('search') ?? '').trim();
    const desde = (page - 1) * pageSize;

    let q = db.from('products')
      .select('id, name, sku, sku2, unit_price, cost_price, stock_quantity, tracks_stock, cabys_code, iva_rate, category_id, unit_type_id, supplier_id, created_at',
        { count: 'exact' })
      .eq('tenant_id', id);
    if (search) q = q.or(`name.ilike.%${search}%,sku.ilike.%${search}%,sku2.ilike.%${search}%`);

    const { data: prods, error, count } = await q
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })   // desempate estable entre páginas
      .range(desde, desde + pageSize - 1);
    if (error) throw new Error(error.message);
    const rows = (prods as any[]) ?? [];

    // Resolver nombres de categoría / unidad / proveedor.
    const catIds = [...new Set(rows.map(r => r.category_id).filter(Boolean))];
    const unitIds = [...new Set(rows.map(r => r.unit_type_id).filter(Boolean))];
    const supIds = [...new Set(rows.map(r => r.supplier_id).filter(Boolean))];
    const nameMap = async (table: string, ids: string[]) => {
      const map = new Map<string, string>();
      if (ids.length) {
        const { data } = await db.from(table).select('id, name').in('id', ids);
        for (const x of (data as any[]) ?? []) map.set(x.id, x.name);
      }
      return map;
    };
    const [cats, units, sups] = await Promise.all([
      nameMap('product_categories', catIds), nameMap('unit_types', unitIds), nameMap('suppliers', supIds),
    ]);

    const products = rows.map(r => ({
      id: r.id, name: r.name, sku: r.sku, sku2: r.sku2,
      unit_price: r.unit_price, cost_price: r.cost_price,
      stock_quantity: r.stock_quantity, tracks_stock: r.tracks_stock,
      cabys_code: r.cabys_code, iva_rate: r.iva_rate,
      category: r.category_id ? cats.get(r.category_id) ?? null : null,
      unit_type: r.unit_type_id ? units.get(r.unit_type_id) ?? null : null,
      supplier: r.supplier_id ? sups.get(r.supplier_id) ?? null : null,
      created_at: r.created_at,
    }));
    return ok(c, {
      products,
      count: products.length,        // lo que trae ESTA página
      total: count ?? products.length,   // lo que hay en total
      page, page_size: pageSize,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /tenants/:id/products-import — importa productos por Excel para un tenant
// (desde el panel admin). Resuelve/crea categorías y unidades por nombre y crea
// los productos con el service-role. body: { rows: [...] }.
/**
 * CABYS que YA tiene el negocio para esos nombres de producto.
 *
 * Al importar un Excel, muchas filas vienen sin CABYS: el negocio lo tiene
 * puesto en el producto que ya existe, pero el archivo que le pasó el
 * proveedor —o el que armó en su compu— no lo trae. Sin esto, cada
 * importación pisa productos buenos con CABYS vacío y el comprobante
 * electrónico empieza a fallar con «Estos productos no tienen código CABYS».
 *
 * Devuelve `{ nombre normalizado: cabys }` para que la pantalla de importación
 * los complete ANTES de importar y se pueda ver qué se va a usar. Se resuelve
 * acá y no en el navegador porque el panel importa hacia OTRO negocio, cuyos
 * productos el navegador no puede leer.
 */
admin.post('/tenants/:id/cabys-por-nombre', async (c) => {
  try {
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({}));
    const nombres: string[] = Array.isArray(body?.names) ? body.names : [];
    if (nombres.length === 0) return ok(c, {});

    const norm = (v: any) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    const buscados = new Set(nombres.map(norm).filter(Boolean));

    // Se traen los productos CON cabys del negocio; el emparejamiento se hace
    // acá por nombre normalizado (acentos y espacios de más no deberían
    // impedir reconocer el mismo producto).
    const salida: Record<string, string> = {};
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db.from('products')
        .select('name, cabys_code').eq('tenant_id', id)
        .not('cabys_code', 'is', null)
        .order('id', { ascending: true }).range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      const chunk = (data ?? []) as any[];
      for (const p of chunk) {
        const k = norm(p.name);
        const cab = String(p.cabys_code ?? '').replace(/\D/g, '');
        if (k && cab && buscados.has(k) && !salida[k]) salida[k] = cab;
      }
      if (chunk.length < PAGE) break;
    }
    return ok(c, salida);
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.post('/tenants/:id/products-import', async (c) => {
  try {
    const { id } = c.req.param();
    const { rows } = await c.req.json().catch(() => ({ rows: [] }));
    if (!Array.isArray(rows) || rows.length === 0) return fail(c, 'No hay filas para importar', 422);

    const norm = (s: any) => String(s ?? '').trim().toLowerCase();
    const catMap = new Map<string, string>();
    const unitMap = new Map<string, string>();
    const supMap = new Map<string, string>();
    const { data: cats } = await db.from('product_categories').select('id, name').eq('tenant_id', id);
    for (const ct of (cats as any[]) ?? []) catMap.set(norm(ct.name), ct.id);
    const { data: units } = await db.from('unit_types').select('id, name, abbreviation').eq('tenant_id', id);
    for (const u of (units as any[]) ?? []) {
      unitMap.set(norm(u.name), u.id);
      if (u.abbreviation) unitMap.set(norm(u.abbreviation), u.id);
    }
    const { data: sups } = await db.from('suppliers').select('id, name').eq('tenant_id', id);
    for (const s of (sups as any[]) ?? []) supMap.set(norm(s.name), s.id);
    // ¿La tabla products tiene columna supplier_id? (probe — si no, solo creamos
    // el proveedor en la lista, sin vincularlo al producto).
    const probe = await db.from('products').select('supplier_id').limit(1);
    const hasSupplierCol = !probe.error;

    const resolveCat = async (raw: any): Promise<string | null> => {
      const key = norm(raw); if (!key) return null;
      if (catMap.has(key)) return catMap.get(key)!;
      const { data } = await db.from('product_categories').insert({ tenant_id: id, name: String(raw).trim() }).select('id').single();
      if ((data as any)?.id) { catMap.set(key, (data as any).id); return (data as any).id; }
      return null;
    };
    const resolveUnit = async (raw: any): Promise<string | null> => {
      const key = norm(raw); if (!key) return null;
      if (unitMap.has(key)) return unitMap.get(key)!;
      const { data } = await db.from('unit_types')
        .insert({ tenant_id: id, name: String(raw).trim(), abbreviation: String(raw).trim().slice(0, 4).toLowerCase() })
        .select('id').single();
      if ((data as any)?.id) { unitMap.set(key, (data as any).id); return (data as any).id; }
      return null;
    };
    const resolveSupplier = async (raw: any): Promise<string | null> => {
      const key = norm(raw); if (!key) return null;
      if (supMap.has(key)) return supMap.get(key)!;
      const { data } = await db.from('suppliers').insert({ tenant_id: id, name: String(raw).trim() }).select('id').single();
      if ((data as any)?.id) { supMap.set(key, (data as any).id); return (data as any).id; }
      return null;
    };

    let created = 0, errors = 0;
    let firstError: string | null = null;

    // 1) Resolver categoría/unidad/proveedor y construir los objetos de producto.
    const toInsert: Record<string, any>[] = [];
    for (const r of rows) {
      if (!r?.name) { errors++; firstError = firstError ?? 'Fila sin nombre'; continue; }
      const category_id = await resolveCat(r.category);
      const unit_type_id = await resolveUnit(r.unit_type);
      const supplier_id = await resolveSupplier(r.supplier);
      const minStock = Math.max(0, Math.round(Number(r.min_stock_level) || 0));
      let maxStock = Math.max(0, Math.round(Number(r.max_stock_level) || 0));
      if (maxStock < minStock) maxStock = minStock;   // evita violar max>=min
      if (maxStock === 0) maxStock = Math.max(minStock, 100);
      /**
       * Lo que el archivo NO trae, no se toca.
       *
       * Al reimportar, el archivo suele traer solo unas columnas —precios, por
       * ejemplo—. Si las ausentes viajaran como vacías, actualizar precios
       * BORRARÍA el CABYS, la descripción y el proveedor de todo el catálogo, y
       * con el CABYS en blanco Hacienda rechaza las facturas. Solo se manda lo
       * que viene con valor.
       */
      const traido = (v: any) => v !== undefined && v !== null && String(v).trim() !== '';
      const opcional: Record<string, any> = {};
      if (traido(r.sku2))        opcional.sku2 = String(r.sku2);
      if (traido(r.description)) opcional.description = r.description;
      if (traido(r.cabys_code))  opcional.cabys_code = String(r.cabys_code);
      if (traido(r.cost_price))  opcional.cost_price = Number(r.cost_price) || 0;
      if (traido(r.stock_quantity)) {
        opcional.stock_quantity = Math.max(0, Math.round(Number(r.stock_quantity) || 0));
      }
      if (category_id)  opcional.category_id = category_id;
      if (unit_type_id) opcional.unit_type_id = unit_type_id;
      if (hasSupplierCol && supplier_id) opcional.supplier_id = supplier_id;

      toInsert.push({
        tenant_id: id,
        name: String(r.name).trim(),
        sku: r.sku ? String(r.sku) : '',
        unit_price: Number(r.unit_price) || 0,
        min_stock_level: minStock,
        max_stock_level: maxStock,
        tracks_stock: r.tracks_stock !== false,
        iva_rate: r.iva_rate ?? 13,
        ...opcional,
      });
    }

    /**
     * 2) Guardar por LOTE, ACTUALIZANDO lo que ya existe.
     *
     * Un catálogo se importa varias veces: la primera carga, la corrección de
     * precios, el archivo del proveedor al mes siguiente. Con `insert` a secas,
     * el segundo intento moría entero —«duplicate key ... products_sku_tenant_unique»—
     * y no entraba NI UN producto, ni siquiera los nuevos: para actualizar
     * precios había que borrar el catálogo primero.
     *
     * Con `upsert` sobre (tenant_id, sku), el que ya está se actualiza y el que
     * no, se crea. El SKU es la identidad del producto; sin SKU no hay contra
     * qué comparar, así que esos van por inserción normal.
     */
    const CHUNK = 200;
    let updated = 0;
    /** Cuántos traían existencias que no se aplicaron, para poder decirlo. */
    let stockOmitido = 0;

    /**
     * Se consulta qué SKU ya existen en vez de usar `upsert`.
     *
     * `upsert` necesita que el índice único de la base calce EXACTO con las
     * columnas declaradas; si está definido distinto (parcial, u otro orden),
     * falla en las 5.000 filas con un error que no dice nada útil. Preguntar qué
     * hay funciona con cualquier definición del índice, y de paso permite
     * informar por separado cuántos se crearon y cuántos se actualizaron.
     */
    const conSku = toInsert.filter(r => String(r.sku ?? '').trim() !== '');
    const sinSku = toInsert.filter(r => String(r.sku ?? '').trim() === '');

    // Mapa sku → id de lo que YA está en el catálogo del negocio.
    const idPorSku = new Map<string, string>();
    for (let i = 0; i < conSku.length; i += CHUNK) {
      const skus = conSku.slice(i, i + CHUNK).map(r => String(r.sku));
      const { data } = await db.from('products')
        .select('id, sku').eq('tenant_id', id).in('sku', skus);
      for (const p of (data ?? []) as any[]) {
        if (p.sku) idPorSku.set(String(p.sku), String(p.id));
      }
    }

    const nuevos = conSku.filter(r => !idPorSku.has(String(r.sku))).concat(sinSku);
    const existentes = conSku.filter(r => idPorSku.has(String(r.sku)));

    /**
     * Los que ya estaban se actualizan DE A 6 EN PARALELO.
     *
     * Cada actualización es un viaje a la base. En serie, un lote de 50 filas son
     * 50 viajes encadenados —varios segundos— y con miles de productos la
     * petición se pasaba del tiempo máximo del servidor. De a seis, el mismo
     * lote se resuelve en un puñado de turnos sin castigar a la base.
     */
    const CONCURRENCIA = 6;
    for (let i = 0; i < existentes.length; i += CONCURRENCIA) {
      const tanda = existentes.slice(i, i + CONCURRENCIA);
      const res = await Promise.all(tanda.map(row => {
        const { tenant_id: _t, sku: _s, ...patch } = row;
        /**
         * EL STOCK NO SE PISA AL ACTUALIZAR.
         *
         * El uso normal de esta importación es traer el archivo del proveedor
         * para actualizar precios. Si el archivo trae una columna de
         * existencias —y casi siempre trae alguna—, cada reimportación
         * sobrescribía el inventario real con el del Excel, sin dejar
         * registro de qué había antes. Para alguien que acaba de contar su
         * bodega, eso es perder el conteo sin enterarse.
         *
         * En los productos NUEVOS sí entra: ahí es la carga inicial. En los
         * que ya existen, la existencia se cambia con un ajuste, que pide el
         * motivo y deja historial.
         */
        if ('stock_quantity' in patch) {
          delete (patch as any).stock_quantity;
          stockOmitido += 1;
        }
        return db.from('products')
          .update(patch).eq('id', idPorSku.get(String(row.sku))!).eq('tenant_id', id);
      }));
      for (const r of res) {
        if (r.error) { errors++; firstError = firstError ?? r.error.message; } else updated++;
      }
    }

    // Los nuevos: por lote, y fila por fila solo si el lote falla, para que una
    // fila mala no se lleve puestas a las otras 199.
    for (let i = 0; i < nuevos.length; i += CHUNK) {
      const batch = nuevos.slice(i, i + CHUNK);
      const { error } = await db.from('products').insert(batch);
      if (!error) { created += batch.length; continue; }
      for (const row of batch) {
        const { error: e2 } = await db.from('products').insert(row);
        if (e2) { errors++; firstError = firstError ?? e2.message; } else created++;
      }
    }

    return ok(c, { created, updated, errors, error_detail: firstError, stock_omitido: stockOmitido });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /tenants/:id/fe-renew — renovar la bolsa de comprobantes FE (cuando el
// cliente paga). Reinicia fe_quota_start a HOY → el contador vuelve a 0 y el
// tenant recupera la cantidad incluida completa.
// POST /tenants/:id/reset-business — DESTRUCTIVO: deja el negocio "como nuevo"
// borrando TODOS los datos operativos (ventas, caja, CxC, compras, gastos, recibidos,
// clientes…) pero CONSERVANDO los PRODUCTOS y la configuración. Exige confirmar con
// el nombre exacto del negocio.
admin.post('/tenants/:id/reset-business', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const { id } = c.req.param();
    const body = await c.req.json().catch(() => ({} as any));
    const { data: t } = await db.from('tenants').select('name').eq('id', id).maybeSingle();
    if (!t) return fail(c, 'Negocio no encontrado', 404);
    if (String(body?.confirm ?? '').trim().toLowerCase() !== String((t as any).name ?? '').trim().toLowerCase()) {
      return fail(c, 'Confirmación incorrecta: escribí el nombre exacto del negocio.', 422);
    }

    const CHUNK = 200;
    // Borra los hijos por FK (sin ON DELETE CASCADE garantizado) primero, por id del padre.
    const delChildren = async (parent: string, child: string, fk: string) => {
      try {
        const { data: parents } = await db.from(parent).select('id').eq('tenant_id', id);
        const ids = (parents ?? []).map((p: any) => p.id);
        for (let i = 0; i < ids.length; i += CHUNK) {
          await db.from(child).delete().in(fk, ids.slice(i, i + CHUNK));
        }
      } catch (e: any) { console.warn(`[reset-business] ${child}:`, e?.message); }
    };

    await delChildren('invoices', 'invoice_items', 'invoice_id');
    await delChildren('purchases', 'purchase_items', 'purchase_id');
    await delChildren('cash_sessions', 'cash_movements', 'cash_session_id');

    // Tablas con tenant_id directo. Se CONSERVAN: products, categories, unit_types,
    // suppliers, settings, users (catálogo + configuración). Cada borrado es tolerante
    // a que la tabla no exista.
    const tables = [
      'accounts_receivable_payments', 'accounts_receivable',
      'invoices', 'cash_sessions',
      'purchases', 'stock_adjustments', 'expenses',
      'received_documents', 'proformas', 'customer_prices', 'customers',
    ];
    const deleted: Record<string, boolean> = {};
    for (const tbl of tables) {
      try { await db.from(tbl).delete().eq('tenant_id', id); deleted[tbl] = true; }
      catch (e: any) { deleted[tbl] = false; console.warn(`[reset-business] ${tbl}:`, e?.message); }
    }

    return ok(c, { ok: true, tenant: (t as any).name, deleted, kept: ['products', 'categories', 'unit_types', 'suppliers', 'settings', 'users'] });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /sync-customers — MIGRA los negocios del panel admin a la lista de CLIENTES
// del POS del propio admin (ColónClick), para poder facturarles la suscripción.
// Cada tenant (menos el propio) se vuelve un customer con los datos del emisor FE
// (cédula, nombre, correo, teléfono, dirección). Es IDEMPOTENTE: si el cliente ya
// existe (misma cédula, o mismo nombre cuando no hay cédula) se ACTUALIZA en vez de
// duplicarse. body opcional: { tenant_id } para migrar uno solo.
async function syncTenantsToCustomers(myTenant: string, onlyTenant: string | null) {
  {
    let q = db.from('tenants').select('id, name, owner_id');
    if (onlyTenant) q = q.eq('id', onlyTenant);
    const { data: tenants, error: tErr } = await q;
    if (tErr) throw new Error(tErr.message);
    const targets = (tenants ?? []).filter((t: any) => t.id !== myTenant);
    if (targets.length === 0) return { created: 0, updated: 0, total: 0, errors: [] as string[], incompletos: [] as any[] };

    const ids = targets.map((t: any) => t.id);

    // Datos de FE de cada negocio (cédula, nombre, correo, dirección…).
    const feByTenant: Record<string, any> = {};
    try {
      const { data: rows } = await db.from('settings')
        .select('tenant_id, config').eq('type', 'electronic-invoice').in('tenant_id', ids);
      for (const r of (rows ?? []) as any[]) feByTenant[r.tenant_id] = r.config ?? {};
    } catch (e: any) { console.warn('[sync-customers] fe config:', e?.message); }

    /**
     * Los datos GENERALES también cuentan.
     *
     * Antes la ficha del cliente se armaba SOLO con los datos de FE. El negocio
     * que no tiene facturación electrónica —o que todavía no la llenó— llegaba a
     * la lista de clientes con el puro nombre: sin cédula, sin teléfono y sin
     * dirección, y había que buscarlos a mano para poder facturarle. Esos datos
     * casi siempre están en Configuración → General, que es lo que el negocio
     * llena primero.
     */
    const genByTenant: Record<string, any> = {};
    try {
      const { data: rows } = await db.from('settings')
        .select('tenant_id, config').eq('type', 'general').in('tenant_id', ids);
      for (const r of (rows ?? []) as any[]) genByTenant[r.tenant_id] = r.config ?? {};
    } catch (e: any) { console.warn('[sync-customers] general config:', e?.message); }

    // Correo y teléfono del dueño, como último respaldo.
    const ownerById: Record<string, any> = {};
    try {
      const ownerIds = targets.map((t: any) => t.owner_id).filter(Boolean);
      if (ownerIds.length > 0) {
        const { data: us } = await db.from('users').select('id, email, phone').in('id', ownerIds);
        for (const u of (us ?? []) as any[]) ownerById[u.id] = u;
      }
    } catch (e: any) { console.warn('[sync-customers] owners:', e?.message); }

    // Clientes que ya tengo, indexados por cédula y por nombre (para no duplicar).
    // Paginado: con más de mil clientes el índice salía incompleto y se duplicaban.
    const existing: any[] = [];
    for (let desde = 0; ; desde += 1000) {
      const { data: page } = await db.from('customers')
        .select('id, name, identification').eq('tenant_id', myTenant).range(desde, desde + 999);
      existing.push(...(page ?? []));
      if ((page ?? []).length < 1000) break;
    }
    const byIdent: Record<string, string> = {};
    const byName:  Record<string, string> = {};
    for (const cu of existing) {
      const ident = String(cu.identification ?? '').replace(/\D/g, '');
      if (ident) byIdent[ident] = cu.id;
      const n = String(cu.name ?? '').trim().toLowerCase();
      if (n) byName[n] = cu.id;
    }

    const primero = (...valores: any[]) => {
      for (const v of valores) {
        const s = String(v ?? '').trim();
        if (s) return s;
      }
      return '';
    };

    let created = 0, updated = 0;
    const errors: string[] = [];
    /** Negocios que quedaron sin algún dato, para poder ir a completarlos. */
    const incompletos: Array<{ negocio: string; faltan: string[] }> = [];

    for (const t of targets as any[]) {
      // Una ACTIVIDAD hereda los datos de su negocio principal: los suyos están vacíos.
      const propia = feByTenant[t.id] ?? {};
      const fe: any = propia.fe_shared_from ? await configEfectiva(t.id, propia) : propia;
      const gen = genByTenant[t.id] ?? {};
      const owner = ownerById[t.owner_id] ?? {};

      const ident = primero(fe.emisor_identification, gen.ruc, gen.cedula).replace(/\D/g, '');
      const name  = primero(fe.emisor_name, gen.businessName, t.name);
      if (!name) continue;
      const tipoId = primero(fe.emisor_identification_type)
        || (ident ? (ident.length === 9 ? '01' : ident.length >= 10 ? '02' : null) : null);
      const direccion = primero(fe.emisor_address, gen.address);
      const payload: Record<string, any> = {
        tenant_id:           myTenant,
        name,
        commercial_name:     primero(fe.emisor_commercial_name, gen.businessName, t.name) || null,
        identification:      ident || null,
        identification_type: tipoId,
        email:               primero(fe.emisor_email, gen.email, owner.email) || null,
        // `notify_phone` es el número al que ya se le mandan los avisos: si está,
        // es un teléfono bueno del negocio.
        phone:               primero(fe.emisor_phone, fe.notify_phone, gen.phone, owner.phone) || null,
        address:             primero(direccion && gen.city ? `${direccion}, ${gen.city}` : direccion, gen.city) || null,
        province_code:       fe.emisor_province_code || null,
        canton_code:         fe.emisor_canton_code || null,
        district_code:       fe.emisor_district_code || null,
        economic_activity_code: fe.economic_activity_code || null,
        is_active:           true,
      };

      const faltan = [
        !payload.identification && 'cédula',
        !payload.email && 'correo',
        !payload.phone && 'teléfono',
        !payload.address && 'dirección',
      ].filter(Boolean) as string[];
      if (faltan.length) incompletos.push({ negocio: name, faltan });

      const existingId = (ident && byIdent[ident]) || byName[name.toLowerCase()] || null;
      try {
        if (existingId) {
          // No pisar con nulos lo que ya esté lleno.
          const patch = Object.fromEntries(Object.entries(payload).filter(([k, v]) => k !== 'tenant_id' && v != null));
          const { error } = await db.from('customers').update(patch).eq('id', existingId).eq('tenant_id', myTenant);
          if (error) throw new Error(error.message);
          updated++;
        } else {
          // Se guarda el id REAL del cliente recién creado: antes se anotaba el
          // texto «new» y, si otro negocio coincidía en nombre o cédula, el
          // siguiente guardado intentaba actualizar un id inexistente y fallaba.
          const { data: creado, error } = await db.from('customers').insert(payload).select('id').maybeSingle();
          if (error) throw new Error(error.message);
          created++;
          const nuevoId = (creado as any)?.id;
          if (nuevoId) {
            if (ident) byIdent[ident] = nuevoId;
            byName[name.toLowerCase()] = nuevoId;
          }
        }
      } catch (e: any) { errors.push(`${name}: ${e?.message}`); }
    }

    return { created, updated, total: targets.length, errors, incompletos };
  }
}

// GET /tenants/:id/hacienda-activities — consulta el PADRÓN público de Hacienda las
// actividades económicas REGISTRADAS para la cédula del emisor. Sirve para evitar el
// rechazo -407 ("El Código de la Actividad Económica del emisor … no se encuentra
// Registrado ante el Ministerio de Hacienda para este contribuyente").
// ?identificacion=<cédula> para consultar una distinta a la configurada.
admin.get('/tenants/:id/hacienda-activities', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const { id } = c.req.param();
    let ident = String(c.req.query('identificacion') ?? '').replace(/\D/g, '');
    let configured: string | null = null;
    if (!ident) {
      const { data: row } = await db.from('settings').select('config')
        .eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
      const cfg = (row?.config as any) ?? {};
      ident = String(cfg.emisor_identification ?? '').replace(/\D/g, '');
      configured = String(cfg.economic_activity_code ?? '').replace(/\D/g, '') || null;
    }
    if (!ident) return fail(c, 'El negocio no tiene cédula del emisor configurada', 422);

    const url = `https://api.hacienda.go.cr/fe/ae?identificacion=${ident}`;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (res.status === 404) return fail(c, `Hacienda no tiene registrada la cédula ${ident}`, 404);
    if (!res.ok) return fail(c, `Hacienda respondió ${res.status} al consultar la cédula ${ident}`, 502);
    const body: any = await res.json().catch(() => ({}));

    // Solo las ACTIVAS sirven para facturar; el resto se devuelven marcadas.
    const activities = (Array.isArray(body?.actividades) ? body.actividades : []).map((a: any) => ({
      codigo:      String(a?.codigo ?? '').trim(),
      descripcion: String(a?.descripcion ?? '').trim(),
      estado:      String(a?.estado ?? '').trim(),
      tipo:        String(a?.tipo ?? '').trim(),
      activa:      /^a/i.test(String(a?.estado ?? '')),   // "A" / "Activo"
    })).filter((a: any) => a.codigo);
    const activeCodes = activities.filter((a: any) => a.activa).map((a: any) => a.codigo);

    return ok(c, {
      identificacion: ident,
      nombre:      body?.nombre ?? null,
      situacion:   body?.situacion ?? null,
      activities,
      configured,
      // ¿La actividad configurada está registrada Y activa? Esto es exactamente lo
      // que valida Hacienda al emitir (-407).
      configured_valid: configured ? activeCodes.includes(configured) : null,
      suggestion: configured && !activeCodes.includes(configured) ? (activeCodes[0] ?? null) : null,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /alanube/duplicate-companies — negocios que comparten el MISMO company_id de
// Alanube. Eso NO debería pasar (una empresa por cuenta/token) y significa que un
// alta pisó la de otro emisor: el que quedó sin su empresa emite con la cédula ajena.
// GET /fe-wrong-emisor?tenant_id= — comprobantes cuya CLAVE de Hacienda NO
// corresponde a la cédula configurada del negocio. Pasa cuando dos tenants
// compartieron la misma empresa de Alanube: se emitió con la cédula del otro.
// La clave (50 díg) lleva la cédula del emisor rellenada a 12 dígitos en las
// posiciones 9..20 (506 + DDMMAA + cedula12 + consecutivo20 + situacion + seguridad8).
admin.get('/fe-wrong-emisor', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const tenantFilter = c.req.query('tenant_id') || null;

    // Cédula configurada por tenant.
    const { data: cfgRows } = await db.from('settings')
      .select('tenant_id, config').eq('type', 'electronic-invoice');
    const cedByTenant = new Map<string, string>();
    for (const r of (cfgRows ?? []) as any[]) {
      const ced = String(r.config?.emisor_identification ?? '').replace(/\D/g, '');
      if (ced) cedByTenant.set(r.tenant_id, ced);
    }
    const { data: tenants } = await db.from('tenants').select('id, name');
    const nameById = new Map<string, string>();
    for (const t of (tenants ?? []) as any[]) nameById.set(t.id, t.name);

    let q = db.from('invoices')
      .select('id, tenant_id, invoice_number, fe_clave, fe_status, document_type, total, issued_at, customer_name')
      .not('fe_clave', 'is', null)
      .order('issued_at', { ascending: false })
      .limit(2000);
    if (tenantFilter) q = q.eq('tenant_id', tenantFilter);
    const { data: invs, error } = await q;
    if (error) throw new Error(error.message);

    const wrong: any[] = [];
    for (const inv of (invs ?? []) as any[]) {
      const clave = String(inv.fe_clave ?? '').replace(/\D/g, '');
      if (clave.length !== 50) continue;              // ids de Alanube (aún sin clave real)
      const myCed = cedByTenant.get(inv.tenant_id);
      if (!myCed) continue;                            // sin cédula configurada: nada que comparar
      const claveCed = clave.slice(9, 21).replace(/^0+/, '');   // cédula del emisor en la clave
      if (claveCed === myCed.replace(/^0+/, '')) continue;      // coincide → está bien
      wrong.push({
        invoice_id: inv.id,
        tenant_id: inv.tenant_id,
        business: nameById.get(inv.tenant_id) ?? '—',
        invoice_number: inv.invoice_number,
        document_type: inv.document_type,
        fe_status: inv.fe_status,
        total: inv.total,
        issued_at: inv.issued_at,
        customer_name: inv.customer_name,
        clave: clave,
        cedula_en_clave: claveCed,
        cedula_configurada: myCed,
        // Qué hacer con cada una.
        accion: (inv.fe_status === 'rejected' || inv.fe_status === 'error')
          ? 'RE-EMITIR: Hacienda la rechazó, no existe legalmente. Corregí los datos y usá «Re-emitir».'
          : inv.fe_status === 'accepted'
            ? 'ANULAR CON NOTA DE CRÉDITO desde el emisor de la clave y volver a emitirla desde este negocio.'
            : 'EN PROCESO: esperá el estado final antes de tocarla.',
      });
    }

    const byStatus: Record<string, number> = {};
    for (const w of wrong) byStatus[String(w.fe_status ?? 'sent')] = (byStatus[String(w.fe_status ?? 'sent')] ?? 0) + 1;

    return ok(c, {
      total: wrong.length,
      por_estado: byStatus,
      invoices: wrong,
      note: wrong.length === 0
        ? 'Ninguna factura salió con una cédula distinta a la configurada.'
        : 'Las RECHAZADAS se re-emiten sin más. Las ACEPTADAS ya existen en Hacienda a nombre de la cédula de la clave: hay que anularlas con nota de crédito DESDE ESE emisor y volver a emitirlas desde este.',
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /fe-bulk-credit-notes — anula EN LOTE las facturas aceptadas que salieron
// con la cédula equivocada (empresa de Alanube compartida). Emite una nota de
// crédito por cada una.
//
// GUARD CLAVE: Hacienda exige que quien anula sea el MISMO emisor del documento
// referenciado. Por eso solo se procesan facturas cuya clave lleve la cédula que el
// tenant tiene configurada AHORA. Si ya reconfiguraste el negocio con otra cédula,
// hay que volver a poner la anterior (con su certificado) para poder anular.
//
// body: { tenant_id, invoice_ids?: string[], confirm: "ANULAR", reason?, dry_run? }
admin.post('/fe-bulk-credit-notes', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const body = await c.req.json().catch(() => ({} as any));
    const tenantId = String(body?.tenant_id ?? '').trim();
    if (!tenantId) return fail(c, 'Falta tenant_id', 422);
    const dryRun = body?.dry_run === true;
    const reason = String(body?.reason ?? 'Anulación: comprobante emitido con datos de emisor incorrectos').slice(0, 180);

    // La NC se emite con la configuración de FE de ESTE negocio, salvo que se
    // indique `emisor_tenant_id`: el negocio que HOY tiene configurada la cédula
    // con la que salieron esas facturas. Sirve cuando el negocio original ya se
    // reconfiguró con otra cédula y la anterior vive en otro tenant.
    const emisorTenantId = String(body?.emisor_tenant_id ?? '').trim() || tenantId;
    const { data: cfgRow } = await db.from('settings').select('config')
      .eq('tenant_id', emisorTenantId).eq('type', 'electronic-invoice').maybeSingle();
    const myCed = String((cfgRow as any)?.config?.emisor_identification ?? '').replace(/\D/g, '').replace(/^0+/, '');
    if (!myCed) return fail(c, `El negocio emisor (${emisorTenantId}) no tiene cédula del emisor configurada.`, 422);

    // Candidatas: aceptadas, con clave real, sin nota de crédito previa.
    let q = db.from('invoices')
      .select('id, invoice_number, fe_clave, fe_status, fe_nc_clave, total, issued_at, customer_name')
      .eq('tenant_id', tenantId).eq('fe_status', 'accepted')
      .not('fe_clave', 'is', null).limit(2000);
    if (Array.isArray(body?.invoice_ids) && body.invoice_ids.length) q = q.in('id', body.invoice_ids);
    const { data: invs, error } = await q;
    if (error) throw new Error(error.message);

    const eligible: any[] = [];
    const skipped: any[] = [];
    for (const inv of (invs ?? []) as any[]) {
      const clave = String(inv.fe_clave ?? '').replace(/\D/g, '');
      const base = { invoice_id: inv.id, invoice_number: inv.invoice_number, total: inv.total, customer_name: inv.customer_name };
      if (clave.length !== 50) { skipped.push({ ...base, motivo: 'Sin clave de Hacienda válida (50 díg).' }); continue; }
      if (inv.fe_nc_clave)     { skipped.push({ ...base, motivo: 'Ya tiene nota de crédito.' }); continue; }
      const claveCed = clave.slice(9, 21).replace(/^0+/, '');
      if (claveCed !== myCed) {
        skipped.push({ ...base, motivo: `La clave es del emisor ${claveCed}, pero el emisor usado para anular está configurado como ${myCed}. `
          + 'Hacienda solo acepta la anulación desde el emisor original: pasá en emisor_tenant_id el negocio que hoy tiene la cédula '
          + `${claveCed} (con su certificado y su cuenta de Alanube), o reconfigurala temporalmente acá.` });
        continue;
      }
      eligible.push({ ...base, clave });
    }

    // dry_run o sin confirmar: se devuelve la previsualización SIN emitir nada.
    if (dryRun || String(body?.confirm ?? '') !== 'ANULAR') {
      return ok(c, {
        dry_run: true,
        emisor_tenant_id: emisorTenantId,
        cedula_configurada: myCed,
        elegibles: eligible.length, omitidas: skipped.length,
        total_a_anular: eligible.reduce((s, e) => s + Number(e.total ?? 0), 0),
        eligible, skipped,
        note: 'Nada se emitió. Para ejecutar, repetí el llamado con confirm: "ANULAR". '
          + 'Si las facturas salieron con una cédula que hoy está configurada en OTRO negocio, '
          + 'pasá su id en emisor_tenant_id para emitir las NC desde ahí.',
      });
    }

    const results: any[] = [];
    for (const e of eligible) {
      try {
        // OJO: la NC se emite con la config del emisor, pero la factura vive en el
        // tenant original. Si son distintos, se emite temporalmente "como" el emisor.
        const res: any = await emitCreditNoteCore(c, emisorTenantId, e.invoice_id, reason);
        // emitCreditNoteCore devuelve una Response de Hono: leemos su cuerpo.
        const parsed = await res.clone().json().catch(() => null);
        const okRes = !!parsed?.data && !parsed?.error;
        results.push({ ...e, ok: okRes, nc_clave: parsed?.data?.nc_clave ?? null, error: parsed?.error ?? null });
      } catch (err: any) {
        results.push({ ...e, ok: false, error: err?.message ?? 'Error desconocido' });
      }
    }

    const okCount = results.filter(r => r.ok).length;
    return ok(c, {
      dry_run: false,
      anuladas: okCount,
      fallidas: results.length - okCount,
      omitidas: skipped.length,
      results, skipped,
      note: 'Las notas de crédito quedan en estado "sent" hasta que Hacienda las resuelva. '
        + 'Revisá la bitácora FE en unos minutos y volvé a emitir esas ventas desde el emisor correcto.',
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /fe-bulk-reemit — vuelve a emitir EN LOTE, ya con la configuración correcta
// del negocio (cédula, certificado, cuenta de Alanube, actividad económica).
// Toma consecutivo NUEVO: en Hacienda un número ya transmitido queda quemado.
//
// Solo son elegibles las que NO están vivas en Hacienda:
//   · rechazadas / con error  → nunca existieron legalmente
//   · anuladas con nota de crédito → ya se dieron de baja
// Una factura ACEPTADA y SIN nota de crédito se OMITE: re-emitirla duplicaría la
// venta ante Hacienda (quedarían dos comprobantes válidos por la misma operación).
//
// body: { tenant_id, invoice_ids?: string[], confirm: "EMITIR", dry_run? }
admin.post('/fe-bulk-reemit', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const body = await c.req.json().catch(() => ({} as any));
    const tenantId = String(body?.tenant_id ?? '').trim();
    if (!tenantId) return fail(c, 'Falta tenant_id', 422);
    const dryRun = body?.dry_run === true;

    const { data: cfgRow } = await db.from('settings').select('config')
      .eq('tenant_id', tenantId).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: any = (cfgRow as any)?.config ?? {};
    const myCed = String(cfg.emisor_identification ?? '').replace(/\D/g, '').replace(/^0+/, '');
    if (!myCed) return fail(c, 'El negocio no tiene cédula del emisor configurada.', 422);
    if (!cfg.enabled) return fail(c, 'La facturación electrónica no está activada para este negocio.', 409);

    let q = db.from('invoices')
      .select('id, invoice_number, fe_clave, fe_status, fe_nc_clave, fe_nc_status, total, issued_at, customer_name, document_type, notes, status')
      .eq('tenant_id', tenantId).limit(2000);
    if (Array.isArray(body?.invoice_ids) && body.invoice_ids.length) q = q.in('id', body.invoice_ids);
    else q = q.not('fe_status', 'is', null);
    const { data: invs, error } = await q;
    if (error) throw new Error(error.message);

    const eligible: any[] = [];
    const skipped: any[] = [];
    for (const inv of (invs ?? []) as any[]) {
      const base = {
        invoice_id: inv.id, invoice_number: inv.invoice_number,
        total: inv.total, customer_name: inv.customer_name, fe_status: inv.fe_status,
      };
      if (inv.status === 'cancelled') { skipped.push({ ...base, motivo: 'La venta está anulada en el sistema.' }); continue; }
      const rechazada = inv.fe_status === 'rejected' || inv.fe_status === 'error';
      const anulada = !!inv.fe_nc_clave;
      if (!rechazada && !anulada) {
        skipped.push({ ...base, motivo: inv.fe_status === 'accepted'
          ? 'ACEPTADA y sin nota de crédito: primero anulala (fe-bulk-credit-notes). Re-emitirla ahora duplicaría la venta ante Hacienda.'
          : 'En proceso: esperá el estado final de Hacienda.' });
        continue;
      }
      eligible.push({ ...base, clave_anterior: inv.fe_clave ?? null, nc_clave: inv.fe_nc_clave ?? null, notes: inv.notes ?? null });
    }

    if (dryRun || String(body?.confirm ?? '') !== 'EMITIR') {
      return ok(c, {
        dry_run: true,
        cedula_configurada: myCed,
        elegibles: eligible.length, omitidas: skipped.length,
        total_a_emitir: eligible.reduce((s, e) => s + Number(e.total ?? 0), 0),
        eligible, skipped,
        note: 'Nada se emitió. Para ejecutar, repetí el llamado con confirm: "EMITIR". '
          + 'Cada factura toma un consecutivo NUEVO y sale con la configuración actual del negocio.',
      });
    }

    const results: any[] = [];
    for (const e of eligible) {
      try {
        // Antes de limpiar el estado FE, dejamos RASTRO de lo anterior en las notas:
        // sin esto se perdería a qué clave/NC correspondía esta venta.
        const trail = `[Re-emitida ${new Date().toISOString().slice(0, 10)}]`
          + (e.clave_anterior ? ` Clave anterior: ${e.clave_anterior}.` : '')
          + (e.nc_clave ? ` Anulada con NC: ${e.nc_clave}.` : ' (rechazada, sin efecto fiscal).');
        const notes = [e.notes, trail].filter(Boolean).join(' ').slice(0, 1000);
        // La nota de crédito anterior pertenece a la clave vieja: el comprobante
        // nuevo nace sin NC.
        await db.from('invoices').update({ notes, fe_nc_clave: null, fe_nc_status: null })
          .eq('id', e.invoice_id).eq('tenant_id', tenantId);

        const res: any = await emitInvoiceCore(c, tenantId, e.invoice_id, { renumber: true });
        const parsed = await res.clone().json().catch(() => null);
        const okRes = !!parsed?.data && !parsed?.error;
        results.push({
          ...e, ok: okRes,
          nueva_clave: parsed?.data?.clave ?? parsed?.data?.fe_clave ?? null,
          nuevo_numero: parsed?.data?.invoice_number ?? null,
          error: parsed?.error ?? null,
        });
      } catch (err: any) {
        results.push({ ...e, ok: false, error: err?.message ?? 'Error desconocido' });
      }
    }

    const okCount = results.filter(r => r.ok).length;
    return ok(c, {
      dry_run: false,
      emitidas: okCount,
      fallidas: results.length - okCount,
      omitidas: skipped.length,
      results, skipped,
      note: 'Quedan en estado "sent" hasta que Hacienda las resuelva; revisá la bitácora FE en unos minutos. '
        + 'La clave anterior y la nota de crédito quedaron registradas en las notas de cada factura.',
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.get('/alanube/duplicate-companies', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const { data: rows } = await db.from('settings')
      .select('tenant_id, config').eq('type', 'electronic-invoice');
    const { data: tenants } = await db.from('tenants').select('id, name');
    const nameById = new Map<string, string>();
    for (const t of (tenants ?? []) as any[]) nameById.set(t.id, t.name);

    // Un registro por (ambiente, company_id).
    const byCompany = new Map<string, any[]>();
    for (const r of (rows ?? []) as any[]) {
      const cfg = r.config ?? {};
      for (const [env, cid] of [
        ['production', cfg.alanube_company_id_production],
        ['sandbox', cfg.alanube_company_id_sandbox],
        ['legacy', cfg.alanube_company_id],
      ] as const) {
        if (!cid) continue;
        const key = `${env}:${cid}`;
        const entry = {
          tenant_id: r.tenant_id,
          business: nameById.get(r.tenant_id) ?? '—',
          env,
          company_id: String(cid),
          cedula: String(cfg.emisor_identification ?? '').replace(/\D/g, '') || null,
          emisor: cfg.emisor_name ?? null,
        };
        byCompany.set(key, [...(byCompany.get(key) ?? []), entry]);
      }
    }

    const duplicates = [...byCompany.entries()]
      .filter(([, list]) => list.length > 1)
      .map(([key, list]) => ({
        company_id: key.split(':').slice(1).join(':'),
        env: key.split(':')[0],
        count: list.length,
        // Cédulas DISTINTAS bajo el mismo id = el caso grave.
        distinct_cedulas: [...new Set(list.map(x => x.cedula).filter(Boolean))],
        tenants: list,
      }));

    return ok(c, {
      duplicates,
      total_conflicts: duplicates.length,
      note: duplicates.length
        ? 'Cada company_id repetido con cédulas distintas es un conflicto: uno de los negocios está emitiendo con la empresa del otro. Cada uno necesita su propia cuenta/token de Alanube.'
        : 'Sin company_id repetidos.',
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /accountants?tenant_id= — contadores del sistema y si llevan ESE negocio.
// Sirve para el modal «Contadores» del panel: una sola llamada trae la lista y el
// estado de cada uno, sin tener que cruzar nada del lado del cliente.
admin.get('/accountants', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const tenantId = c.req.query('tenant_id') || null;
    // Se listan los usuarios con rol contador; si no hay ninguno todavía, se
    // devuelven todos los del negocio para poder elegir a quién ascender.
    let { data: users } = await db.from('users')
      .select('id, email, full_name, role, tenant_id').eq('role', 'contador').limit(500);
    if (!users || users.length === 0) {
      const r = await db.from('users').select('id, email, full_name, role, tenant_id').limit(500);
      users = r.data ?? [];
    }
    const ids = (users ?? []).map((u: any) => u.id);

    // Cuántos negocios lleva cada uno + si lleva el que se está viendo.
    const byUser: Record<string, string[]> = {};
    if (ids.length > 0) {
      const { data: links } = await db.from('user_tenants')
        .select('user_id, tenant_id').in('user_id', ids);
      for (const l of (links ?? []) as any[]) {
        byUser[l.user_id] = [...(byUser[l.user_id] ?? []), l.tenant_id];
      }
    }

    const out = (users ?? []).map((u: any) => ({
      id: u.id,
      email: u.email,
      full_name: u.full_name,
      role: u.role,
      clients: (byUser[u.id] ?? []).length,
      assigned: tenantId ? (byUser[u.id] ?? []).includes(tenantId) : false,
    })).sort((a: any, b: any) =>
      Number(b.assigned) - Number(a.assigned)
      || (b.role === 'contador' ? 1 : 0) - (a.role === 'contador' ? 1 : 0)
      || String(a.full_name ?? a.email).localeCompare(String(b.full_name ?? b.email)));
    return ok(c, out);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /tenants/:id/accountants — da o quita acceso de un contador a ESTE negocio.
// Escribe en `user_tenants`, igual que el acceso a una sucursal.
// body: { accountant_id, assigned: boolean, make_role?: boolean }
admin.post('/tenants/:id/accountants', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const tenantId = c.req.param('id');
    const body = await c.req.json().catch(() => ({} as any));
    const userId = String(body?.accountant_id ?? '').trim();
    if (!userId) return fail(c, 'Falta accountant_id', 422);

    if (body?.assigned) {
      const { error } = await db.from('user_tenants').upsert({
        user_id: userId, tenant_id: tenantId, role: 'staff', is_default: false,
      }, { onConflict: 'user_id,tenant_id' });
      if (error) throw new Error(error.message);
      // Si se pidió, se le pone el rol contador para que vea el portal.
      if (body?.make_role) {
        try { await db.from('users').update({ role: 'contador' }).eq('id', userId); }
        catch (e: any) { console.warn('[accountants] rol:', e?.message); }
      }
    } else {
      // No se quita el acceso a su PROPIO negocio: lo dejaría fuera de su cuenta.
      const { data: u } = await db.from('users').select('tenant_id').eq('id', userId).maybeSingle();
      if ((u as any)?.tenant_id === tenantId) {
        return fail(c, 'Ese es el negocio principal del usuario: no se le puede quitar el acceso.', 409);
      }
      const { error } = await db.from('user_tenants').delete()
        .eq('user_id', userId).eq('tenant_id', tenantId);
      if (error) throw new Error(error.message);
    }
    return ok(c, { ok: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.post('/sync-customers', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const body = await c.req.json().catch(() => ({} as any));
    const r = await syncTenantsToCustomers(c.get('tenantId'), body?.tenant_id ? String(body.tenant_id) : null);
    return ok(c, r);
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.post('/tenants/:id/fe-renew', async (c) => {
  try {
    // La bolsa es de la razón social: renovar desde una sucursal o una actividad
    // renueva la bolsa compartida, que vive en el titular.
    const { titular: id } = await razonSocialDe(c.req.param('id'));

    // Lo que SOBRA de la bolsa vigente se arrastra a la nueva. Son comprobantes
    // ya pagados: hacerlos caducar al renovar sería cobrar dos veces por lo
    // mismo. Se mide ANTES de reiniciar, que es cuando el dato todavía existe.
    let carryover = 0;
    try {
      const q: any = await computeFeQuota(id);
      // Solo si la bolsa es limitada y quedó saldo. En sobregiro no se arrastra
      // una deuda: el excedente ya se factura aparte, y meterlo en la bolsa nueva
      // castigaría dos veces por el mismo consumo.
      if (Number(q?.included) > 0 && Number(q?.available) > 0) {
        carryover = Math.floor(Number(q.available));
      }
    } catch (e: any) {
      console.warn('[fe-renew] no se pudo calcular el arrastre:', e?.message);
    }

    const { data: row } = await db.from('settings')
      .select('config').eq('tenant_id', id).eq('type', 'electronic-invoice').maybeSingle();
    const cfg = {
      ...((row as any)?.config ?? {}),
      fe_quota_start: new Date().toISOString(),
      // Reemplaza, no suma: el arrastre anterior ya estaba contado dentro del
      // `available` que se acaba de medir. Sumarlo lo duplicaría en cada renovación.
      fe_quota_carryover: carryover,
    };
    await db.from('settings').upsert({
      tenant_id: id, type: 'electronic-invoice', config: cfg,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,type' });
    return ok(c, { ok: true, fe_quota_start: cfg.fe_quota_start, carryover });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── Usuarios por empresa (super-admin) ─────────────────────────────────────────
const VALID_ROLES = [
  'admin', 'gerente', 'asistente_1', 'asistente_2', 'asistente_3',
  'cocinero', 'mesero', 'cajero', 'almacenero', 'contador', 'repartidor',
] as const;

// GET /tenants/:id/users — lista de usuarios de una empresa.
admin.get('/tenants/:id/users', async (c) => {
  try {
    const { id } = c.req.param();
    const cols = 'id, full_name, email, role, phone, ticket_alias, created_at';

    const { data, error } = await db.from('users')
      .select(cols).eq('tenant_id', id).order('full_name');
    if (error) throw new Error(error.message);
    const lista = [...((data as any[]) ?? [])];

    /**
     * El DUEÑO también va en la lista.
     *
     * Su ficha suele tener el negocio vacío —el vínculo va por
     * `tenants.owner_id`— así que filtrando por negocio no salía. Resultado: la
     * persona más importante del negocio no aparecía en «Usuarios de la
     * empresa», y no había forma de corregirle el correo, el nombre ni el rol
     * desde el panel.
     */
    try {
      const { data: t } = await db.from('tenants')
        .select('owner_id').eq('id', id).maybeSingle();
      const ownerId = (t as any)?.owner_id;
      if (ownerId && !lista.some(u => u.id === ownerId)) {
        const { data: dueño } = await db.from('users')
          .select(cols).eq('id', ownerId).maybeSingle();
        // Se marca para que la pantalla lo distinga: al dueño no se le puede
        // quitar el acceso ni borrarlo como a un empleado.
        if (dueño) lista.unshift({ ...(dueño as any), is_owner: true });
      }
    } catch (e: any) { console.warn('[admin users] dueño:', e?.message); }

    return ok(c, lista);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * PATCH /tenants/:id — cambia el nombre del negocio.
 *
 * El nombre se escribe al crear la cuenta, muchas veces a las apuradas o con un
 * error de dedo, y después aparece en el tiquete, en la factura, en el menú y en
 * los correos al cliente. Hasta ahora no había forma de corregirlo sin tocar la
 * base a mano.
 *
 * OJO: el nombre COMERCIAL que sale en el comprobante electrónico es otro campo
 * —vive en Datos de FE— porque ante Hacienda vale la razón social inscrita, no
 * como le decimos al negocio en el panel.
 */
admin.patch('/tenants/:id', async (c) => {
  try {
    const { id } = c.req.param();
    const b = await c.req.json().catch(() => ({} as any));
    const nombre = String(b?.name ?? '').trim();
    if (nombre.length < 2) return fail(c, 'El nombre necesita al menos 2 letras', 422);
    if (nombre.length > 120) return fail(c, 'El nombre es demasiado largo', 422);

    const { data, error } = await db.from('tenants')
      .update({ name: nombre, updated_at: new Date().toISOString() })
      .eq('id', id).select('id, name').maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return fail(c, 'Negocio no encontrado', 404);

    forgetCachedTenant(id);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * DELETE /tenants/:id/users/:uid — saca a una persona de UN negocio.
 *
 * ── Lo que NO hace, a propósito ────────────────────────────────────────────
 * No borra la cuenta de la persona. El mismo usuario puede estar en varios
 * negocios —el vendedor que armó tres demos, el contador que atiende a cinco
 * clientes— y borrarlo lo dejaría sin acceso a todos de una. Acá se corta el
 * vínculo con ESTE negocio y nada más.
 *
 * La cuenta se borra de verdad solo si no le queda ningún otro negocio: si no,
 * quedaría un usuario que puede iniciar sesión y no llega a ninguna parte.
 */
admin.delete('/tenants/:id/users/:uid', async (c) => {
  try {
    const { id, uid } = c.req.param();

    const { data: t } = await db.from('tenants')
      .select('id, owner_id').eq('id', id).maybeSingle();
    if (!t) return fail(c, 'Negocio no encontrado', 404);

    // El dueño no se puede quitar: dejaría el negocio sin responsable.
    if ((t as any).owner_id === uid) {
      return fail(c, 'Es el dueño del negocio. Pasá la propiedad a otra persona antes de quitarlo.', 409);
    }

    await db.from('user_tenants').delete().eq('user_id', uid).eq('tenant_id', id);

    const { data: otros } = await db.from('user_tenants')
      .select('tenant_id').eq('user_id', uid).limit(1);
    const { data: propios } = await db.from('tenants')
      .select('id').eq('owner_id', uid).limit(1);
    const leQuedaAlgo = (otros ?? []).length > 0 || (propios ?? []).length > 0;

    if (leQuedaAlgo) {
      // Si su ficha apuntaba a este negocio, se la mueve al que le quede.
      const { data: u } = await db.from('users').select('tenant_id').eq('id', uid).maybeSingle();
      if ((u as any)?.tenant_id === id) {
        const destino = (otros ?? [])[0]?.tenant_id ?? (propios ?? [])[0]?.id ?? null;
        await db.from('users').update({ tenant_id: destino }).eq('id', uid);
      }
      forgetCachedUser(uid);
      return ok(c, { ok: true, cuenta_borrada: false,
        aviso: 'Se le quitó el acceso a este negocio. Su cuenta sigue activa porque tiene otros.' });
    }

    await db.from('users').delete().eq('id', uid);
    try { await db.auth.admin.deleteUser(uid); } catch (e: any) {
      console.warn('[admin users] no se pudo borrar del sistema de acceso:', e?.message);
    }
    forgetCachedUser(uid);
    return ok(c, { ok: true, cuenta_borrada: true,
      aviso: 'No tenía otros negocios, así que se borró la cuenta completa.' });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /tenants/:id/transfer-owner — pasa el negocio a otro usuario.
 *
 * ── Para qué ───────────────────────────────────────────────────────────────
 * El negocio suele crearlo quien lo vende, con su propio usuario. Cuando se
 * entrega al cliente hay que pasarle la propiedad — y hasta ahora la única
 * salida era cambiarle el correo a ese usuario, que es peligroso: **ese mismo
 * usuario puede ser dueño de otros negocios**, y cambiarle el correo se los
 * cambia todos de una.
 *
 * Acá se traspasa el NEGOCIO, no la identidad de nadie: el vendedor conserva su
 * cuenta y sus otros clientes; el cliente recibe este negocio.
 *
 * body: { user_id }  — el usuario que queda como dueño.
 */
admin.post('/tenants/:id/transfer-owner', async (c) => {
  try {
    const { id } = c.req.param();
    const b = await c.req.json().catch(() => ({} as any));
    const nuevoId = String(b?.user_id ?? '').trim();
    if (!nuevoId) return fail(c, 'Indicá el usuario que queda como dueño', 422);

    const { data: t } = await db.from('tenants')
      .select('id, name, owner_id').eq('id', id).maybeSingle();
    if (!t) return fail(c, 'Negocio no encontrado', 404);
    if ((t as any).owner_id === nuevoId) return fail(c, 'Ese usuario ya es el dueño', 409);

    const { data: nuevo } = await db.from('users')
      .select('id, email, full_name, tenant_id').eq('id', nuevoId).maybeSingle();
    if (!nuevo) return fail(c, 'Ese usuario no existe', 404);

    // Tiene que ser de ESTE negocio: pasarle un negocio a alguien de otro le
    // daría acceso a datos que no le corresponden.
    if ((nuevo as any).tenant_id && (nuevo as any).tenant_id !== id) {
      return fail(c, 'Ese usuario pertenece a otro negocio.', 409);
    }

    const { error } = await db.from('tenants')
      .update({ owner_id: nuevoId, updated_at: new Date().toISOString() }).eq('id', id);
    if (error) throw new Error(error.message);

    // El nuevo dueño queda con rol de dueño y con el negocio en su ficha.
    await db.from('users')
      .update({ role: 'owner', tenant_id: id, updated_at: new Date().toISOString() })
      .eq('id', nuevoId);
    forgetCachedUser(nuevoId);

    /**
     * Al anterior NO se le quita nada automáticamente.
     *
     * Puede seguir necesitando entrar para acompañar al cliente los primeros
     * días. Quitarle el acceso sin avisar es la clase de decisión que el sistema
     * no debe tomar sola: se informa quién era y que hay que decidirlo.
     */
    forgetCachedTenant(id);
    return ok(c, {
      ok: true,
      negocio: (t as any).name,
      nuevo_dueño: (nuevo as any).email,
      anterior_dueño_id: (t as any).owner_id,
      aviso: 'El dueño anterior conserva su usuario y su acceso. Si ya no debe entrar, quitalo desde Usuarios.',
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /tenants/:id/users — crear un usuario en una empresa (bypass de acceso: es super-admin).
admin.post('/tenants/:id/users', async (c) => {
  try {
    const { id } = c.req.param();
    const body = await c.req.json();
    const email = String(body?.email ?? '').trim();
    const password = String(body?.password ?? '');
    const full_name = String(body?.full_name ?? '').trim();
    const role = String(body?.role ?? 'cajero');
    const phone = body?.phone ? String(body.phone) : null;
    const ticket_alias = body?.ticket_alias ? String(body.ticket_alias).slice(0, 60) : null;
    if (!email || !full_name) return fail(c, 'Faltan email/usuario o nombre', 422);
    if (password.length < 6) return fail(c, 'La contraseña debe tener al menos 6 caracteres', 422);
    if (!(VALID_ROLES as readonly string[]).includes(role)) return fail(c, 'Rol inválido', 422);

    const emailLc = email.toLowerCase();
    const { data: dup } = await db.from('users').select('id').ilike('email', emailLc).maybeSingle();
    if (dup) {
      const display = emailLc.endsWith('@nexoerp.local') ? emailLc.replace('@nexoerp.local', '') : emailLc;
      return fail(c, `Ya existe un usuario con el nombre "${display}".`, 409);
    }

    const { data: authData, error: authError } = await db.auth.admin.createUser({
      email, password, email_confirm: true,
    });
    if (authError) throw new Error(authError.message);
    if (!authData.user) throw new Error('No se pudo crear el usuario');

    const { data: userData, error: userError } = await db.from('users')
      .insert({ id: authData.user.id, email, full_name, role, phone, ticket_alias, tenant_id: id })
      .select('id, full_name, email, role, phone, ticket_alias, created_at')
      .single();
    if (userError) {
      await db.auth.admin.deleteUser(authData.user.id);
      throw new Error(userError.message);
    }
    await db.from('user_tenants').upsert({
      user_id: authData.user.id, tenant_id: id, role: 'staff', is_default: true,
    }, { onConflict: 'user_id,tenant_id' });

    return ok(c, userData, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PATCH /tenants/:id/users/:uid — ajustar nombre/rol/alias de un usuario de la empresa.
admin.patch('/tenants/:id/users/:uid', async (c) => {
  try {
    const { id, uid } = c.req.param();
    const body = await c.req.json();
    const patch: Record<string, any> = {};
    if (body.full_name !== undefined) patch.full_name = String(body.full_name).trim();
    if (body.role !== undefined) {
      if (!(VALID_ROLES as readonly string[]).includes(String(body.role))) return fail(c, 'Rol inválido', 422);
      patch.role = body.role;
    }
    if (body.phone !== undefined) patch.phone = body.phone || null;
    if (body.ticket_alias !== undefined) patch.ticket_alias = body.ticket_alias ? String(body.ticket_alias).slice(0, 60) : null;

    /**
     * CORREO: es la llave de entrada, no un dato de contacto.
     *
     * Se cambia primero en el sistema de acceso —el que decide si la persona
     * puede entrar— y solo si eso funciona se toca la ficha. Al revés, la ficha
     * mostraría un correo con el que nadie puede iniciar sesión, que es peor que
     * no haber cambiado nada.
     */
    if (body.email !== undefined) {
      const bruto = String(body.email ?? '').trim().toLowerCase();
      if (!bruto) return fail(c, 'Escribí el correo o el nombre de usuario', 422);

      /**
       * Se comprueba que el usuario EXISTA en este negocio antes de tocar nada.
       *
       * Sin esto, el correo se cambiaba primero en el sistema de acceso y recién
       * después fallaba la actualización de la ficha —porque la fila no estaba—
       * dejando a la persona con un correo de ingreso que su ficha desconoce. Es
       * exactamente el estado a medias que hay que evitar.
       */
      const { data: existe } = await db.from('users')
        .select('id, tenant_id').eq('id', uid).maybeSingle();
      if (!existe) return fail(c, 'Ese usuario no existe.', 404);
      if ((existe as any).tenant_id && (existe as any).tenant_id !== id) {
        return fail(c, 'Ese usuario pertenece a otro negocio.', 409);
      }
      // Dueño del negocio: su ficha suele tener el negocio VACÍO, porque el
      // vínculo va por `tenants.owner_id`. Filtrar por negocio no lo encontraba
      // y la actualización no calzaba con ninguna fila.
      if (!(existe as any).tenant_id) {
        const { data: dueño } = await db.from('tenants')
          .select('id').eq('id', id).eq('owner_id', uid).maybeSingle();
        if (!dueño) return fail(c, 'Ese usuario no pertenece a este negocio.', 409);
      }
      // Sin arroba se asume nombre de usuario, igual que al crearlo.
      const email = bruto.includes('@') ? bruto : `${bruto}@nexoerp.local`;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(c, 'Ese correo no es válido', 422);

      const { data: ocupado } = await db.from('users')
        .select('id').eq('email', email).neq('id', uid).maybeSingle();
      if (ocupado) return fail(c, 'Ya hay otro usuario con ese correo', 409);

      const { error: authErr } = await db.auth.admin.updateUserById(uid, { email, email_confirm: true });
      if (authErr) {
        return fail(c, /already|registrado|exists/i.test(authErr.message)
          ? 'Ese correo ya está registrado en el sistema'
          : authErr.message, 409);
      }
      patch.email = email;
      forgetCachedUser(uid);
    }

    // `maybeSingle` y no `single`: si no calza ninguna fila hay que poder decir
    // QUÉ pasó, no reventar con «Cannot coerce the result to a single JSON object».
    /**
     * El filtro por negocio se aplica SOLO si la ficha lo tiene.
     *
     * La pertenencia ya se verificó arriba (por `tenant_id` o por ser el dueño),
     * así que exigirlo otra vez acá dejaba fuera justamente al dueño —cuya ficha
     * no lleva negocio— y la actualización no tocaba ninguna fila.
     */
    const { data: fichaActual } = await db.from('users')
      .select('tenant_id').eq('id', uid).maybeSingle();

    let q = db.from('users').update(patch).eq('id', uid);
    if ((fichaActual as any)?.tenant_id) q = q.eq('tenant_id', id);

    const { data, error } = await q
      .select('id, full_name, email, role, phone, ticket_alias, created_at').maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      return fail(c,
        'No se actualizó la ficha del usuario: no aparece dentro de este negocio. '
        + (patch.email ? 'OJO: el correo de ingreso SÍ se cambió, así que ahora entra con el nuevo.' : ''),
        409);
    }
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /tenants/:id/fe-import — trae de Alanube un comprobante que NO está en la
 * base y lo registra.
 *
 * ── Cuándo hace falta ──────────────────────────────────────────────────────
 * Un comprobante puede existir en Hacienda y no acá: se emitió desde otra vía,
 * o la emisión salió bien pero la respuesta se perdió antes de guardarse. Esa
 * venta queda fuera de los reportes, del cierre y de la declaración, y nadie se
 * entera hasta que el contador cuadra y no le da.
 *
 * Esto lo rescata: se le pasa la CLAVE, se busca en Alanube y se crea la factura
 * con lo que Alanube tiene. Queda marcada como importada para que se sepa que no
 * nació de una venta del punto de venta.
 *
 * body: { clave, doc_id?, cash_session_id? }
 * `doc_id` es el id de Alanube; si no se manda, se intenta con la clave.
 */
admin.post('/tenants/:id/fe-import', async (c) => {
  try {
    const { id: tenantId } = c.req.param();
    const b = await c.req.json().catch(() => ({} as any));
    const clave = String(b?.clave ?? '').replace(/\D/g, '');

    /**
     * Sin clave = factura CORRIENTE cargada a mano.
     *
     * No todo lo que falta es electrónico: una venta anotada en un talonario, un
     * tiquete de un sistema viejo, una venta que se hizo fuera del sistema. Esas
     * no tienen clave de Hacienda y nunca la van a tener, pero forman parte de
     * los ingresos del negocio y tienen que aparecer en los reportes.
     *
     * Exigir la clave dejaba fuera justamente a las más simples de recuperar.
     */
    const esCorriente = b?.manual === true && !clave;
    if (!esCorriente && clave.length !== 50) {
      return fail(c, 'La clave debe tener 50 dígitos. Si es una factura corriente (sin comprobante '
        + 'electrónico), marcá «Cargarla a mano» y dejá la clave vacía.', 422);
    }

    /**
     * Si ya está, se COMPLETA en vez de rechazar.
     *
     * Una importación anterior pudo haber quedado a medias —sin las líneas,
     * porque no se logró bajar el XML—. Rechazarla sin más obligaba a borrar la
     * factura para volver a traerla… y borrar una factura emitida es justamente
     * lo que la base ahora impide, con razón. Así que acá se rellena lo que
     * falte y no se toca lo que ya está bien.
     */
    const { data: yaEsta } = clave
      ? await db.from('invoices')
        .select('id, invoice_number').eq('tenant_id', tenantId).eq('fe_clave', clave).maybeSingle()
      : { data: null };

    const cfg0 = await loadFEConfig(tenantId);
    // El tipo va en la clave (posiciones 30-31) y lo usan las dos vías: la carga
    // a mano y la que baja el documento de Alanube.
    const tipo = clave ? clave.slice(29, 31) : '';

    let completarId: string | null = null;
    if (yaEsta) {
      const { count } = await db.from('invoice_items')
        .select('id', { count: 'exact', head: true }).eq('invoice_id', (yaEsta as any).id);
      if ((count ?? 0) > 0) {
        return fail(c, `Esa factura ya está registrada y completa (${(yaEsta as any).invoice_number}).`, 409);
      }
      completarId = (yaEsta as any).id;
    }

    /**
     * Carga A MANO: cuando el comprobante no está en Alanube.
     *
     * Pasa con lo emitido desde el ATV o desde otro sistema: existe en Hacienda,
     * el negocio lo tiene en papel, pero no hay de dónde bajarlo. Sin esta vía,
     * esas ventas quedaban afuera de los reportes para siempre.
     *
     * Se exige el monto porque no hay nada de dónde deducirlo, y queda marcada
     * como cargada a mano: quien la mire después tiene que saber que sus datos
     * los escribió una persona, no el comprobante.
     */
    if (b?.manual === true) {
      const totalManual = Number(b?.total ?? 0);
      if (!(totalManual > 0)) return fail(c, 'Poné el monto total de la factura', 422);

      const ivaManual = Number(b?.tax ?? 0);
      const numero = String(b?.invoice_number ?? '').trim()
        || (clave ? clave.slice(31, 41).replace(/^0+/, '') : '')
        || 'MANUAL';
      if (esCorriente && !String(b?.invoice_number ?? '').trim()) {
        return fail(c, 'Poné el número de la factura: sin clave y sin número no hay cómo identificarla.', 422);
      }

      const { data: creadaManual, error: eManual } = await db.from('invoices').insert({
        tenant_id: tenantId,
        invoice_number: numero,
        subtotal: Math.max(0, totalManual - ivaManual),
        tax_amount: ivaManual,
        total: totalManual,
        payment_method: String(b?.payment_method ?? 'cash'),
        status: 'completed',
        // Sin clave es una venta corriente: no se le inventa estado de Hacienda.
        document_type: esCorriente ? 'ticket'
          : tipo === '01' ? 'factura_electronica' : 'tiquete_electronico',
        fe_clave: clave || null,
        fe_status: esCorriente ? null : 'accepted',
        fe_environment: esCorriente ? null : (cfg0.environment ?? 'production'),
        customer_name: b?.customer_name ? String(b.customer_name).slice(0, 120) : null,
        // De la clave si no se indicó: la fecha de emisión va adentro y es más
        // confiable que la de hoy.
        issued_at: b?.issued_at
          || (clave ? `20${clave.slice(7, 9)}-${clave.slice(5, 7)}-${clave.slice(3, 5)}T12:00:00` : null)
          || new Date().toISOString(),
        cash_session_id: null,
        notes: esCorriente
          ? 'Factura corriente cargada a mano'
          : 'Cargada a mano (el comprobante no estaba en Alanube)',
      }).select('*').single();
      if (eManual) throw new Error(eManual.message);

      /**
       * LÍNEAS de la carga a mano.
       *
       * Cuando el comprobante no está en Alanube o solo se encontró por clave, el
       * detalle no se puede bajar de ningún lado — pero sí está en el PDF que el
       * cliente recibió. Aceptarlas acá es lo que convierte una factura recuperada
       * «solo encabezado» en una factura de verdad, con qué se vendió.
       */
      const crudas: any[] = Array.isArray(b?.lines) ? b.lines : [];
      let lineasManual = 0;
      if (crudas.length > 0) {
        const filas = crudas.map((l: any) => {
          const cant = Number(l?.quantity ?? l?.cantidad ?? 1) || 1;
          const precio = Number(l?.unit_price ?? l?.precio ?? 0) || 0;
          const sub = Number(l?.subtotal ?? 0) || Math.round(cant * precio * 100) / 100;
          return {
            invoice_id: (creadaManual as any).id,
            product_id: null,
            product_name: String(l?.product_name ?? l?.name ?? l?.detalle ?? 'Producto').slice(0, 200),
            quantity: cant,
            unit_price: precio,
            discount_percent: 0,
            discount_amount: 0,
            subtotal: sub,
          };
        }).filter(f => f.quantity > 0);

        let { error: eLin } = await db.from('invoice_items').insert(filas);
        // La columna product_name puede no existir (migración 70 sin correr).
        if (eLin && /product_name/i.test(eLin.message)) {
          ({ error: eLin } = await db.from('invoice_items')
            .insert(filas.map(({ product_name, ...r }: any) => r)));
        }
        if (eLin) {
          // La factura ya quedó: no se pierde el encabezado por fallar el detalle.
          console.warn('[fe-import manual] no se pudieron guardar las líneas:', eLin.message);
        } else {
          lineasManual = filas.length;
        }
      }

      return ok(c, {
        ...(creadaManual as any),
        manual: true,
        lineas: lineasManual,
        completa: lineasManual > 0,
      }, 201);
    }

    const cfg = cfg0;
    const companyId = (String(cfg.environment ?? 'production') === 'sandbox'
      ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id;

    // El tipo decide en qué colección buscar dentro de Alanube.
    const kind = tipo === '01' ? 'invoice' : tipo === '03' ? 'credit-note'
      : tipo === '02' ? 'debit-note' : 'ticket';

    const docId = String(b?.doc_id ?? '').trim() || clave;

    /**
     * Se prueba con VARIAS empresas y VARIAS cuentas.
     *
     * Un comprobante emitido por la pasarela externa lleva el `company_id` que
     * mandó la aplicación que la llamó, y ese puede no ser el que tiene guardado
     * este negocio. Alanube entonces responde «Company not found» —que suena a
     * «no existe el documento» pero significa otra cosa— y el rescate fallaba
     * por buscar en el lugar equivocado.
     *
     * Se intenta, en orden: la empresa que se indicó a mano, la del negocio, y
     * sin empresa; primero con el token del negocio y después con el de la
     * cuenta principal.
     */
    const empresas = [String(b?.company_id ?? '').trim() || null, companyId ?? null, null]
      .filter((v, i, a) => a.indexOf(v) === i);

    /**
     * Se prueban los DOS ambientes, no solo el configurado.
     *
     * Un comprobante emitido en producción no se encuentra buscándolo en el
     * ambiente de pruebas, y al revés — y Alanube responde igual en los dos
     * casos: «Company not found». Ese mensaje no distingue «la empresa no
     * existe» de «no existe EN ESTA CUENTA» ni de «estás en el ambiente
     * equivocado», así que probarlos todos es la única forma de saberlo.
     */
    const ambientes = b?.environment
      ? [String(b.environment)]
      : ['production', 'sandbox'];

    const cuentas: Array<{ nombre: string; cli: any }> = [];
    for (const amb of ambientes) {
      cuentas.push({ nombre: `negocio/${amb}`, cli: alanube.forTenant({ ...cfg, environment: amb }) });
      cuentas.push({ nombre: `cuenta principal/${amb}`, cli: alanube.forEnv(amb as any) });
    }

    let doc: any = null;
    /**
     * Con QUÉ cuenta y QUÉ empresa se encontró.
     *
     * Hace falta recordarlo: el XML se pide después, y pedirlo con una cuenta
     * distinta a la que encontró el documento devuelve «no existe». Eso fue lo
     * que dejó la primera importación sin el detalle de productos.
     */
    let clienteOk: any = null;
    let empresaOk: string | null = null;

    // Cada intento queda anotado: sin esto, «no se encontró» no dice DÓNDE se
    // buscó, y no hay manera de saber qué falta configurar.
    const intentos: Array<{ cuenta: string; empresa: string; error: string }> = [];

    for (const { nombre, cli } of cuentas) {
      for (const emp of empresas) {
        try {
          doc = await cli.getDocument(docId, { kind: kind as any, companyId: emp ?? undefined });
          clienteOk = cli; empresaOk = emp;
          break;
        } catch (e: any) {
          intentos.push({ cuenta: nombre, empresa: emp ?? '(sin empresa)', error: e?.message ?? 'sin detalle' });
        }
      }
      if (doc) break;
    }

    /**
     * RESPALDO: buscar por CLAVE cuando el id interno no sirve.
     *
     * Los endpoints de documento piden el id de Alanube (el ULID del correo).
     * Al recuperar un comprobante que no quedó en la base casi nunca se tiene
     * ese id —solo la clave—, y entonces la importación moría con «no devolvió
     * ese comprobante» aunque Alanube sí lo tuviera.
     *
     * La consulta por clave no trae las LÍNEAS (su API no las expone así), pero
     * sí el encabezado real: total, impuesto, cliente, fecha y tipo. Con eso la
     * venta entra bien; el detalle se completa después indicando el id.
     */
    let porClave: any = null;
    if (!doc && clave.length === 50) {
      for (const { nombre, cli } of cuentas) {
        try {
          const r: any = await cli.getDocumentStatusByKey(clave, empresas.find(Boolean) ?? undefined);
          const g = r?.data?.governmentResponse ?? r?.governmentResponse ?? r?.data ?? r;
          if (g?.key || g?.consecutiveNumber || g?.totalVoucher != null) {
            porClave = g; clienteOk = cli;
            break;
          }
        } catch (e: any) {
          intentos.push({ cuenta: `${nombre} (por clave)`, empresa: '—', error: e?.message ?? 'sin detalle' });
        }
      }
    }

    if (!doc && !porClave) {
      return c.json({
        success: false,
        error: 'Alanube no devolvió ese comprobante en ninguna cuenta ni ambiente.',
        pista: 'Si TODOS los intentos dicen «Company not found», el token con el que estamos '
          + 'consultando no pertenece a la cuenta que emitió ese documento. Ese comprobante salió '
          + 'con las credenciales de otra cuenta de Alanube — hay que consultarlo con ese token.',
        doc_id: docId,
        tipo,
        intentos,
      }, 404);
    }

    // Encontrado por clave: se usa esa respuesta como si fuera el documento. Trae
    // los mismos datos de encabezado, solo que con otros nombres de campo.
    const d = doc
      ? (doc?.document ?? doc?.invoice ?? doc?.ticket ?? doc?.data ?? doc)
      : porClave;

    /**
     * Los montos se BUSCAN en toda la respuesta.
     *
     * Alanube no siempre devuelve el resumen en el mismo nivel ni con el mismo
     * nombre: según el tipo de documento y la versión de la API puede venir como
     * `totalComprobante`, dentro de `summary`, o anidado más abajo. Apuntar a un
     * nombre fijo hacía fallar el rescate por un detalle de forma, teniendo el
     * documento ya en la mano.
     */
    const buscarNumero = (obj: any, nombres: RegExp, prof = 6): number | null => {
      if (!obj || prof < 0) return null;
      if (Array.isArray(obj)) {
        for (const x of obj) { const v = buscarNumero(x, nombres, prof - 1); if (v != null) return v; }
        return null;
      }
      if (typeof obj !== 'object') return null;
      for (const [k, v] of Object.entries(obj)) {
        if (nombres.test(k)) {
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) return n;
        }
      }
      for (const v of Object.values(obj)) {
        const r = buscarNumero(v, nombres, prof - 1);
        if (r != null) return r;
      }
      return null;
    };

    /**
     * El monto se lee de campos ESPECÍFICOS, nunca de uno llamado «total».
     *
     * Un rastreo genérico por `total` agarra cualquier acumulado que venga en la
     * respuesta —conteos, sumas de la cuenta— y registra una venta con un monto
     * inventado. Pasó: importó ₡6.794.905 donde el comprobante era de ₡97.500.
     * Un monto equivocado en una factura es peor que no poder importarla: entra
     * a los reportes y a la declaración como si fuera cierto.
     *
     * Por eso solo se aceptan nombres inequívocos, y ante la duda se pide el
     * monto a mano en vez de suponerlo.
     */
    const manual = Number(b?.total ?? 0);
    const total = manual > 0
      ? manual
      : (buscarNumero(doc ?? porClave, /^(totalComprobante|totalVoucher|grandTotal)$/i, 4)
        ?? (Number(d?.total) > 0 ? Number(d.total) : 0));
    const iva = Number(b?.tax ?? 0) > 0
      ? Number(b.tax)
      : (buscarNumero(doc ?? porClave, /^(totalImpuesto|totalTax)$/i, 4) ?? 0);

    const fecha = d?.issueDate ?? d?.fechaEmision ?? d?.date ?? d?.createdAt ?? null;

    /**
     * La fecha SIEMPRE se puede sacar de la clave.
     *
     * Sus posiciones 4 a 9 son día, mes y año de emisión. Sin esto, cuando ni el
     * XML ni el resumen traían fecha se usaba la de HOY — y una factura de agosto
     * importada en septiembre se declaraba en el mes equivocado. Un error de mes
     * en una declaración no lo detecta nadie hasta que Hacienda lo cruza.
     */
    const dd = clave.slice(3, 5), mm = clave.slice(5, 7), aa = clave.slice(7, 9);
    const fechaDeLaClave = /^\d{2}$/.test(dd) && /^\d{2}$/.test(mm) && /^\d{2}$/.test(aa)
      ? `20${aa}-${mm}-${dd}T12:00:00`
      : null;

    /**
     * Modo CONSULTA: trae el documento y no guarda nada.
     *
     * Sirve para dos cosas: ver con qué nombres viene cada campo antes de
     * confiar en la lectura automática, y revisar un comprobante sin el riesgo
     * de registrar una venta equivocada. Importar es irreversible en la práctica
     * —queda en reportes y en la declaración—, así que mirar primero debe ser
     * posible sin comprometerse.
     */
    if (b?.preview === true || b?.solo_ver === true) {
      /**
       * En modo consulta se pide TAMBIÉN la versión con archivos.
       *
       * Es la única forma de ver dónde viene el XML en esta cuenta: Alanube lo
       * devuelve con nombres distintos según la versión y el tipo de documento,
       * y sin verlo no hay manera de saber qué campo leer.
       */
      let conArchivos: any = null;
      let errorArchivos: string | null = null;
      try {
        conArchivos = await clienteOk.getDocument(docId, {
          kind: kind as any,
          companyId: empresaOk ?? undefined,
          // Con GUIONES: Alanube rechaza la coma («must be separated by dashes»).
          documents: 'xml-xmlHacienda',
        });
      } catch (e: any) { errorArchivos = e?.message ?? 'sin detalle'; }

      // Se listan las LLAVES en vez del contenido: un XML entero en base64 llena
      // la pantalla y no deja ver lo que importa, que es cómo se llama el campo.
      const llaves = (o: any, prefijo = '', prof = 3): string[] => {
        if (!o || typeof o !== 'object' || prof < 0) return [];
        return Object.entries(o).flatMap(([k, v]) => {
          const ruta = prefijo ? `${prefijo}.${k}` : k;
          const tipoV = Array.isArray(v) ? 'array'
            : v && typeof v === 'object' ? 'objeto'
            : typeof v === 'string' ? `texto(${(v as string).length})`
            : typeof v;
          return [`${ruta}: ${tipoV}`, ...llaves(v, ruta, prof - 1)];
        });
      };

      return ok(c, {
        preview: true,
        encontrado_con: { doc_id: docId, tipo, empresa: empresaOk ?? '(sin empresa)' },
        monto_leido: total,
        iva_leido: iva,
        fecha_leida: fecha,
        archivos_error: errorArchivos,
        archivos_campos: conArchivos ? llaves(conArchivos).slice(0, 60) : [],
        respuesta: doc,
      });
    }

    if (!(total > 0)) {
      // Se devuelve la respuesta cruda: con el documento a la vista se ve qué
      // nombre trae el monto y se puede pasar a mano sin adivinar.
      return c.json({
        success: false,
        error: 'Alanube devolvió el comprobante pero no se pudo leer el monto.',
        pista: 'Pasá el monto en el campo `total` (y el IVA en `tax` si lo sabés). '
          + 'Abajo va la respuesta tal cual la mandó Alanube.',
        respuesta: doc,
      }, 422);
    }

    const consecutivo = clave.slice(31, 41);
    /**
     * Se trae el XML para reconstruir la factura COMPLETA.
     *
     * El resumen de Alanube alcanza para el encabezado, pero una factura sin sus
     * líneas es media factura: no sirve para reimprimirla, ni para saber qué se
     * vendió, ni para los reportes por producto. El XML es el documento tal cual
     * lo recibió Hacienda, así que es la fuente más fiel que existe.
     *
     * Si no se puede bajar, se registra igual con el encabezado: recuperar la
     * venta a medias es mejor que no recuperarla.
     */
    let lineas: Array<{ product_name: string; quantity: number; unit_price: number; subtotal: number }> = [];
    /** Qué pasó al leer el XML, para poder decirlo en vez de un «no se pudo». */
    let xmlDiagnostico = 'No se intentó leer el XML.';
    let clienteXml: string | null = null;
    let subtotalXml = 0;
    let ivaXml = 0;
    let fechaXml: string | null = null;

    if (!doc) {
      // Sin id interno no hay XML posible: Alanube no expone el detalle por clave.
      xmlDiagnostico = 'Encontrado por CLAVE. Alanube no entrega las líneas por clave: '
        + 'poné el «Consecutivo de Alanube» del correo y volvé a importar para traer el detalle.';
    }
    try {
      if (!doc) throw new Error(xmlDiagnostico);
      // Con la MISMA cuenta y empresa que encontró el documento, y pidiendo los
      // archivos en la misma llamada.
      /**
       * El XML tiene PLAZO: si tarda, se registra igual el encabezado.
       *
       * Bajar el XML es lo más lento de la importación, y el servidor muere a
       * los 30 s. Sin plazo propio, un XML lento tumbaba toda la importación y
       * no quedaba nada —ni siquiera el encabezado, que ya se había resuelto—.
       * Con plazo, la factura entra y el detalle se completa repitiendo.
       */
      const PLAZO_XML_MS = 12_000;
      const conArchivos: any = await Promise.race([
        clienteOk.getDocument(docId, {
          kind: kind as any,
          companyId: empresaOk ?? undefined,
          documents: 'xml-xmlHacienda',   // guiones, no comas
        }),
        new Promise((_, rej) => setTimeout(
          () => rej(new Error(`Alanube no entregó el XML en ${PLAZO_XML_MS / 1000} segundos`)),
          PLAZO_XML_MS)),
      ]);
      const dd = conArchivos?.document ?? conArchivos?.invoice ?? conArchivos?.ticket ?? conArchivos?.data ?? conArchivos;
      const bruto = dd?.xml ?? dd?.xmlSigned ?? dd?.documentXml ?? conArchivos?.xml ?? null;

      // Alanube puede devolver el XML como texto, en base64 o como un enlace.
      let texto = '';
      if (typeof bruto === 'string' && bruto.trim()) {
        if (/^https?:\/\//i.test(bruto)) {
          const r = await fetch(bruto);
          if (r.ok) texto = await r.text();
        } else if (bruto.trim().startsWith('<')) {
          texto = bruto;
        } else {
          texto = Buffer.from(bruto, 'base64').toString('utf8');
        }
      }
      {
        if (!texto.startsWith('<')) {
          xmlDiagnostico = `Alanube devolvió el XML pero no se pudo interpretar (empieza con «${texto.slice(0, 20)}»).`;
        }
        if (texto.startsWith('<')) {
          const { XMLParser } = await import('fast-xml-parser');
          const doc2: any = new XMLParser({
            ignoreAttributes: true,
            parseTagValue: true,
            ignoreDeclaration: true,   // sin esto, el primer nodo es `<?xml ?>`
            removeNSPrefix: true,      // el comprobante viene con espacio de nombres
          }).parse(texto);
          // El nodo raíz es el primero que NO empiece con «?» (la declaración) ni
          // con «#» (texto suelto). Tomar el primero a secas agarraba la
          // declaración y dejaba la factura sin leer.
          const raizKey = Object.keys(doc2).find(k => !k.startsWith('?') && !k.startsWith('#'));
          const raiz: any = (raizKey ? doc2[raizKey] : null) ?? {};
          clienteXml = raiz?.Receptor?.Nombre ?? null;
          fechaXml = raiz?.FechaEmision ?? null;
          const resumen = raiz?.ResumenFactura ?? {};
          subtotalXml = Number(resumen?.TotalVentaNeta ?? 0);
          ivaXml = Number(resumen?.TotalImpuesto ?? 0);

          const det = raiz?.DetalleServicio?.LineaDetalle;
          const arr = Array.isArray(det) ? det : det ? [det] : [];
          lineas = arr.map((l: any) => ({
            product_name: String(l?.Detalle ?? 'Producto'),
            quantity: Number(l?.Cantidad ?? 1),
            unit_price: Number(l?.PrecioUnitario ?? 0),
            subtotal: Number(l?.MontoTotalLinea ?? l?.SubTotal ?? 0),
          }));
          xmlDiagnostico = lineas.length
            ? `XML leído: ${lineas.length} línea(s).`
            : `El XML se leyó pero no trae líneas. Nodo raíz: «${raizKey ?? '?'}». `
              + `Campos de primer nivel: ${Object.keys(raiz).join(', ') || '(ninguno)'}.`;
        }
      }
    } catch (e: any) {
      xmlDiagnostico = `Alanube falló al entregar el XML: ${e?.message ?? 'sin detalle'}`;
      console.warn('[fe-import] no se pudo leer el XML:', e?.message);
    }

    // Completar la que ya existe: se le agregan las líneas y se corrigen los
    // montos y el cliente con lo que dice el XML, sin crear una segunda venta.
    if (completarId) {
      if (!lineas.length) {
        // El caso normal no es «falló el XML» sino que se encontró por CLAVE, y
        // por clave Alanube no entrega el detalle. Decir «no se pudo» a secas
        // deja al usuario reintentando algo que nunca va a funcionar.
        return c.json({
          success: false,
          error: doc
            ? 'La factura ya está registrada, pero no se pudieron leer sus líneas del XML.'
            : 'La factura ya está registrada con su monto y su fecha. Le faltan las LÍNEAS: '
              + 'Alanube no entrega el detalle a partir de la clave. Poné el «Consecutivo de '
              + 'Alanube» que viene en el correo, o subí el PDF del comprobante.',
          pista: xmlDiagnostico,
        }, 422);
      }
      await db.from('invoice_items').insert(
        lineas.map(l => ({ ...l, invoice_id: completarId })));
      const patch: Record<string, any> = { updated_at: new Date().toISOString() };
      if (subtotalXml > 0) patch.subtotal = subtotalXml;
      if (ivaXml > 0) patch.tax_amount = ivaXml;
      if (clienteXml) patch.customer_name = String(clienteXml).slice(0, 120);
      const { data: act } = await db.from('invoices')
        .update(patch).eq('id', completarId).eq('tenant_id', tenantId).select('*').single();
      return ok(c, { ...(act as any), lineas: lineas.length, completa: true, completada: true });
    }

    /**
     * El número interno puede estar OCUPADO.
     *
     * Se usa el consecutivo de Hacienda como número interno porque es el que
     * reconoce el negocio, pero son dos numeraciones distintas: la interna ya
     * puede tener ese número usado por una venta corriente. Cuando pasa, el alta
     * moría con «duplicate key» y la factura no entraba nunca.
     *
     * El número interno es solo una etiqueta; el dato fiscal es la clave, que va
     * completa en `fe_clave`. Así que se busca el primero libre y se deja anotado
     * a qué consecutivo de Hacienda corresponde.
     */
    const numeroBase = consecutivo.replace(/^0+/, '') || consecutivo;
    let numeroLibre = numeroBase;
    for (let i = 0; i < 50; i++) {
      const { data: ocupado } = await db.from('invoices')
        .select('id').eq('tenant_id', tenantId).eq('invoice_number', numeroLibre).maybeSingle();
      if (!ocupado) break;
      numeroLibre = `${numeroBase}-${i + 2}`;
    }
    const numeroCambiado = numeroLibre !== numeroBase;

    const { data: creada, error } = await db.from('invoices').insert({
      tenant_id: tenantId,
      invoice_number: numeroLibre,
      // Del XML si está: son los montos exactos que recibió Hacienda.
      subtotal: subtotalXml > 0 ? subtotalXml : Math.max(0, total - (ivaXml || iva)),
      tax_amount: ivaXml > 0 ? ivaXml : iva,
      total: total || Number(b.total),
      payment_method: 'cash',
      status: 'completed',
      document_type: tipo === '01' ? 'factura_electronica' : 'tiquete_electronico',
      fe_clave: clave,
      fe_status: 'accepted',
      fe_environment: cfg.environment ?? 'production',
      fe_response: doc,
      issued_at: fechaXml ?? fecha ?? fechaDeLaClave ?? new Date().toISOString(),
      customer_name: (b?.customer_name ?? clienteXml) ? String(b?.customer_name ?? clienteXml).slice(0, 120) : null,
      // Sin sesión de caja a propósito: esta venta NO ocurrió en una caja de este
      // sistema, y meterla en un arqueo ya cerrado lo descuadraría.
      cash_session_id: b?.cash_session_id ?? null,
      notes: 'Importada desde Alanube (emitida fuera del sistema)'
        + (numeroCambiado ? ` · consecutivo de Hacienda ${numeroBase} (el número interno ya estaba usado)` : ''),
    }).select('*').single();
    if (error) throw new Error(error.message);

    // Las líneas, si el XML las trajo.
    let lineasGuardadas = 0;
    if (lineas.length) {
      const { error: eLin } = await db.from('invoice_items').insert(
        lineas.map(l => ({ ...l, invoice_id: (creada as any).id })));
      if (eLin) console.warn('[fe-import] no se pudieron guardar las líneas:', eLin.message);
      else lineasGuardadas = lineas.length;
    }

    return ok(c, {
      ...(creada as any),
      lineas: lineasGuardadas,
      // Se dice si quedó completa o solo el encabezado: una factura sin líneas
      // no se puede reimprimir ni desglosar, y quien la importó debe saberlo.
      completa: lineasGuardadas > 0,
    }, 201);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /fe-quotas — resumen de la bolsa de comprobantes FE por negocio (para el
// panel admin). Devuelve { [tenantId]: { included, used, available, quota_start,
// expires_at } }. Vencimiento = inicio de la bolsa + 1 año.
admin.get('/fe-quotas', async (c) => {
  try {
    const { data: rows } = await db.from('settings')
      .select('tenant_id, config').eq('type', 'electronic-invoice');
    const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
    const result: Record<string, any> = {};
    /**
     * La bolsa es de la razón social. Solo los negocios que están en un grupo o
     * son actividades pueden compartirla: para el resto (la mayoría) no hace
     * falta resolver nada y se cuenta como siempre.
     */
    const { data: agrupados } = await db.from('tenant_group_members').select('tenant_id');
    const enGrupo = new Set(((agrupados ?? []) as any[]).map(x => String(x.tenant_id)));
    const cfgPorNegocio = new Map(((rows ?? []) as any[]).map(x => [String(x.tenant_id), x.config ?? {}]));
    for (const r of (rows ?? []) as any[]) {
      if (result[r.tenant_id]) continue;   // ya resuelto con su razón social
      let miembros: string[] = [String(r.tenant_id)];
      let titular = String(r.tenant_id);
      if (enGrupo.has(titular) || r.config?.fe_shared_from) {
        const rs = await razonSocialDe(titular);
        titular = rs.titular; miembros = rs.miembros;
      }
      const cfg = cfgPorNegocio.get(titular) ?? r.config ?? {};
      const compartida = miembros.length > 1 ? { titular, negocios_que_comparten: miembros.length } : {};
      const included = Number(cfg.fe_included_docs ?? 0);
      if (included <= 0) {
        // FE activa pero sin límite de bolsa → ilimitado. Si ni siquiera está
        // activa, no devolvemos nada (el panel muestra "Sin FE").
        if (cfg.enabled) for (const m of miembros) result[m] = { unlimited: true, ...compartida };
        continue;
      }
      let start: string = cfg.fe_quota_start ?? '';
      if (!start) {
        const { data: t } = await db.from('tenants')
          .select('created_at, subscription:subscriptions!tenants_subscription_id_fkey(started_at)')
          .eq('id', titular).maybeSingle();
        start = (t as any)?.subscription?.started_at ?? (t as any)?.created_at ?? new Date().toISOString();
      }
      // Traemos las filas con alguna clave de Hacienda y contamos cada comprobante
      // (factura/tiquete + NC + ND), separando por PROVEEDOR. El proveedor se
      // deduce del consecutivo: Alanube usa un ULID (con letras), el proveedor
      // anterior usaba uno
      // numérico. Así se puede aislar la parte de Alanube y compararla con su reporte.
      // Se EXCLUYEN los comprobantes RECHAZADOS/ERROR (no consumen bolsa).
      const failed = (s: any) => s === 'rejected' || s === 'error';
      let sel: any = await db.from('invoices')
        .select('fe_consecutivo, fe_clave, fe_status, fe_nc_clave, fe_nc_status, fe_nd_clave, fe_nd_status')
        .in('tenant_id', miembros).gte('created_at', start)
        .or('fe_clave.not.is.null,fe_nc_clave.not.is.null,fe_nd_clave.not.is.null');
      if (sel.error) {   // columnas NC/ND (o status) sin migrar → intento mínimo
        sel = await db.from('invoices').select('fe_consecutivo, fe_clave, fe_status')
          .in('tenant_id', miembros).gte('created_at', start).not('fe_clave', 'is', null);
      }
      // `usedPrevio` cuenta los comprobantes que quedaron del proveedor anterior:
      // el negocio ya los emitió y siguen contando en su bolsa del período.
      let docs = 0, ncs = 0, nds = 0, usedAlanube = 0, usedPrevio = 0;
      for (const row of (sel.data ?? []) as any[]) {
        const isAlanube = /[A-Za-z]/.test(String(row.fe_consecutivo ?? ''));
        const okDoc = row.fe_clave && !failed(row.fe_status);
        const okNc = row.fe_nc_clave && !failed(row.fe_nc_status);
        const okNd = row.fe_nd_clave && !failed(row.fe_nd_status);
        const inRow = (okDoc ? 1 : 0) + (okNc ? 1 : 0) + (okNd ? 1 : 0);
        if (okDoc) docs++;
        if (okNc) ncs++;
        if (okNd) nds++;
        if (isAlanube) usedAlanube += inRow; else usedPrevio += inRow;
      }
      const used = docs + ncs + nds;
      const extraFee = Number(cfg.fe_extra_fee ?? 0);          // ₡ por comprobante extra (del plan)
      const overage = Math.max(0, used - included);            // comprobantes sobre la bolsa
      const bolsa = {
        ...compartida,
        included, used, available: included - used,
        used_alanube: usedAlanube, used_facturemos: usedPrevio,
        overage, extra_fee: extraFee, extra_charge: overage * extraFee,
        quota_start: start,
        expires_at: new Date(new Date(start).getTime() + YEAR_MS).toISOString(),
      };
      for (const m of miembros) result[m] = bolsa;
    }
    return ok(c, result);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── Módulos personalizados por empresa (override sobre el plan base) ───────────
// GET /tenants/:id/features → { base: plan.features, overrides: settings }.
admin.get('/tenants/:id/features', async (c) => {
  try {
    const { id } = c.req.param();
    /**
     * Los módulos QUE TRAE EL PLAN, incluido el plan HEREDADO.
     *
     * Antes se miraba solo la suscripción propia del negocio (y la última, aunque
     * estuviera cancelada). Una sucursal o una actividad no tiene suscripción
     * propia: hereda la del principal. En la pantalla de Módulos salían TODOS
     * apagados, como si su plan no trajera nada, y para darle un módulo había que
     * encenderlo a mano uno por uno —justo lo contrario de lo que el plan dice—.
     *
     * Se resuelve igual que en la app (tenant-plan): suscripción ACTIVA propia;
     * si no tiene, la del negocio principal de su sociedad; si no, la de la
     * matriz de su grupo.
     */
    const planDe = async (tid: string) => {
      const { data } = await db.from('subscriptions')
        .select('plan_id, status, subscription_plans(name, features)')
        .eq('tenant_id', tid).eq('status', 'active')
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      return (data as any)?.subscription_plans ? data : null;
    };

    let sub: any = await planDe(id);
    let heredadoDe: string | null = null;

    if (!sub) {
      const principal = await principalFiscal(id);
      if (principal !== id) { sub = await planDe(principal); if (sub) heredadoDe = principal; }
    }
    if (!sub) {
      const { data: gm } = await db.from('tenant_group_members').select('group_id').eq('tenant_id', id).maybeSingle();
      const groupId = (gm as any)?.group_id;
      if (groupId) {
        const { data: grp } = await db.from('tenant_groups').select('*').eq('id', groupId).maybeSingle();
        let matriz = (grp as any)?.main_tenant_id ?? null;
        if (!matriz) {
          const { data: m } = await db.from('tenant_group_members')
            .select('tenant_id').eq('group_id', groupId).eq('role', 'main').maybeSingle();
          matriz = (m as any)?.tenant_id ?? null;
        }
        if (matriz && matriz !== id) { sub = await planDe(matriz); if (sub) heredadoDe = matriz; }
      }
    }

    const plan = (sub as any)?.subscription_plans ?? null;
    const base: Record<string, any> = (plan?.features && typeof plan.features === 'object') ? plan.features : {};

    let heredado_de_nombre: string | null = null;
    if (heredadoDe) {
      const { data: t } = await db.from('tenants').select('name').eq('id', heredadoDe).maybeSingle();
      heredado_de_nombre = (t as any)?.name ?? null;
    }

    // Overrides por tenant.
    const { data: ovRow } = await db.from('settings')
      .select('config').eq('tenant_id', id).eq('type', 'feature-overrides').maybeSingle();
    const overrides = (ovRow as any)?.config ?? {};
    return ok(c, {
      base, overrides,
      plan_name: plan?.name ?? null,
      /** Id y nombre del negocio del que se hereda el plan (null = es propio). */
      heredado_de: heredadoDe,
      heredado_de_nombre,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PUT /tenants/:id/feature-overrides → guarda los overrides (solo las diferencias).
admin.put('/tenants/:id/feature-overrides', async (c) => {
  try {
    const { id } = c.req.param();
    const body = await c.req.json();
    const overrides = (body?.overrides && typeof body.overrides === 'object') ? body.overrides : {};
    const { error } = await db.from('settings').upsert({
      tenant_id: id, type: 'feature-overrides', config: overrides,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,type' });
    if (error) throw new Error(error.message);
    return ok(c, { ok: true, overrides });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /tenants/:id/fe-consecutivos — en qué número va cada serie AHORA.
//
// Es la verdad del sistema, no lo configurado: sirve para comprobar que el
// «próximo» que se puso en Datos de FE es el que realmente se va a usar.
admin.get('/tenants/:id/fe-consecutivos', async (c) => {
  try {
    const { id } = c.req.param();
    const { data, error } = await db.from('fe_consecutivos')
      .select('sucursal, terminal, tipo, last_number, updated_at')
      .eq('tenant_id', id).order('tipo');
    // Si la migración 83 no corrió todavía, la tabla no existe: no es un error
    // del usuario, simplemente no hay contadores que mostrar.
    if (error) return ok(c, { rows: [], available: false, message: error.message });
    return ok(c, { rows: data ?? [], available: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PUT /tenants/:id/fe-consecutivos — fija el ÚLTIMO consecutivo emitido de una
// serie. El siguiente comprobante sale con ese número + 1.
// body: { tipo: '01'|'02'|'03'|'04', last_number: number, sucursal?, terminal? }
admin.put('/tenants/:id/fe-consecutivos', async (c) => {
  try {
    const { id } = c.req.param();
    const b = await c.req.json().catch(() => ({} as any));
    const tipo = String(b?.tipo ?? '');
    if (!['01', '02', '03', '04'].includes(tipo)) return fail(c, 'Tipo inválido (01/02/03/04)', 422);
    const last = Number(b?.last_number);
    if (!Number.isFinite(last) || last < 0) return fail(c, 'Número inválido', 422);

    const sucursal = String(b?.sucursal ?? '001').replace(/\D/g, '').padStart(3, '0').slice(-3);
    const terminal = String(b?.terminal ?? '00001').replace(/\D/g, '').padStart(5, '0').slice(-5);

    const { error } = await db.from('fe_consecutivos').upsert({
      tenant_id: id, sucursal, terminal, tipo,
      last_number: Math.floor(last), updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,sucursal,terminal,tipo' });
    if (error) throw new Error(error.message);

    return ok(c, { ok: true, tipo, last_number: Math.floor(last), next: Math.floor(last) + 1 });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ── Permisos por rol de UNA empresa (desde el Panel Admin) ─────────────────
//
// Los mismos datos que el negocio edita en Usuarios → Roles, pero alcanzables
// sin tener que entrar a la empresa. Cuando el super-admin crea los usuarios de
// un cliente, lo natural es dejarle los permisos listos ahí mismo; obligarlo a
// cambiar de empresa para eso era la vuelta larga.

// GET /tenants/:id/role-permissions/:role
admin.get('/tenants/:id/role-permissions/:role', async (c) => {
  try {
    const { id, role } = c.req.param();
    const { data, error } = await db.from('role_permissions')
      .select('module, can_access, can_create, can_edit, can_delete')
      .eq('tenant_id', id).eq('role', role);
    if (error) throw new Error(error.message);

    const out: Record<string, any> = {};
    for (const r of (data ?? []) as any[]) {
      out[r.module] = {
        can_access: r.can_access, can_create: r.can_create,
        can_edit: r.can_edit, can_delete: r.can_delete,
      };
    }
    return ok(c, out);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PUT /tenants/:id/role-permissions/:role
admin.put('/tenants/:id/role-permissions/:role', async (c) => {
  try {
    const { id, role } = c.req.param();
    if (role === 'owner') return fail(c, 'El dueño siempre tiene acceso total.', 422);

    const body = await c.req.json().catch(() => ({} as any));
    const matrix = (body?.permissions ?? body) as Record<string, any>;
    if (!matrix || typeof matrix !== 'object') return fail(c, 'Matriz inválida', 422);

    // Se reemplaza la matriz completa: así un módulo que se quita desaparece de
    // verdad. Dejar filas viejas sueltas era lo que hacía que revocar no revocara.
    const { error: delErr } = await db.from('role_permissions')
      .delete().eq('tenant_id', id).eq('role', role);
    if (delErr) throw new Error(delErr.message);

    const rows = Object.entries(matrix).map(([module, p]: [string, any]) => ({
      tenant_id: id, role, module,
      can_access: p?.can_access === true,
      can_create: p?.can_create === true,
      can_edit:   p?.can_edit   === true,
      can_delete: p?.can_delete === true,
    }));
    if (rows.length) {
      const { error } = await db.from('role_permissions').insert(rows);
      if (error) throw new Error(error.message);
    }
    clearPermissionCache();   // el middleware cachea un minuto
    return ok(c, { ok: true, modules: rows.length });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /fe-verificar — ¿ESTÁ ESTA FACTURA ACEPTADA POR HACIENDA, DE VERDAD?
 *
 * La bitácora muestra lo que NOSOTROS guardamos. Eso basta casi siempre, pero
 * no sirve para la pregunta que de verdad importa cuando un cliente reclama:
 * «¿Hacienda la tiene aceptada?». Nuestro estado puede haberse quedado viejo
 * —el webhook no llegó, la respuesta se perdió, la factura quedó en «enviado»
 * desde hace semanas— y nadie se entera hasta que alguien la busca una por una.
 *
 * Esto vuelve a preguntar POR CADA COMPROBANTE y compara con lo guardado:
 *   · `coincide`  — lo que teníamos es lo que dice Hacienda.
 *   · `corregido` — no coincidía; se actualizó con lo que dice Hacienda.
 *   · `sin_consultar` — no se pudo preguntar (sin id de documento, o el
 *     proveedor no contestó). NO se toca el estado: borrar un «aceptado» por
 *     una consulta fallida sería peor que no haber consultado.
 *
 * NO manda correos. Comprobar es mirar: revisar doscientas facturas no puede
 * disparar doscientos correos a clientes que las recibieron hace semanas.
 *
 * body: { tenant_id?, from?, to?, status?, limit? }
 */
admin.post('/fe-verificar', async (c) => {
  const arranque = Date.now();
  /* El servidor se corta a los 30 s. Se trabaja 22 y se avisa que quedó a
     medias, en vez de morir sin decir nada y perder todo lo verificado. */
  const PRESUPUESTO_MS = 22_000;

  try {
    const b = await c.req.json().catch(() => ({} as any));
    const tenantId = b?.tenant_id ? String(b.tenant_id) : null;
    const from = b?.from ? String(b.from) : null;
    const to = b?.to ? String(b.to) : null;
    const estado = b?.status ? String(b.status) : null;
    const limite = Math.min(Math.max(Number(b?.limit) || 100, 1), 500);

    let q = db.from('invoices')
      .select('id, tenant_id, invoice_number, customer_name, total, issued_at, document_type,'
        + ' fe_clave, fe_consecutivo, fe_status, fe_error, fe_emailed, fe_environment')
      .not('fe_clave', 'is', null)
      .order('issued_at', { ascending: false })
      .limit(limite);
    if (tenantId) q = q.eq('tenant_id', tenantId);
    if (estado) q = q.eq('fe_status', estado);
    if (from) q = q.gte('issued_at', from);
    if (to) q = q.lte('issued_at', endOfDay(to));

    const { data, error } = await q;
    if (error) throw new Error(error.message);
    const filas = (data ?? []) as any[];

    const nombres = new Map<string, string>();
    const ids = [...new Set(filas.map(r => r.tenant_id))];
    if (ids.length) {
      const { data: ts } = await db.from('tenants').select('id, name').in('id', ids);
      for (const t of (ts ?? []) as any[]) nombres.set(t.id, t.name);
    }

    const resumen = {
      revisados: 0, coinciden: 0, corregidos: 0, sin_consultar: 0,
      aceptados: 0, rechazados: 0, pendientes: 0, con_aviso: 0,
      cortado_por_tiempo: false, total_en_rango: filas.length,
    };
    const detalle: any[] = [];

    for (const r of filas) {
      if (Date.now() - arranque > PRESUPUESTO_MS) { resumen.cortado_por_tiempo = true; break; }
      resumen.revisados++;

      const antes = String(r.fe_status ?? '');
      const fila: any = {
        id: r.id, tenant_id: r.tenant_id, negocio: nombres.get(r.tenant_id) ?? '—',
        invoice_number: r.invoice_number, customer_name: r.customer_name,
        total: Number(r.total ?? 0), issued_at: r.issued_at,
        document_type: r.document_type, fe_clave: r.fe_clave,
        emailed: !!r.fe_emailed,
        estado_guardado: antes,
      };

      try {
        /* Sin correo: ver arriba. */
        const res: any = await refreshInvoiceStatus(r.tenant_id, r.id, { enviarCorreo: false });
        const ahora = String(res?.fe_status ?? '');
        fila.estado_hacienda = ahora;
        fila.aviso = res?.error ?? null;
        fila.resultado = ahora === antes ? 'coincide' : 'corregido';
        if (ahora === antes) resumen.coinciden++; else resumen.corregidos++;
        if (ahora === 'accepted') resumen.aceptados++;
        else if (ahora === 'rejected') resumen.rechazados++;
        else resumen.pendientes++;
        /* Aceptada CON observación: Hacienda la dio por buena y de todos modos
           dijo algo. Es lo que nadie mira, y es lo que hay que corregir antes
           de que se vuelva un problema. */
        if (ahora === 'accepted' && String(res?.error ?? '').trim()) resumen.con_aviso++;
      } catch (e: any) {
        fila.estado_hacienda = null;
        fila.resultado = 'sin_consultar';
        fila.motivo = e?.message ?? 'No se pudo consultar';
        resumen.sin_consultar++;
      }

      detalle.push(fila);
    }

    return ok(c, { resumen, detalle });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /fe-log — BITÁCORA de facturas electrónicas de TODAS las empresas.
// Para monitoreo del super-admin: ver emisiones y detectar errores rápido.
// Filtros: ?tenant_id= (una empresa) · ?search= (cliente/consecutivo/clave/factura)
//          · ?from= ?to= (fecha) · ?status= (error/accepted/sent/rejected)
/**
 * GET /alanube/documents/query — LISTA los comprobantes emitidos a un receptor.
 *
 * El reporte de emisiones dice CUÁNTOS hay, no cuáles. Cuando la base tiene
 * menos comprobantes que Hacienda, esto es lo que permite saber exactamente
 * cuáles faltan: devuelve la clave de cada uno y marca si ya está en la base.
 *
 * Alanube expone esta consulta por RECEPTOR (no por fecha), así que se pregunta
 * cédula por cédula. Las fechas, si se indican, se filtran acá.
 */
admin.get('/alanube/documents/query', async (c) => {
  try {
    const env = c.req.query('env') === 'sandbox' ? 'sandbox' : 'production';
    const cedula = String(c.req.query('cedula') ?? '').replace(/\D/g, '');
    if (!cedula) return fail(c, 'Indicá la cédula del receptor (el cliente al que se le facturó).', 422);
    // 01 física · 02 jurídica · 03 DIMEX · 04 NITE. Se deduce por el largo si no viene.
    const tipo = String(c.req.query('tipo') ?? '').trim() || (cedula.length >= 10 ? '02' : '01');

    const tenantId = c.req.query('tenant');
    const cfg = tenantId ? await loadFEConfig(tenantId) : null;
    const client = cfg
      ? alanube.forTenant({ ...cfg, environment: env })
      : alanube.forEnv(env);
    // Empresa emisora del tenant, según el ambiente (misma regla que la emisión).
    const idDeEmpresa = (x: any) =>
      (env === 'sandbox' ? x?.alanube_company_id_sandbox : x?.alanube_company_id_production)
      ?? x?.alanube_company_id ?? '';
    const companyId = c.req.query('company') || (cfg ? String(idDeEmpresa(cfg)) : '') || undefined;

    /**
     * `idCompany` se manda, pero NO siempre corresponde.
     *
     * Ese parámetro sirve para apuntar a una empresa ASOCIADA dentro de una
     * cuenta. Cuando el token ya es de la cuenta cuya empresa es la principal,
     * mandarlo hace que Alanube conteste «Company not found» —el id existe, pero
     * no como asociada de esa cuenta—. Se intenta con él y, si no aparece, se
     * repite sin él, que es la consulta correcta para una empresa principal.
     */
    const traerPagina = (offset: number, conEmpresa: boolean) =>
      client.queryDocumentsByReceiver({
        identificationType: tipo, identificationNumber: cedula,
        companyId: conEmpresa ? companyId : undefined,
        offset, limit: 50,
      });

    // Esta consulta es LENTA de su lado (llega a contestar 504). Si una página
    // falla por eso, se reintenta UNA vez: casi siempre pasa al segundo intento.
    const conReintento = async (offset: number, conEmpresa: boolean) => {
      try { return await traerPagina(offset, conEmpresa); }
      catch (e: any) {
        const puertaDeEnlace = e instanceof AlanubeError && [502, 503, 504].includes(e.status);
        if (!puertaDeEnlace) throw e;
        return await traerPagina(offset, conEmpresa);
      }
    };

    const paginaDe = (r: any): any[] => {
      const gov = r?.data?.governmentResponse ?? r?.governmentResponse ?? r?.data ?? r;
      return gov?.documents ?? [];
    };

    // La primera página se pide UNA sola vez y se reusa: antes se pedía dos
    // veces (una para probar el idCompany y otra para leerla), y con un endpoint
    // que ya venía lento eso era la mitad del tiempo tirado.
    let usoEmpresa = !!companyId;
    let primera: any;
    try {
      primera = await conReintento(0, usoEmpresa);
    } catch (e: any) {
      const noExiste = e instanceof AlanubeError
        && (e.status === 404 || /company not found/i.test(String(e.message)));
      if (!noExiste || !usoEmpresa) throw e;
      // El id de empresa no aplica en esta cuenta: se pregunta sin él.
      usoEmpresa = false;
      primera = await conReintento(0, false);
    }

    /**
     * Plazo propio: mejor una lista PARCIAL que un error de plataforma.
     *
     * El servidor muere a los 30 s. Traer diez páginas de una consulta que a
     * veces tarda quince segundos no cabe, y al reventar no se devolvía nada
     * —ni siquiera las páginas que sí habían llegado—.
     */
    const LIMITE_MS = 20_000;
    const arranque = Date.now();
    const docs: any[] = [...paginaDe(primera)];
    let completo = docs.length < 50;
    if (!completo) {
      for (let offset = 50; offset < 500; offset += 50) {
        if (Date.now() - arranque > LIMITE_MS) break;
        const page = paginaDe(await conReintento(offset, usoEmpresa));
        docs.push(...page);
        if (page.length < 50) { completo = true; break; }
      }
    }

    // Filtro de fechas, que la consulta de Alanube no ofrece.
    const desde = c.req.query('from');
    const hasta = c.req.query('until');
    const enRango = (d: any) => {
      const f = String(d?.date ?? '').slice(0, 10);
      if (!f) return true;
      if (desde && f < desde) return false;
      if (hasta && f > hasta) return false;
      return true;
    };
    const filtrados = docs.filter(enRango);

    /**
     * Se marca cuáles YA están en la base.
     *
     * Es la mitad del trabajo: sin esto habría que ir clave por clave
     * comparando a mano contra la base para saber qué importar.
     */
    const claves = filtrados.map(d => String(d?.key ?? '')).filter(Boolean);
    const presentes = new Set<string>();
    if (claves.length > 0) {
      const { data: enBase } = await db.from('invoices')
        .select('fe_clave').in('fe_clave', claves);
      for (const r of enBase ?? []) presentes.add(String((r as any).fe_clave));
    }

    /**
     * Para los que FALTAN se pide además el monto.
     *
     * La lista de Alanube trae la clave y el receptor, pero no el importe — y sin
     * importe la importación no puede registrar la venta. La consulta por clave
     * sí lo devuelve, así que se pide solo para los que no están en la base: en
     * paralelo y con plazo, porque son una llamada por comprobante.
     */
    const faltantes = filtrados.filter(d => !presentes.has(String(d?.key ?? '')));
    const montos = new Map<string, { total: number; iva: number; estado: string | null }>();
    // Por qué NO se pudo traer el monto de cada uno: sin esto, «sin monto» no
    // dice nada y no hay forma de saber qué corregir.
    const sinMonto = new Map<string, string>();
    if (faltantes.length > 0) {
      const PLAZO_MONTOS_MS = 12_000;
      /**
       * El monto se busca EN TODA la respuesta, no en una ruta fija.
       *
       * Alanube envuelve el resultado distinto según el endpoint y la versión
       * (`data.governmentResponse`, `data`, o plano), y apuntar a una ruta hacía
       * fallar la lectura teniendo el dato a la vista.
       */
      const buscar = (o: any, re: RegExp, prof = 6): number | null => {
        if (!o || prof < 0) return null;
        if (Array.isArray(o)) {
          for (const x of o) { const v = buscar(x, re, prof - 1); if (v != null) return v; }
          return null;
        }
        if (typeof o !== 'object') return null;
        for (const [k, v] of Object.entries(o)) {
          if (re.test(k)) { const n = Number(v); if (Number.isFinite(n) && n > 0) return n; }
        }
        for (const v of Object.values(o)) { const r = buscar(v, re, prof - 1); if (r != null) return r; }
        return null;
      };

      const pedir = faltantes.slice(0, 30).map(async (d: any) => {
        const key = String(d.key);
        // Sin empresa este endpoint no contesta: se dice qué falta en vez de
        // gastar una llamada y devolver un error de validación críptico.
        if (!companyId) {
          sinMonto.set(key, 'falta el id de la empresa en Alanube: ponelo en «Buscar por empresa» arriba.');
          return;
        }
        try {
          const r: any = await client.getDocumentStatusByKey(key, companyId);
          const total = buscar(r, /^(totalVoucher|totalComprobante|grandTotal)$/i);
          if (total) {
            montos.set(key, {
              total,
              iva: buscar(r, /^(totalTax|totalImpuesto)$/i) ?? 0,
              estado: r?.data?.governmentResponse?.legalStatus ?? r?.governmentResponse?.legalStatus
                ?? r?.legalStatus ?? null,
            });
          } else {
            // Contestó, pero sin un total reconocible: se anotan las llaves que
            // sí vinieron, que es lo que dice qué campo leer.
            const llaves = (o: any, prof = 2): string[] =>
              !o || typeof o !== 'object' || prof < 0 ? []
                : Object.entries(o).flatMap(([k, v]) => [k, ...llaves(v, prof - 1)]);
            sinMonto.set(key, `respondió sin total. Campos: ${[...new Set(llaves(r))].slice(0, 25).join(', ')}`);
          }
        } catch (e: any) {
          sinMonto.set(key, e?.message ?? 'error sin detalle');
        }
      });
      await Promise.race([
        Promise.allSettled(pedir),
        new Promise(res => setTimeout(res, PLAZO_MONTOS_MS)),
      ]);
    }

    const tipoDeClave = (k: string) => k.length === 50 ? k.slice(29, 31) : '';
    const salida = filtrados.map((d: any) => {
      const key = String(d?.key ?? '');
      return {
        clave: key,
        fecha: d?.date ?? null,
        tipo: tipoDeClave(key),
        consecutivo: key.length === 50 ? key.slice(31, 41) : null,
        receptor: d?.receptor?.name ?? null,
        emisor: d?.sender?.name ?? null,
        en_base: presentes.has(key),
        total: montos.get(key)?.total ?? null,
        iva: montos.get(key)?.iva ?? null,
        estado_hacienda: montos.get(key)?.estado ?? null,
        motivo_sin_monto: montos.has(key) ? null : (sinMonto.get(key) ?? null),
        notas_credito: (d?.creditNotes ?? []).map((n: any) => n?.key).filter(Boolean),
        notas_debito: (d?.debitNotes ?? []).map((n: any) => n?.key).filter(Boolean),
      };
    }).sort((a, b) => String(a.consecutivo).localeCompare(String(b.consecutivo)));

    return ok(c, {
      cedula, tipo, env,
      // Con qué se preguntó: sin esto, un resultado vacío no dice si la consulta
      // fue a la cuenta correcta o simplemente no hay comprobantes.
      consultado_con: {
        cuenta: tenantId ? `cuenta propia del negocio ${tenantId}` : 'cuenta general',
        empresa: usoEmpresa ? companyId : '(sin idCompany — empresa principal)',
      },
      // Si se cortó por tiempo, hay que decirlo: una lista incompleta que
      // parece completa haría creer que un comprobante no existe.
      completo,
      aviso: completo ? null
        : 'La lista quedó INCOMPLETA: Alanube tardó demasiado. Achicá el rango de fechas y repetí.',
      encontrados: salida.length,
      faltan_en_base: salida.filter(x => !x.en_base).length,
      documentos: salida,
    });
  } catch (err: any) {
    const st = err instanceof AlanubeError ? err.status : 500;
    return fail(c, err.message, st);
  }
});

/**
 * GET /alanube/reports/emissions/:companyId — total emitido por UNA empresa.
 *
 * El reporte general consulta todas las cuentas y a veces no cabe en el tiempo
 * del servidor. Este mira una sola empresa: es rápido, y es el que sirve cuando
 * hay que cuadrar un negocio puntual contra lo que muestra la base.
 */
admin.get('/alanube/reports/emissions/:companyId', async (c) => {
  try {
    const env = c.req.query('env') === 'sandbox' ? 'sandbox' : 'production';
    const from = c.req.query('from');
    const until = c.req.query('until');
    if (!from || !until) return fail(c, 'Indicá el rango de fechas (desde/hasta).', 422);

    const companyId = c.req.param('companyId');
    const legalStatus = c.req.query('legalStatus') || undefined;
    const status = c.req.query('status') || undefined;

    // Si se indica el negocio, se usa SU cuenta de Alanube: una empresa de una
    // cuenta propia no aparece consultando con el token global.
    const tenantId = c.req.query('tenant');
    const client = tenantId
      ? alanube.forTenant({ ...(await loadFEConfig(tenantId)), environment: env })
      : alanube.forEnv(env);

    const r: any = await client.reportEmissionsOfCompany(companyId, from, until, { legalStatus, status });
    return ok(c, r?.data ?? r ?? null);
  } catch (err: any) {
    const st = err instanceof AlanubeError ? err.status : 500;
    return fail(c, err.message, st);
  }
});

// GET /alanube/reports/emissions — reportes de Alanube (conteo de comprobantes
// por empresa y por usuario en un rango de fechas). Usa el token del ambiente
// (cuenta), así que devuelve TODAS las empresas de la cuenta = todos los tenants.
admin.get('/alanube/reports/emissions', async (c) => {
  try {
    const env = c.req.query('env') === 'sandbox' ? 'sandbox' : 'production';
    const from = c.req.query('from');
    const until = c.req.query('until');
    if (!from || !until) return fail(c, 'Indicá el rango de fechas (desde/hasta).', 422);
    const legalStatus = c.req.query('legalStatus') || undefined;   // ACCEPTED/REJECTED
    const status = c.req.query('status') || undefined;
    const client = alanube.forEnv(env);
    // Los reportes son POR CUENTA (token). Desde que un negocio puede tener su
    // propia cuenta de Alanube, consultar solo el token global dejaba fuera a esos
    // emisores y el reporte salía "sin emisiones".
    const extraTokens: Array<{ token: string; tenants: string[] }> = [];
    try {
      const { data: feRows } = await db.from('settings')
        .select('tenant_id, config').eq('type', 'electronic-invoice');
      const byToken = new Map<string, string[]>();
      for (const row of (feRows ?? []) as any[]) {
        const tok = tenantAlanubeToken(row.config ?? {}, env as any);
        if (!tok) continue;
        byToken.set(tok, [...(byToken.get(tok) ?? []), row.tenant_id]);
      }
      for (const [token, tenants] of byToken) extraTokens.push({ token, tenants });
    } catch (e: any) { console.warn('[alanube reports] tokens propios:', e?.message); }

    /**
     * TODAS las cuentas se consultan a la vez.
     *
     * Antes iban en dos tandas: primero la cuenta principal y después, recién
     * cuando esa terminaba, las de los negocios con token propio. Los tiempos se
     * SUMABAN, y con eso el reporte se pasaba del límite del servidor y moría
     * sin devolver nada. Lanzadas juntas, el reporte tarda lo que tarda la
     * cuenta más lenta.
     */
    const extrasEnCurso = Promise.allSettled(
      extraTokens.map(({ token }) => alanube.forEnv(env, token)
        .reportEmissionsPerCompany(from, until, { legalStatus, status })),
    );

    /**
     * PLAZO GENERAL: el reporte SIEMPRE contesta, aunque venga incompleto.
     *
     * El servidor se corta a los 30 segundos y muere sin decir nada («Internal
     * Server Error»). Antes se esperaba a Alanube sin techo propio: si una
     * cuenta tardaba, el reporte entero moría y el usuario no veía ni los datos
     * que sí habían llegado.
     *
     * Con un plazo de 18 s, lo que respondió se muestra y lo que no se informa
     * como «no respondió». Un reporte parcial y avisado sirve; uno caído, no.
     */
    const PLAZO_MS = 18_000;
    const aTiempo = <T>(p: Promise<T>): Promise<PromiseSettledResult<T>> =>
      Promise.race([
        p.then(value => ({ status: 'fulfilled', value } as PromiseSettledResult<T>),
               reason => ({ status: 'rejected', reason } as PromiseSettledResult<T>)),
        new Promise<PromiseSettledResult<T>>(res => setTimeout(() => res({
          status: 'rejected',
          reason: new Error('Alanube no respondió dentro del tiempo del reporte. Probá con un rango más corto.'),
        } as PromiseSettledResult<T>), PLAZO_MS)),
      ]);

    const [perCompany, byUser] = await Promise.all([
      aTiempo(client.reportEmissionsPerCompany(from, until, { legalStatus, status })),
      aTiempo(client.reportEmissionsByUser(from, until, legalStatus || 'ACCEPTED')),
    ]);
    const unwrap = (r: PromiseSettledResult<any>) => {
      if (r.status === 'fulfilled') return r.value?.data ?? r.value ?? [];
      // Estos casos NO son errores que mostrar, solo "sin datos":
      //  · 404 / "no data" / RPT002 = no hubo emisiones en el rango.
      //  · 403 / Forbidden = el plan/token de Alanube no habilita ese reporte.
      const msg = r.reason instanceof Error ? r.reason.message : 'error';
      const st = r.reason instanceof AlanubeError ? r.reason.status : 0;
      if (st === 404 || st === 403 || /no data|not found|sin datos|no se encontr|forbidden|rpt\d+/i.test(msg)) return [];
      return { error: msg };
    };
    const perC = unwrap(perCompany);
    const byU = unwrap(byUser);

    // El reporte de Alanube SOLO trae empresas con emisiones en el rango. Para que
    // aparezcan TODAS las empresas registradas (aunque no hayan emitido), fusionamos
    // con las empresas Alanube guardadas por los tenants (en 0 las que no emitieron).
    if (Array.isArray(perC)) {
      try {
        const { data: feRows } = await db.from('settings').select('config').eq('type', 'electronic-invoice');
        const present = new Set(perC.map((r: any) => String(r.idCompany ?? r.id ?? '')));
        const zeros: any[] = [];
        for (const row of (feRows ?? []) as any[]) {
          const cfg = row.config ?? {};
          const id = String((env === 'sandbox' ? cfg.alanube_company_id_sandbox : cfg.alanube_company_id_production) ?? cfg.alanube_company_id ?? '');
          if (!id || present.has(id)) continue;
          present.add(id);
          zeros.push({
            idCompany: id,
            companyName: cfg.emisor_commercial_name || cfg.emisor_name || '(sin nombre)',
            companyEmail: cfg.emisor_email ?? '',
            invoices: 0, exportInvoices: 0, purchaseInvoices: 0, creditNotes: 0,
            debitNotes: 0, receiverMessages: 0, tickets: 0, paymentReceipts: 0, total: 0,
            _noEmissions: true,   // marca para el frontend (opcional)
          });
        }
        // Empresas con emisiones primero (ordenadas por total), luego las inactivas.
        perC.sort((a: any, b: any) => Number(b.total || 0) - Number(a.total || 0));
        perC.push(...zeros);
      } catch { /* si falla la fusión, devolvemos solo las que trajo Alanube */ }
    }
    // Agregar lo que reporten las cuentas PROPIAS de cada negocio.
    // EN PARALELO a propósito: en serie, con varias cuentas propias, la suma de
    // esperas pasaba el límite de 30 s de la función y la pantalla moría con un
    // error de plataforma en vez de mostrar lo que sí se pudo traer.
    const extraDiag: any[] = [];
    // Las cuentas extra también con plazo: una lenta no puede tumbar el reporte.
    const extraResults = await aTiempo(extrasEnCurso).then(r =>
      r.status === 'fulfilled' ? r.value : extraTokens.map(() => ({
        status: 'rejected' as const,
        reason: new Error('No respondió dentro del tiempo del reporte'),
      })));
    extraResults.forEach((res, i) => {
      const tenants = extraTokens[i]?.tenants;
      if (res.status === 'rejected') {
        extraDiag.push({ tenants, ok: false, error: (res.reason as any)?.message ?? 'error' });
        return;
      }
      const r: any = res.value;
      const rows = r?.data ?? r ?? [];
      if (Array.isArray(rows) && Array.isArray(perC)) {
        const present = new Set(perC.map((x: any) => String(x.idCompany ?? x.id ?? '')));
        for (const row of rows) {
          const id = String(row.idCompany ?? row.id ?? '');
          if (id && present.has(id)) continue;
          // Se guarda A QUÉ NEGOCIO pertenece la cuenta: sin esto, el detalle
          // por empresa se consultaba con el token global y no encontraba nada,
          // porque esta empresa vive en la cuenta propia del negocio.
          perC.push({ ...row, _ownAccount: true, _tenantId: tenants?.[0] ?? null });
        }
      }
      extraDiag.push({ tenants, ok: true, rows: Array.isArray(rows) ? rows.length : 0 });
    });

    // Modo diagnóstico: devuelve la respuesta CRUDA de Alanube (tal cual, sin
    // desenvolver) para ver los nombres reales de los campos y corregir el mapeo.
    const debug = c.req.query('debug') === '1';
    const rawOf = (r: PromiseSettledResult<any>) =>
      r.status === 'fulfilled' ? r.value : { error: r.reason instanceof Error ? r.reason.message : String(r.reason) };
    return ok(c, {
      env, from, until,
      per_company: perC, by_user: byU,
      // Bandera para que el frontend sepa que el token trae datos aunque un reporte
      // esté vacío/forbidden.
      has_data: (Array.isArray(perC) && perC.length > 0) || (Array.isArray(byU) && byU.length > 0),
      // Motivo REAL cuando no hay filas: sin esto un 403 (el plan de Alanube no
      // habilita el reporte) o un token inválido se veían igual que "no hubo ventas".
      diagnostico: (() => {
        const why = (r: PromiseSettledResult<any>) => {
          if (r.status === 'fulfilled') return null;
          const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
          const st = r.reason instanceof AlanubeError ? r.reason.status : 0;
          if (st === 403 || /forbidden/i.test(msg)) return `Alanube respondió 403: la cuenta/plan no habilita este reporte (${msg})`;
          if (st === 404 || /no data|not found|rpt\d+/i.test(msg)) return 'Alanube respondió "sin datos" para el rango consultado';
          if (/invalid credentials|unauthorized|token/i.test(msg)) return `Token de Alanube inválido para ${env}: ${msg}`;
          return msg;
        };
        return {
          per_company: why(perCompany),
          by_user: why(byUser),
          cuentas_propias: extraDiag,
          token_global: !!(env === 'production' ? process.env.ALANUBE_API_TOKEN_PRODUCTION : process.env.ALANUBE_API_TOKEN_SANDBOX),
        };
      })(),
      ...(debug ? { raw: { per_company: rawOf(perCompany), by_user: rawOf(byUser) } } : {}),
    });
  } catch (err: any) {
    const st = err instanceof AlanubeError ? err.status : 500;
    /**
     * Un corte por tiempo llega como AbortError, y su mensaje puede ser el
     * críptico «signal is aborted without reason» o el de la razón que le dimos.
     * En cualquiera de los dos casos, lo que el usuario necesita saber es que
     * tardó de más y que achicando el rango de fechas se arregla.
     */
    const msg = String(err?.name === 'AbortError' || /abort/i.test(err?.message ?? '')
      ? (err?.cause?.message
        || 'El reporte tardó demasiado. Probá con un rango de fechas más corto.')
      : err.message);
    return fail(c, msg, st);
  }
});

// POST /fe-refresh/:id — REINTENTO: re-consulta el estado de una factura en Hacienda
// (para el botón de reintento en la bitácora). Resuelve el tenant de la factura.
/**
 * POST /fe-resend-email/:id — reenvía el correo de un comprobante desde la bitácora.
 *
 * El reenvío existía en FE Facturas, pero solo sirve para el negocio que lo
 * pide. Desde el panel, cuando un cliente de un negocio reclama que no le llegó
 * su factura, no había cómo mandársela sin entrar a la cuenta de ese negocio.
 *
 * body: { email? } — vacío = el correo del cliente.
 * Acepta las filas de notas de la bitácora («<id>-nc» / «<id>-nd»).
 */
admin.post('/fe-resend-email/:id', async (c) => {
  try {
    const raw = c.req.param('id');
    const kind = /-nc$/.test(raw) ? 'nc' : /-nd$/.test(raw) ? 'nd' : 'invoice';
    const id = raw.replace(/-(nc|nd)$/, '');
    const b = await c.req.json().catch(() => ({} as any));

    const { data: inv } = await db.from('invoices').select('tenant_id').eq('id', id).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);

    const { reenviarComprobante } = await import('./hacienda.js');
    const r = await reenviarComprobante((inv as any).tenant_id, id, b?.email ?? null, kind);
    return ok(c, r);
  } catch (err: any) { return fail(c, err.message, err?.status ?? 500); }
});

/**
 * GET /fe-xml/:id — descarga el XML de un comprobante desde la bitácora.
 * Acepta las filas de notas («<id>-nc» / «<id>-nd»).
 */
admin.get('/fe-xml/:id', async (c) => {
  try {
    const raw = c.req.param('id');
    const kind = /-nc$/.test(raw) ? 'nc' : /-nd$/.test(raw) ? 'nd' : 'invoice';
    const id = raw.replace(/-(nc|nd)$/, '');
    const { data: inv } = await db.from('invoices').select('tenant_id').eq('id', id).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);
    const { obtenerXmlDelComprobante } = await import('./hacienda.js');
    return ok(c, await obtenerXmlDelComprobante((inv as any).tenant_id, id, kind));
  } catch (err: any) { return fail(c, err.message, err?.status ?? 500); }
});

/**
 * GET /fe-pdf/:id — descarga el PDF del comprobante desde la bitácora.
 *
 * El XML es el que vale ante Hacienda, pero cuando un negocio pide «mandame la
 * factura» lo que quiere es el papel: el XML no lo sabe abrir nadie. Es el
 * MISMO archivo que el cliente recibe adjunto en el correo.
 *
 * Acepta las filas de notas de la bitácora («<id>-nc» / «<id>-nd»): son
 * documentos distintos ante Hacienda y cada uno tiene su PDF.
 */
admin.get('/fe-pdf/:id', async (c) => {
  try {
    const raw = c.req.param('id');
    const kind = /-nc$/.test(raw) ? 'nc' : /-nd$/.test(raw) ? 'nd' : 'invoice';
    const id = raw.replace(/-(nc|nd)$/, '');
    const { data: inv } = await db.from('invoices').select('tenant_id').eq('id', id).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);
    const { obtenerPdfDelComprobante } = await import('./hacienda.js');
    return ok(c, await obtenerPdfDelComprobante((inv as any).tenant_id, id, kind));
  } catch (err: any) { return fail(c, err.message, err?.status ?? 500); }
});

admin.post('/fe-refresh/:id', async (c) => {
  try {
    const raw = c.req.param('id');
    // Las notas de crédito/débito se muestran en la bitácora como filas SINTÉTICAS
    // con id "<uuid-de-la-factura>-nc" (o "-nd"): no existen como fila propia en
    // `invoices`. Sin esto el reintento respondía "Factura no encontrada".
    const noteKind = /-nc$/.test(raw) ? 'nc' : /-nd$/.test(raw) ? 'nd' : null;
    const id = noteKind ? raw.replace(/-(nc|nd)$/, '') : raw;

    const { data: inv } = await db.from('invoices')
      .select('tenant_id, fe_nc_clave, fe_nc_status, fe_nd_clave, fe_nd_status').eq('id', id).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);

    // Al refrescar una NOTA se consulta el estado de la NOTA (por su propia clave),
    // no el de la factura: son documentos distintos ante Hacienda.
    if (noteKind) {
      const r = await refreshNoteStatus((inv as any).tenant_id, id, noteKind);
      return ok(c, r);
    }

    const r = await refreshInvoiceStatus((inv as any).tenant_id, id);
    return ok(c, r);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /fe-reemit/:id — RE-EMITE (solo admin) la misma factura corrigiendo el
// consecutivo: reasigna el número respetando el consecutivo configurado en Datos de
// FE y limpia el estado FE previo, luego la vuelve a enviar a Hacienda/Alanube.
// POST /fe-credit-note/:id — emite la NOTA DE CRÉDITO de anulación de una factura
// desde la bitácora (solo admin). Resuelve el tenant por la factura.
// body: { reason?, emisor_tenant_id? }  — emisor_tenant_id: el negocio que HOY tiene
// configurada la cédula con la que salió la factura (cuando no es el mismo).
admin.post('/fe-credit-note/:id', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const id = c.req.param('id').replace(/-(nc|nd)$/, '');
    const body = await c.req.json().catch(() => ({} as any));
    const { data: inv } = await db.from('invoices')
      .select('tenant_id, fe_clave, fe_status, fe_nc_clave').eq('id', id).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);
    if ((inv as any).fe_nc_clave) return fail(c, 'Esta factura ya tiene una nota de crédito.', 409);
    if (!(inv as any).fe_clave) return fail(c, 'La factura no fue emitida electrónicamente.', 422);

    const emisorTenantId = String(body?.emisor_tenant_id ?? '').trim() || (inv as any).tenant_id;

    // Hacienda solo acepta la anulación desde el MISMO emisor del documento: se
    // valida la cédula de la clave contra la configurada antes de emitir.
    const { data: cfgRow } = await db.from('settings').select('config')
      .eq('tenant_id', emisorTenantId).eq('type', 'electronic-invoice').maybeSingle();
    const cfgNc: any = (cfgRow as any)?.config ?? {};
    const companyIdOverride = String(body?.company_id ?? '').trim() || null;

    // Con qué cédula va a salir REALMENTE la nota. Manda la de la EMPRESA de
    // Alanube que se va a usar (es la que aporta el certificado y la identidad),
    // no el campo de Datos de FE: al recrear una empresa esos dos quedan
    // desincronizados y el guard bloqueaba de más.
    let emisorCed = String(cfgNc.emisor_identification ?? '').replace(/\D/g, '').replace(/^0+/, '');
    let cedFuente = 'la configuración de Datos de FE';
    const companyToCheck = companyIdOverride
      ?? (String(cfgNc.environment ?? 'production') === 'sandbox'
        ? cfgNc.alanube_company_id_sandbox : cfgNc.alanube_company_id_production)
      ?? cfgNc.alanube_company_id;
    if (companyToCheck && cfgNc.fe_provider === 'alanube') {
      try {
        const co: any = await alanube.forTenant(cfgNc).getCompany(String(companyToCheck));
        const ced = companyCedula(co?.company ?? co).replace(/^0+/, '');
        if (ced) { emisorCed = ced; cedFuente = `la empresa ${companyToCheck} en Alanube`; }
      } catch (e: any) { console.warn('[fe-credit-note] no se pudo leer la empresa:', e?.message); }
    }

    const clave = String((inv as any).fe_clave ?? '').replace(/\D/g, '');
    if (clave.length === 50 && emisorCed) {
      const claveCed = clave.slice(9, 21).replace(/^0+/, '');
      if (claveCed !== emisorCed) {
        return fail(c,
          `Esta factura salió con la cédula ${claveCed}, pero la nota saldría con ${emisorCed} `
          + `(según ${cedFuente}).\n\n`
          + 'Hacienda solo acepta la nota de crédito desde el emisor que emitió el documento.\n\n'
          + `Necesitás una empresa en Alanube registrada con la cédula ${claveCed} y su certificado, `
          + 'y usar su ID acá. Si la recreaste con otro contribuyente, esa empresa ya no sirve para anular '
          + 'este comprobante.', 422);
      }
    }

    // Si vino un `company_id`, SE GUARDA en la config del ambiente para no tener
    // que repetirlo en las próximas notas.
    if (companyIdOverride) {
      try {
        const cfg: any = { ...((cfgRow as any)?.config ?? {}) };
        const key = String(cfg.environment ?? 'production') === 'sandbox'
          ? 'alanube_company_id_sandbox' : 'alanube_company_id_production';
        if (cfg[key] !== companyIdOverride) {
          cfg[key] = companyIdOverride;
          cfg.alanube_company_id = companyIdOverride;
          await db.from('settings').upsert({
            tenant_id: emisorTenantId, type: 'electronic-invoice', config: cfg,
            updated_at: new Date().toISOString(),
          }, { onConflict: 'tenant_id,type' });
        }
      } catch (e: any) { console.warn('[fe-credit-note] guardar company_id:', e?.message); }
    }

    return await emitCreditNoteCore(c, emisorTenantId, id, body?.reason, { companyIdOverride });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// body opcional: { consecutivo?: number } — consecutivo de Hacienda EXACTO.
//
// Sin él se toma «el siguiente» de la serie, que es justo lo que no sirve cuando
// el contador quedó atrasado: Hacienda contesta «numeration was already used» y
// re-emitir vuelve a fallar con el mismo número, una y otra vez. Pasando el
// número se sale del bucle, y el contador queda adelantado para que las ventas
// normales sigan desde ahí.
admin.post('/fe-reemit/:id', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const { id } = c.req.param();
    const b = await c.req.json().catch(() => ({} as any));
    const consecutivo = Number(b?.consecutivo);
    if (b?.consecutivo !== undefined && b?.consecutivo !== null && b?.consecutivo !== ''
        && (!Number.isFinite(consecutivo) || consecutivo < 1 || consecutivo > 9_999_999_999)) {
      return fail(c, 'El consecutivo debe ser un número entre 1 y 9999999999.', 422);
    }
    const { data: inv } = await db.from('invoices').select('tenant_id').eq('id', id).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);
    return await emitInvoiceCore(c, (inv as any).tenant_id, id, {
      renumber: true,
      ...(Number.isFinite(consecutivo) && consecutivo >= 1 ? { consecutivo } : {}),
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /fe-document-type/:id — CAMBIA el tipo de comprobante (tiquete ⇄ factura).
//
// El caso real: el cajero cobró como TIQUETE y el cliente necesitaba FACTURA para
// deducir el gasto (o al revés). Antes había que rehacer la venta.
//
// ── Por qué esto no se puede hacer siempre ────────────────────────────────────
// El tipo de documento va GRABADO en la clave de 50 dígitos (posiciones 29-30:
// 01 factura, 04 tiquete). O sea que no es un campo nuestro que se corrige: es
// parte de la identidad del comprobante ante Hacienda. Cambiarlo en un documento
// que Hacienda YA ACEPTÓ dejaría nuestra base diciendo «factura» y la clave
// declarada diciendo «tiquete»: dos verdades distintas del mismo documento, que
// es exactamente lo que no debe pasar en una contabilidad.
//
// Así que solo se deja cambiar cuando el documento todavía NO vive en Hacienda:
// cuando falló (`error`/`rechazado`) o cuando nunca llegó a tener clave. Si ya
// está aceptado, el camino es el que manda la ley: nota de crédito de anulación
// y volver a emitir con el tipo correcto, y eso ya está en la bitácora.
//
// Después del cambio hay que RE-EMITIR: el consecutivo es por tipo (serie 01
// aparte de la serie 04), y `emitInvoiceCore` lo saca del tipo que tenga la
// factura en ese momento. No se emite acá para que el admin vea el número que le
// va a tocar antes de mandarlo.
admin.post('/fe-document-type/:id', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const { id } = c.req.param();
    const b = await c.req.json().catch(() => ({} as any));
    const destino = String(b?.document_type ?? '').trim();
    if (destino !== 'tiquete_electronico' && destino !== 'factura_electronica') {
      return fail(c, 'El tipo debe ser tiquete_electronico o factura_electronica.', 422);
    }

    const { data: inv, error: eInv } = await db.from('invoices')
      .select('id, tenant_id, invoice_number, document_type, fe_clave, fe_status, fe_nc_clave, customer_id, customer_name')
      .eq('id', id).maybeSingle();
    if (eInv) throw new Error(eInv.message);
    if (!inv) return fail(c, 'Factura no encontrada', 404);

    const actual = String((inv as any).document_type ?? '');
    if (actual === destino) {
      return ok(c, { sin_cambio: true, document_type: actual });
    }
    if (actual === 'nota_credito' || actual === 'nota_debito') {
      return fail(c, 'Una nota de crédito o débito no cambia de tipo: corrige a su documento original.', 422);
    }
    if ((inv as any).fe_nc_clave) {
      return fail(c, 'Esta factura ya tiene nota de crédito: no se le cambia el tipo.', 409);
    }

    // ¿Vive el documento en Hacienda? Si tiene clave y NO está rechazado, sí.
    const est = String((inv as any).fe_status ?? '').toLowerCase();
    const rechazado = est === 'error' || est === 'rejected' || est.includes('rechaz');
    if ((inv as any).fe_clave && !rechazado) {
      return fail(c,
        'Este comprobante ya está en Hacienda con su clave, y el tipo va grabado dentro de la clave. '
        + 'Para cambiarlo hay que emitirle la NOTA DE CRÉDITO de anulación y volver a emitir con el tipo correcto.',
        409);
    }

    const { error: eUpd } = await db.from('invoices')
      .update({ document_type: destino, updated_at: new Date().toISOString() })
      .eq('id', id);
    if (eUpd) throw new Error(eUpd.message);

    // Queda registrado QUIÉN lo cambió. Es un dato fiscal: no puede cambiar sin
    // dejar rastro, aunque el cambio sea correcto.
    try {
      await db.from('user_activity_log').insert({
        tenant_id: (inv as any).tenant_id, user_id: c.get('userId'),
        action: 'fe_tipo_documento_cambiado',
        details: {
          invoice_id: id, invoice_number: (inv as any).invoice_number,
          de: actual, a: destino, fe_status_previo: (inv as any).fe_status ?? null,
        },
      });
    } catch { /* el registro es deseable, no obligatorio */ }

    /**
     * El aviso de la cédula.
     *
     * La Factura Electrónica (01) exige receptor identificado; el tiquete (04) no.
     * `emitInvoiceCore` ya lo rechaza al emitir, pero enterarse ahí es tarde: el
     * admin cambió el tipo creyendo que ya está. Mejor decirlo acá, con el paso
     * que falta.
     */
    let aviso: string | null = null;
    if (destino === 'factura_electronica') {
      let conCedula = false;
      if ((inv as any).customer_id) {
        const { data: cust } = await db.from('customers')
          .select('identification, identification_type').eq('id', (inv as any).customer_id).maybeSingle();
        conCedula = !!((cust as any)?.identification && (cust as any)?.identification_type);
      }
      if (!conCedula) {
        aviso = 'La Factura Electrónica necesita un cliente con cédula. Esta venta '
          + ((inv as any).customer_id ? 'tiene un cliente SIN identificación' : 'no tiene cliente registrado')
          + ', así que Hacienda la va a rechazar: asignale la cédula al cliente antes de re-emitir.';
      }
    }

    return ok(c, {
      document_type: destino, de: actual,
      invoice_number: (inv as any).invoice_number ?? null,
      aviso,
      siguiente_paso: 'Re-emitir para que tome el consecutivo de la serie nueva.',
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /fe-next-consecutivo/:id — qué consecutivo le tocaría a ESTA factura.
//
// Es lo que se le muestra al admin antes de re-emitir: el número que el sistema
// usaría por su cuenta, para que pueda ver de un vistazo si el contador está
// atrasado respecto de lo que Hacienda ya recibió, y corregirlo ahí mismo.
admin.get('/fe-next-consecutivo/:id', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const { id } = c.req.param();
    const { data: inv } = await db.from('invoices')
      .select('tenant_id, document_type').eq('id', id).maybeSingle();
    if (!inv) return fail(c, 'Factura no encontrada', 404);
    const tenantId = (inv as any).tenant_id;
    const docType = String((inv as any).document_type ?? '');
    const tipo = docType === 'factura_electronica' ? '01' : '04';

    const { data: cfgRow } = await db.from('settings').select('config')
      .eq('tenant_id', tenantId).eq('type', 'electronic-invoice').maybeSingle();
    const cfg: any = (cfgRow as any)?.config ?? {};
    const sucursal = String(cfg.sucursal ?? '1').replace(/\D/g, '').padStart(3, '0').slice(-3);
    const terminal = String(cfg.terminal ?? '1').replace(/\D/g, '').padStart(5, '0').slice(-5);

    let last = 0;
    try {
      const { data } = await db.from('fe_consecutivos').select('last_number')
        .eq('tenant_id', tenantId).eq('sucursal', sucursal).eq('terminal', terminal).eq('tipo', tipo)
        .maybeSingle();
      last = Number((data as any)?.last_number ?? 0);
    } catch { /* migración 83 sin correr: se cae al configurado */ }

    const floor = configuredNextConsecutivo(cfg, docType);
    return ok(c, {
      tipo, sucursal, terminal,
      last_number: last,
      suggested: Math.max(last + 1, floor, 1),
      configured_next: floor || null,
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /fe-log/export — bitácora para EXCEL: una fila por comprobante, con el
// desglose de IVA POR TARIFA (0 %, 1 %, 2 %, 4 %, 13 %). El IVA no se guarda en la
// factura sino que sale de la tarifa de cada producto, así que se reconstruye
// leyendo los ítems. Va aparte de /fe-log para no frenar la bitácora en pantalla.
// Filtros: tenant_id, from, to, status, search (los mismos que /fe-log).
admin.get('/fe-log/export', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const tenantId = c.req.query('tenant_id');
    const from = c.req.query('from');
    const to = c.req.query('to');
    const status = c.req.query('status');
    const search = (c.req.query('search') || '').trim();
    const limit = Math.min(Number(c.req.query('limit') || 5000), 20000);

    let q = db.from('invoices')
      .select('id, tenant_id, invoice_number, customer_name, customer_id, subtotal, tax_amount, total, '
        + 'issued_at, created_at, document_type, payment_method, status, fe_clave, fe_consecutivo, fe_status, fe_error')
      .order('issued_at', { ascending: false }).limit(limit);
    if (tenantId) q = q.eq('tenant_id', tenantId);
    if (status)   q = q.eq('fe_status', status);
    if (from)     q = q.gte('issued_at', from);
    if (to)       q = q.lte('issued_at', endOfDay(to));
    if (search) {
      const t = search.replace(/[%,]/g, ' ');
      q = q.or(`customer_name.ilike.%${t}%,fe_consecutivo.ilike.%${t}%,fe_clave.ilike.%${t}%,invoice_number.ilike.%${t}%`);
    }
    const { data: invs, error } = await q;
    if (error) throw new Error(error.message);
    const rows = (invs ?? []) as any[];
    if (rows.length === 0) return ok(c, { rows: [], rates: [] });

    // Ítems de esas facturas (en tandas: PostgREST corta el `in` muy largo).
    const ids = rows.map(r => r.id);
    const items: any[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await db.from('invoice_items')
        .select('invoice_id, product_id, quantity, unit_price, subtotal')
        .in('invoice_id', ids.slice(i, i + 200));
      items.push(...(data ?? []));
    }

    // Tarifa de IVA por producto.
    const pids = [...new Set(items.map(it => it.product_id).filter(Boolean))];
    const rateByProduct = new Map<string, number>();
    for (let i = 0; i < pids.length; i += 200) {
      const { data } = await db.from('products').select('id, iva_rate').in('id', pids.slice(i, i + 200) as string[]);
      for (const p of (data ?? []) as any[]) rateByProduct.set(p.id, Number(p.iva_rate ?? 13));
    }

    // Base e IVA por tarifa, factura por factura.
    const byInvoice = new Map<string, { base: Record<string, number>; iva: Record<string, number> }>();
    const ratesSeen = new Set<number>();
    for (const it of items) {
      const rate = it.product_id ? (rateByProduct.get(it.product_id) ?? 13) : 13;
      ratesSeen.add(rate);
      const acc = byInvoice.get(it.invoice_id) ?? { base: {}, iva: {} };
      const base = Number(it.subtotal ?? 0);
      acc.base[rate] = (acc.base[rate] ?? 0) + base;
      acc.iva[rate]  = (acc.iva[rate] ?? 0) + Math.round(base * (rate / 100) * 100) / 100;
      byInvoice.set(it.invoice_id, acc);
    }

    const nameById = new Map<string, string>();
    const tids = [...new Set(rows.map(r => r.tenant_id))];
    if (tids.length) {
      const { data: ts } = await db.from('tenants').select('id, name').in('id', tids);
      for (const t of (ts ?? []) as any[]) nameById.set(t.id, t.name);
    }

    // Tarifas presentes + las estándar de Costa Rica, para columnas estables.
    const rates = [...new Set([0, 1, 2, 4, 13, ...ratesSeen])].sort((a, b) => a - b);

    const out = rows.map(r => {
      const acc = byInvoice.get(r.id) ?? { base: {}, iva: {} };
      const clave = String(r.fe_clave ?? '').replace(/\D/g, '');
      const row: Record<string, any> = {
        negocio: nameById.get(r.tenant_id) ?? '—',
        numero: r.invoice_number ?? '',
        tipo: r.document_type ?? '',
        fecha: r.issued_at ?? r.created_at ?? '',
        cliente: r.customer_name ?? '',
        estado_fe: r.fe_status ?? '',
        clave: clave || '',
        emisor_cedula: clave.length === 50 ? clave.slice(9, 21).replace(/^0+/, '') : '',
        consecutivo_fe: r.fe_consecutivo ?? '',
        metodo_pago: r.payment_method ?? '',
        anulada: r.status === 'cancelled' ? 'Sí' : 'No',
        error: r.fe_error ?? '',
      };
      for (const rate of rates) {
        row[`base_${rate}`] = Math.round((acc.base[rate] ?? 0) * 100) / 100;
        row[`iva_${rate}`]  = Math.round((acc.iva[rate] ?? 0) * 100) / 100;
      }
      row.subtotal = Number(r.subtotal ?? 0);
      row.iva_total = Number(r.tax_amount ?? 0);
      row.total = Number(r.total ?? 0);
      return row;
    });

    return ok(c, { rows: out, rates });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * `clase` — QUÉ COMPROBANTES TRAE LA BITÁCORA.
 *
 * Nació para los electrónicos, y por eso filtraba `fe_status not null`. Pero
 * eso deja fuera lo que más vende un restaurante: el TIQUETE CORRIENTE. Y
 * cuando hay que buscar a quién se le hizo una factura de ayer, no había dónde
 * mirar: la bitácora no las tenía y el reporte de ventas no muestra el cliente.
 *
 *   electronicas (por omisión) → como siempre: los que fueron a Hacienda.
 *   corrientes                 → los que NO son comprobante electrónico.
 *   todas                      → todo junto.
 *
 * El default no cambia, así que la pantalla de siempre sigue viendo lo mismo.
 *
 * Ojo con el filtro de `corrientes`: va por DOCUMENT_TYPE y no por `fe_status`.
 * Hay documentos marcados como electrónicos a los que nunca se les llamó a
 * Hacienda —`fe_status` en nulo, sin clave y sin error—, y filtrar por el
 * estado los metería entre los corrientes, que es justo lo contrario de lo que
 * son: están declarados de menos. Por eso vienen aparte y marcados.
 */
type ClaseBitacora = 'electronicas' | 'corrientes' | 'todas';

admin.get('/fe-log', async (c) => {
  try {
    const tenantId = c.req.query('tenant_id');
    const search = (c.req.query('search') || '').trim();
    const from = c.req.query('from');
    const to = c.req.query('to');
    const status = c.req.query('status');
    const limit = Math.min(Number(c.req.query('limit') || 500), 2000);
    const claseRaw = String(c.req.query('clase') ?? 'electronicas');
    const clase: ClaseBitacora =
      claseRaw === 'corrientes' || claseRaw === 'todas' ? claseRaw : 'electronicas';

    let q = db.from('invoices')
      .select('id, tenant_id, invoice_number, customer_name, customer_id, payment_method, total, issued_at, created_at, document_type, fe_clave, fe_consecutivo, fe_status, fe_error, fe_emailed, fe_request, fe_response, fe_nc_clave, fe_nc_status, fe_nd_clave, fe_nd_status')
      .order('created_at', { ascending: false })
      .limit(limit);
    /**
     * ELECTRÓNICO SE DECIDE POR EL TIPO DE DOCUMENTO, NO POR EL ESTADO.
     *
     * Esto filtraba `fe_status not null`, y así la bitácora escondía justo lo
     * que hay que ver en ella: las ventas marcadas como comprobante electrónico
     * a las que NUNCA se llamó a Hacienda. Sin estado, sin clave y sin error, no
     * salían en ningún filtro —ni en «electrónicas», porque no tienen estado, ni
     * en «corrientes», porque no son corrientes—. Son las que están declaradas
     * de menos, o sea las urgentes, y eran las únicas invisibles.
     *
     * La pantalla del propio negocio ya las listaba con esta misma expresión
     * (ver `GET /hacienda/invoices`); el panel se había quedado atrás.
     *
     * Entran marcadas SIN DECLARAR, que es lo que son.
     */
    if (clase === 'electronicas') {
      q = q.or('document_type.eq.tiquete_electronico,document_type.eq.factura_electronica,'
        + 'document_type.eq.nota_credito,document_type.eq.nota_debito,fe_clave.not.is.null');
    }
    /* Corriente = el tipo de documento NO es electrónico. `is.null` incluido:
       las ventas viejas se guardaron sin tipo y son tiquetes corrientes. */
    if (clase === 'corrientes') q = q.or('document_type.eq.ticket,document_type.is.null');
    if (tenantId) q = q.eq('tenant_id', tenantId);
    if (status)   q = q.eq('fe_status', status);
    if (from)     q = q.gte('created_at', from);
    if (to)       q = q.lte('created_at', endOfDay(to));
    if (search) {
      const s = search.replace(/[%,]/g, ' ');
      q = q.or(`customer_name.ilike.%${s}%,fe_consecutivo.ilike.%${s}%,fe_clave.ilike.%${s}%,invoice_number.ilike.%${s}%`);
    }
    const res = await q;
    let data: any = res.data;
    let error: any = res.error;
    // Si las columnas fe_request/fe_response aún no existen (migración 55 sin correr),
    // reintenta sin ellas.
    if (error && /fe_request|fe_response|fe_emailed/.test(error.message)) {
      let q2 = db.from('invoices')
        .select('id, tenant_id, invoice_number, customer_name, customer_id, payment_method, total, issued_at, created_at, document_type, fe_clave, fe_consecutivo, fe_status, fe_error, fe_nc_clave, fe_nc_status, fe_nd_clave, fe_nd_status')
        .order('created_at', { ascending: false }).limit(limit);
      if (clase === 'electronicas') {
        q2 = q2.or('document_type.eq.tiquete_electronico,document_type.eq.factura_electronica,'
          + 'document_type.eq.nota_credito,document_type.eq.nota_debito,fe_clave.not.is.null');
      }
      if (clase === 'corrientes') q2 = q2.or('document_type.eq.ticket,document_type.is.null');
      if (tenantId) q2 = q2.eq('tenant_id', tenantId);
      if (status)   q2 = q2.eq('fe_status', status);
      if (from)     q2 = q2.gte('created_at', from);
      if (to)       q2 = q2.lte('created_at', endOfDay(to));
      if (search) { const s = search.replace(/[%,]/g, ' '); q2 = q2.or(`customer_name.ilike.%${s}%,fe_consecutivo.ilike.%${s}%,fe_clave.ilike.%${s}%,invoice_number.ilike.%${s}%`); }
      const res2 = await q2;
      data = res2.data; error = res2.error;
    }
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as any[];

    // Nombre del negocio (empresa) por tenant.
    const tenantIds = [...new Set(rows.map(r => r.tenant_id))];
    const nameById = new Map<string, string>();
    if (tenantIds.length) {
      const { data: ts } = await db.from('tenants').select('id, name').in('id', tenantIds);
      for (const t of (ts ?? []) as any[]) nameById.set(t.id, t.name);
    }
    // Cédula del emisor CONFIGURADA hoy en cada negocio (para comparar contra la
    // que quedó grabada en la clave de cada comprobante).
    const cedByTenant = new Map<string, string>();
    if (tenantIds.length) {
      const { data: cfgs } = await db.from('settings')
        .select('tenant_id, config').eq('type', 'electronic-invoice').in('tenant_id', tenantIds);
      for (const cr of (cfgs ?? []) as any[]) {
        const ced = String(cr.config?.emisor_identification ?? '').replace(/\D/g, '').replace(/^0+/, '');
        if (ced) cedByTenant.set(cr.tenant_id, ced);
      }
    }
    /** Cédula del emisor grabada en la clave de Hacienda (posiciones 9..20). */
    const emisorDeClave = (clave: any): string | null => {
      const d = String(clave ?? '').replace(/\D/g, '');
      if (d.length !== 50) return null;
      return d.slice(9, 21).replace(/^0+/, '') || null;
    };

    // Expandir: cada factura + (si tiene) su NOTA DE CRÉDITO y su NOTA DE DÉBITO
    // como filas propias en la bitácora (las notas se guardan en la misma factura).
    const out: any[] = [];
    for (const r of rows) {
      const business_name = nameById.get(r.tenant_id) ?? '—';
      const cedConfig = cedByTenant.get(r.tenant_id) ?? null;
      const cedClave = emisorDeClave(r.fe_clave);
      out.push({
        ...r, business_name,
        // Con qué cédula salió REALMENTE el comprobante, y si difiere de la que el
        // negocio tiene configurada hoy (empresa de Alanube compartida/recreada).
        emisor_cedula: cedClave,
        emisor_config: cedConfig,
        emisor_mismatch: !!(cedClave && cedConfig && cedClave !== cedConfig),
      });
      if (r.fe_nc_clave) {
        out.push({
          emisor_cedula: emisorDeClave(r.fe_nc_clave),
          emisor_config: cedConfig,
          emisor_mismatch: !!(emisorDeClave(r.fe_nc_clave) && cedConfig && emisorDeClave(r.fe_nc_clave) !== cedConfig),
          id: `${r.id}-nc`, tenant_id: r.tenant_id, business_name,
          invoice_number: r.invoice_number, parent_invoice_number: r.invoice_number,
          customer_name: r.customer_name, total: r.total,
          issued_at: r.issued_at, created_at: r.created_at,
          document_type: 'nota_credito', is_note: true,
          fe_clave: r.fe_nc_clave, fe_consecutivo: null,
          fe_status: r.fe_nc_status ?? 'sent', fe_error: null,
        });
      }
      if (r.fe_nd_clave) {
        out.push({
          emisor_cedula: emisorDeClave(r.fe_nd_clave),
          emisor_config: cedConfig,
          emisor_mismatch: !!(emisorDeClave(r.fe_nd_clave) && cedConfig && emisorDeClave(r.fe_nd_clave) !== cedConfig),
          id: `${r.id}-nd`, tenant_id: r.tenant_id, business_name,
          invoice_number: r.invoice_number, parent_invoice_number: r.invoice_number,
          customer_name: r.customer_name, total: r.total,
          issued_at: r.issued_at, created_at: r.created_at,
          document_type: 'nota_debito', is_note: true,
          fe_clave: r.fe_nd_clave, fe_consecutivo: null,
          fe_status: r.fe_nd_status ?? 'sent', fe_error: null,
        });
      }
    }
    // Si hay filtro de estado, aplicarlo también a las notas (por su propio estado).
    const finalRows = status
      ? out.filter(r => String(r.fe_status ?? '').toLowerCase() === status.toLowerCase())
      : out;
    finalRows.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));

    // Contadores rápidos.
    const errors = finalRows.filter(r => String(r.fe_status).toLowerCase() === 'error').length;
    return ok(c, { count: finalRows.length, errors, rows: finalRows });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /reception-log — BITÁCORA de comprobantes RECIBIDOS (recepción) de todas
// las empresas: proveedor, total y estado de aceptación ante Hacienda.
// Filtros: ?tenant_id= · ?search= (proveedor/clave) · ?from= ?to= · ?status= (accepted/rejected/pending)
admin.get('/reception-log', async (c) => {
  try {
    const tenantId = c.req.query('tenant_id');
    const search = (c.req.query('search') || '').trim();
    const from = c.req.query('from');
    const to = c.req.query('to');
    const status = c.req.query('status');
    const limit = Math.min(Number(c.req.query('limit') || 500), 2000);

    // Filtros comunes (empresa, fechas, búsqueda) reutilizados por la lista y por
    // los conteos de KPI.
    const applyFilters = (q: any) => {
      if (tenantId) q = q.eq('tenant_id', tenantId);
      if (from)     q = q.gte('created_at', from);
      if (to)       q = q.lte('created_at', endOfDay(to));
      if (search) {
        const s = search.replace(/[%,]/g, ' ');
        q = q.or(`issuer_name.ilike.%${s}%,issuer_id.ilike.%${s}%,clave.ilike.%${s}%`);
      }
      return q;
    };

    let q = applyFilters(db.from('received_documents')
      .select('id, tenant_id, clave, issuer_name, issuer_id, document_type, doc_date, total, tax, ack_status, source, kind, purchase_id, created_at')
      .order('created_at', { ascending: false })
      .limit(limit));
    // La bitácora muestra SOLO comprobantes con respuesta FINAL de Hacienda
    // (aceptados / rechazados / error); los pendientes se ocultan salvo que se
    // filtre explícitamente por ese estado.
    if (status) q = q.eq('ack_status', status);
    else        q = q.neq('ack_status', 'pending');

    const { data, error } = await q;
    if (error) {
      if (/received_documents/.test(error.message)) return ok(c, { count: 0, accepted: 0, rejected: 0, pending: 0, rows: [] });
      throw new Error(error.message);
    }
    const rows = (data ?? []) as any[];

    const tenantIds = [...new Set(rows.map(r => r.tenant_id))];
    const nameById = new Map<string, string>();
    if (tenantIds.length) {
      const { data: ts } = await db.from('tenants').select('id, name').in('id', tenantIds);
      for (const t of (ts ?? []) as any[]) nameById.set(t.id, t.name);
    }

    // Productos creados/cargados por cada compra (para ver qué generó cada factura)
    // + el N° de orden de compra.
    const purchaseIds = [...new Set(rows.map(r => r.purchase_id).filter(Boolean))] as string[];
    const productsByPurchase = new Map<string, Array<{ name: string; quantity: number; unit_price: number }>>();
    const poNumber = new Map<string, string>();
    if (purchaseIds.length) {
      const [{ data: pit }, { data: pos }] = await Promise.all([
        db.from('purchase_items').select('purchase_id, product_id, quantity, unit_price').in('purchase_id', purchaseIds),
        db.from('purchases').select('id, purchase_number').in('id', purchaseIds),
      ]);
      for (const p of (pos ?? []) as any[]) poNumber.set(p.id, p.purchase_number);
      const items = (pit ?? []) as any[];
      const pids = [...new Set(items.map(i => i.product_id).filter(Boolean))] as string[];
      const prodName = new Map<string, string>();
      if (pids.length) {
        const { data: prods } = await db.from('products').select('id, name').in('id', pids);
        for (const p of (prods ?? []) as any[]) prodName.set(p.id, p.name);
      }
      for (const it of items) {
        const arr = productsByPurchase.get(it.purchase_id) ?? [];
        arr.push({ name: prodName.get(it.product_id) ?? 'Producto', quantity: Number(it.quantity ?? 0), unit_price: Number(it.unit_price ?? 0) });
        productsByPurchase.set(it.purchase_id, arr);
      }
    }

    // KPIs por estado (independientes del filtro de la lista) — conteos exactos.
    const countBy = async (states: string[]) => {
      const { count } = await applyFilters(
        db.from('received_documents').select('id', { count: 'exact', head: true }),
      ).in('ack_status', states);
      return count ?? 0;
    };
    const [accepted, rejected, pending] = await Promise.all([
      countBy(['accepted', '1']),
      countBy(['rejected', 'error', '3']),
      countBy(['pending']),
    ]);
    return ok(c, {
      count: accepted + rejected + pending, accepted, rejected, pending,
      rows: rows.map(r => ({
        ...r,
        business_name: nameById.get(r.tenant_id) ?? '—',
        purchase_number: r.purchase_id ? (poNumber.get(r.purchase_id) ?? null) : null,
        products: r.purchase_id ? (productsByPurchase.get(r.purchase_id) ?? []) : [],
      })),
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ─── WhatsApp: recordatorios de pago (super-admin) ──────────────────────────

// Días restantes de la suscripción activa (más reciente) de un tenant.
async function subscriptionDaysLeft(tenantId: string): Promise<number | null> {
  const { data: sub } = await db.from('subscriptions')
    .select('ends_at').eq('tenant_id', tenantId)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  const endsAt = (sub as any)?.ends_at;
  if (!endsAt) return null;
  const ms = new Date(endsAt).getTime() - Date.now();
  return Math.max(0, Math.ceil(ms / 86_400_000));
}

// POST /clean-product-names — limpieza masiva: quita la basura que algunos
// proveedores meten en el <Detalle> (";número;…") de los nombres de productos
// YA guardados. Paginado. Devuelve cuántos limpió.
admin.post('/clean-product-names', async (c) => {
  try {
    const PAGE = 1000;
    let cleaned = 0, scanned = 0;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db.from('products').select('id, name')
        .like('name', '%;%').order('id', { ascending: true }).range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      const chunk = (data ?? []) as any[];
      for (const p of chunk) {
        scanned++;
        const m = String(p.name ?? '').match(/^(.*?);\s*\d/);   // nombre real antes de ";<número>"
        if (!m) continue;
        const clean = m[1].trim();
        if (clean && clean !== p.name) {
          await db.from('products').update({ name: clean, updated_at: new Date().toISOString() }).eq('id', p.id);
          cleaned++;
        }
      }
      if (chunk.length < PAGE) break;
    }
    return ok(c, { cleaned, scanned });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /whatsapp/diagnostico — POR QUÉ no llegan los mensajes.
 *
 * El envío pasa por cuatro cosas que pueden fallar y que, desde afuera, se ven
 * todas igual («no llega nada»): que haya un canal configurado, que el worker
 * esté conectado, que el NEGOCIO tenga teléfono y que el mensaje se acepte.
 * Los avisos se disparan sin esperar respuesta para no frenar una venta, así que
 * ningún error llegaba nunca a una pantalla.
 *
 * ?tenant=<id>   revisa además el teléfono de ese negocio.
 * ?enviar=1      manda un mensaje de prueba REAL por el mismo camino que los avisos.
 */
admin.get('/whatsapp/diagnostico', async (c) => {
  try {
    const tenantId = String(c.req.query('tenant') ?? '').trim();
    const pasos: Array<{ paso: string; ok: boolean; detalle: string }> = [];

    const conWorker = !!waWorkerBase();
    const conCloud = whatsappEnabled();
    pasos.push({
      paso: 'Canal configurado',
      ok: conWorker || conCloud,
      detalle: conWorker ? 'Worker propio (número vinculado por QR)'
        : conCloud ? 'Cloud API de Meta — los avisos necesitan plantillas aprobadas'
        : 'Ninguno: al servidor le falta WHATSAPP_WORKER_URL o WHATSAPP_TOKEN',
    });

    /**
     * Con la Cloud API se comprueba el token ANTES de intentar enviar.
     *
     * Es la causa más común de que «no llegue nada»: los tokens de prueba de
     * Meta duran 24 horas y, al vencer, contesta «authentication error» sin
     * decir qué hay que renovar.
     */
    if (!conWorker && conCloud) {
      const { verificarTokenMeta } = await import('../services/whatsapp.js');
      const t = await verificarTokenMeta();
      pasos.push({ paso: 'Token de Meta', ok: t.ok, detalle: t.detalle });
      pasos.push({
        paso: 'Plantillas aprobadas',
        ok: true,
        detalle: 'Por la Cloud API los avisos usan plantillas: recordatorio_pago, '
          + 'documentos_por_acabarse y error_facturacion. Tienen que estar APROBADAS en '
          + 'WhatsApp Manager con esos nombres exactos. Con el worker por QR no hacen falta.',
      });
    }

    if (conWorker) {
      try {
        const r = await callWorker('/status');
        const crudo = await r.text();
        let d: any = {};
        try { d = JSON.parse(crudo); } catch { /* el worker no devolvió JSON */ }
        pasos.push({
          paso: 'Worker conectado',
          ok: !!d?.connected,
          // El texto CRUDO va incluido: cuando el error no es uno de los
          // nuestros, es lo único que dice quién lo está produciendo.
          detalle: r.status === 401
            ? 'El worker rechazó el secreto: WHATSAPP_WORKER_SECRET no coincide con el del worker'
            : !r.ok ? `worker: HTTP ${r.status} — ${crudo.slice(0, 200)}`
            : d?.connected
              ? `Vinculado${d?.me?.id ? ` como ${d.me.id}` : ''}`
                // La versión dice si el worker desplegado trae el arreglo de
                // reenvío («Esperando el mensaje») o si quedó el anterior.
                + ` · versión ${d?.build ?? 'anterior (sin marca) — volvé a desplegar el worker'}`
                + (d?.features?.reenvio ? '' : ' · SIN el arreglo de reenvío')
            : `Sin vincular (estado: ${d?.state ?? '?'}${d?.error ? ` · ${d.error}` : ''}). `
              + 'Escaneá el QR de esta pantalla.',
        });
      } catch (e: any) {
        pasos.push({ paso: 'Worker conectado', ok: false,
          detalle: `No se pudo conectar al worker (${e?.message}). ¿Está encendido?` });
      }
    }

    if (tenantId) {
      try {
        const { phone, name } = await businessContact(tenantId);
        pasos.push({
          paso: 'Teléfono del negocio',
          ok: !!phone,
          detalle: phone ? `${name || 'Negocio'} · ${phone}`
            : 'Sin teléfono. Se toma de «Número de avisos» o del teléfono del emisor en Datos de FE.',
        });
      } catch (e: any) {
        // Leer la configuración va contra la base: si falla, el error es de la
        // base y no de WhatsApp. Decirlo evita buscar del lado equivocado.
        pasos.push({ paso: 'Teléfono del negocio', ok: false,
          detalle: `base de datos: ${e?.message ?? 'error'} — ¿el id del negocio existe?` });
      }

      if (c.req.query('enviar') === '1') {
        const { notifyFeError } = await import('../services/whatsappNotify.js');
        const r = await notifyFeError(tenantId, 'PRUEBA', 'Mensaje de prueba del diagnóstico de WhatsApp.');
        // De quién es el mensaje de error: el worker y Meta contestan cosas
        // distintas, y sin saber cuál habló no se sabe dónde corregir.
        const quien = waWorkerBase() ? 'worker' : 'Meta (Cloud API)';
        pasos.push({
          paso: 'Envío de prueba',
          ok: !!r.ok,
          detalle: r.ok ? 'Enviado: revisá el WhatsApp del negocio'
            : `${quien} respondió: ${r.error ?? 'sin detalle'}`,
        });
      }
    }

    return ok(c, { pasos, listo: pasos.every(p => p.ok) });
  } catch (err: any) {
    // Incluso si el diagnóstico se cae, se devuelve como un paso fallido: un
    // error suelto en pantalla no dice en qué parte de la cadena ocurrió.
    return ok(c, {
      listo: false,
      pasos: [{ paso: 'Diagnóstico', ok: false, detalle: `servidor: ${err?.message ?? 'error'}` }],
    });
  }
});

/**
 * POST /demos/purge — borra las demos vencidas AHORA, desde el panel.
 *
 * El borrado automático depende de un trabajo programado; esto permite
 * ejecutarlo a mano y, sobre todo, VER por qué una demo sigue viva.
 * `?debug=1` solo informa qué borraría, sin borrar nada.
 */
admin.post('/demos/purge', async (c) => {
  try {
    const { purgeExpiredDemos } = await import('../services/demoCleanup.js');
    const res = await purgeExpiredDemos({ dryRun: c.req.query('debug') === '1' });
    return ok(c, { ...res, simulacion: c.req.query('debug') === '1' });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// GET /whatsapp/status — ¿está configurado el envío por WhatsApp?
admin.get('/whatsapp/status', (c) => ok(c, { enabled: whatsappEnabled() }));

// POST /whatsapp/test — envía la plantilla de prueba `hello_world` (Meta la trae
// pre-aprobada) para verificar token/número. body: { to } (número destino).
// En sandbox el destino debe estar registrado como "número de prueba" en Meta.
admin.post('/whatsapp/test', async (c) => {
  try {
    if (!whatsappEnabled()) return fail(c, 'WhatsApp no configurado (falta WHATSAPP_TOKEN en .env)', 400);
    const { to } = await c.req.json().catch(() => ({}));
    const phone = normalizePhone(to);
    if (!phone) return fail(c, 'Número destino inválido', 422);
    const r = await sendTemplate(phone, 'hello_world', [], 'en_US');
    if (!r.ok) return fail(c, r.error || 'No se pudo enviar', 502);
    return ok(c, { sent: true, phone, id: r.id });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /whatsapp/payment-reminder — recordatorio de pago a UN negocio.
// body: { tenantId, days? }  (si no se pasa days, se calcula de la suscripción)
admin.post('/whatsapp/payment-reminder', async (c) => {
  try {
    if (!whatsappEnabled()) return fail(c, 'WhatsApp no configurado (falta WHATSAPP_TOKEN)', 400);
    const { tenantId, days } = await c.req.json();
    if (!tenantId) return fail(c, 'tenantId requerido', 422);
    const d = Number.isFinite(Number(days)) ? Number(days) : (await subscriptionDaysLeft(tenantId) ?? 0);
    const { phone } = await businessContact(tenantId);
    if (!phone) return fail(c, 'El negocio no tiene teléfono de WhatsApp (emisor_phone)', 422);
    const r = await notifyPaymentDue(tenantId, d);
    if (!r.ok) return fail(c, r.error || 'No se pudo enviar', 502);
    return ok(c, { sent: true, phone, days: d, id: r.id });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /whatsapp/payment-reminders-bulk — a todos los negocios que vencen pronto.
// body: { withinDays?=7 }
admin.post('/whatsapp/payment-reminders-bulk', async (c) => {
  try {
    if (!whatsappEnabled()) return fail(c, 'WhatsApp no configurado (falta WHATSAPP_TOKEN)', 400);
    const body = await c.req.json().catch(() => ({}));
    const within = Number.isFinite(Number(body?.withinDays)) ? Number(body.withinDays) : 7;
    const limit = new Date(Date.now() + within * 86_400_000).toISOString();

    // Suscripciones activas que vencen dentro de la ventana.
    const { data: subs } = await db.from('subscriptions')
      .select('tenant_id, ends_at')
      .eq('status', 'active')
      .lte('ends_at', limit)
      .gte('ends_at', new Date().toISOString());
    const list = Array.isArray(subs) ? subs : [];

    let sent = 0, skipped = 0, failed = 0;
    const details: any[] = [];
    for (const s of list) {
      const tid = (s as any).tenant_id;
      const ms = new Date((s as any).ends_at).getTime() - Date.now();
      const d = Math.max(0, Math.ceil(ms / 86_400_000));
      const r = await notifyPaymentDue(tid, d);
      if (r.ok) sent++; else if (r.skipped) skipped++; else failed++;
      details.push({ tenantId: tid, days: d, ok: r.ok, skipped: r.skipped, error: r.error });
    }
    return ok(c, { total: list.length, sent, skipped, failed, details });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ════════════════════════════════════════════════════════════════════════════
// WhatsApp por QR (Baileys) — proxy al worker persistente.
// El worker NO vive en Vercel (serverless); corre en un host siempre encendido.
// Estas rutas reenvían al worker usando el secreto compartido (nunca llega al
// browser). Solo admin/owner (el panel admin gestiona el número ColónClick).
// Env: WHATSAPP_WORKER_URL, WHATSAPP_WORKER_SECRET
// ════════════════════════════════════════════════════════════════════════════
function waWorkerBase(): string {
  return (process.env.WHATSAPP_WORKER_URL || '').trim().replace(/\/+$/, '');
}
function isAdminRole(c: any): boolean {
  const role = c.get('role');
  return role === 'owner' || role === 'admin';
}
async function callWorker(path: string, init?: RequestInit): Promise<Response> {
  const base = waWorkerBase();
  if (!base) throw new Error('WHATSAPP_WORKER_URL no configurado');
  return fetch(base + path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-worker-secret': (process.env.WHATSAPP_WORKER_SECRET || '').trim(),
      ...(init?.headers as Record<string, string> | undefined),
    },
  });
}

// GET /admin/whatsapp-qr/status — estado de la sesión (para pintar el QR / conectado).
// Ojo: NO usar '/whatsapp/status' — ya existe otra ruta con ese path (Cloud API)
// que gana por registrarse antes y devuelve otra forma.
admin.get('/whatsapp-qr/status', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  if (!waWorkerBase()) return ok(c, { configured: false, state: 'unconfigured', connected: false, qr: null, me: null });
  try {
    const r = await callWorker('/status');
    const data: any = await r.json().catch(() => ({}));
    // El worker respondió pero rechazó el secreto → diagnóstico claro.
    if (r.status === 401) {
      return ok(c, { configured: true, state: 'unreachable', connected: false, qr: null, me: null,
        error: 'El worker respondió 401: WHATSAPP_WORKER_SECRET (backend) ≠ WORKER_SECRET (worker).' });
    }
    if (!r.ok || !data?.state) {
      return ok(c, { configured: true, state: 'unreachable', connected: false, qr: null, me: null,
        error: `El worker respondió HTTP ${r.status}. Revisá WHATSAPP_WORKER_URL.` });
    }
    return ok(c, { configured: true, ...data });
  } catch (err: any) {
    return ok(c, { configured: true, state: 'unreachable', connected: false, qr: null, me: null,
      error: `No se pudo conectar al worker (${err.message}). Revisá WHATSAPP_WORKER_URL y que el worker esté encendido.` });
  }
});

// POST /admin/whatsapp-qr/send — { to, text } envía un mensaje de prueba.
admin.post('/whatsapp-qr/send', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const body = await c.req.json().catch(() => ({}));
    const r = await callWorker('/send', { method: 'POST', body: JSON.stringify(body) });
    const data: any = await r.json();
    return c.json(data, r.status as any);
  } catch (err: any) { return fail(c, err.message, 502); }
});

// POST /admin/whatsapp-qr/logout — cierra la sesión y fuerza un QR nuevo.
admin.post('/whatsapp-qr/logout', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const r = await callWorker('/logout', { method: 'POST' });
    const data: any = await r.json();
    return c.json(data, r.status as any);
  } catch (err: any) { return fail(c, err.message, 502); }
});

// GET /admin/whatsapp-qr/notify-phone?tenant=... — número dedicado a avisos
// (recordatorios de pago / errores de Hacienda) de UN negocio.
admin.get('/whatsapp-qr/notify-phone', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  const tenant = c.req.query('tenant');
  if (!tenant) return fail(c, 'tenant requerido', 400);
  const { data } = await db.from('settings').select('config')
    .eq('tenant_id', tenant).eq('type', 'general').maybeSingle();
  const cfg: any = (data as any)?.config ?? {};
  return ok(c, { notify_phone: cfg.notify_phone ?? '', emisor_phone: cfg.emisor_phone ?? '' });
});

// POST /admin/whatsapp-qr/notify-phone { tenant, phone } — guarda el número.
admin.post('/whatsapp-qr/notify-phone', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const b = await c.req.json().catch(() => ({}));
    const tenant = b?.tenant;
    if (!tenant) return fail(c, 'tenant requerido', 400);
    const { data } = await db.from('settings').select('config')
      .eq('tenant_id', tenant).eq('type', 'general').maybeSingle();
    const cfg: any = (data as any)?.config ?? {};
    cfg.notify_phone = String(b?.phone ?? '').trim();
    const { error } = await db.from('settings').upsert(
      { tenant_id: tenant, type: 'general', config: cfg, updated_at: new Date().toISOString() },
      { onConflict: 'tenant_id,type' },
    );
    if (error) throw new Error(error.message);
    return ok(c, { ok: true, notify_phone: cfg.notify_phone });
  } catch (err: any) { return fail(c, err.message, 500); }
});

// ════════════════════════════════════════════════════════════════════════════
// Pagos de proveedores de la PLATAFORMA (ColónClick). Registro interno del Panel
// Admin — global (no por tenant). Solo owner/admin. Tabla `vendor_payments`.
// ════════════════════════════════════════════════════════════════════════════

// GET /admin/vendor-payments — lista completa ordenada por vencimiento.
admin.get('/vendor-payments', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const { data, error } = await db.from('vendor_payments')
      .select('*')
      .order('paid', { ascending: true })
      .order('due_date', { ascending: true, nullsFirst: false });
    if (error) throw new Error(error.message);
    return ok(c, data ?? []);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /admin/vendor-payments — crear.
admin.post('/vendor-payments', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const b = await c.req.json().catch(() => ({}));
    if (!String(b?.vendor ?? '').trim()) return fail(c, 'El proveedor es obligatorio', 400);
    const row = {
      vendor: String(b.vendor).trim(),
      concept: b.concept ? String(b.concept).trim() : null,
      amount: Number(b.amount ?? 0),
      currency: b.currency === 'USD' ? 'USD' : 'CRC',
      due_date: b.due_date || null,
      paid: !!b.paid,
      paid_date: b.paid ? (b.paid_date || new Date().toISOString().slice(0, 10)) : null,
      recurring: b.recurring === 'monthly' || b.recurring === 'yearly' ? b.recurring : null,
      notes: b.notes ? String(b.notes).trim() : null,
    };
    const { data, error } = await db.from('vendor_payments').insert(row).select('*').single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// PUT /admin/vendor-payments/:id — editar.
admin.put('/vendor-payments/:id', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const id = c.req.param('id');
    const b = await c.req.json().catch(() => ({}));
    const patch: any = { updated_at: new Date().toISOString() };
    if (b.vendor !== undefined) patch.vendor = String(b.vendor).trim();
    if (b.concept !== undefined) patch.concept = b.concept ? String(b.concept).trim() : null;
    if (b.amount !== undefined) patch.amount = Number(b.amount ?? 0);
    if (b.currency !== undefined) patch.currency = b.currency === 'USD' ? 'USD' : 'CRC';
    if (b.due_date !== undefined) patch.due_date = b.due_date || null;
    if (b.recurring !== undefined) patch.recurring = (b.recurring === 'monthly' || b.recurring === 'yearly') ? b.recurring : null;
    if (b.notes !== undefined) patch.notes = b.notes ? String(b.notes).trim() : null;
    if (b.paid !== undefined) {
      patch.paid = !!b.paid;
      patch.paid_date = b.paid ? (b.paid_date || new Date().toISOString().slice(0, 10)) : null;
    }
    const { data, error } = await db.from('vendor_payments').update(patch).eq('id', id).select('*').single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /admin/vendor-payments/:id/pay — marcar como pagado (fecha opcional).
admin.post('/vendor-payments/:id/pay', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const id = c.req.param('id');
    const b = await c.req.json().catch(() => ({}));
    const paid_date = b?.paid_date || new Date().toISOString().slice(0, 10);
    const { data, error } = await db.from('vendor_payments')
      .update({ paid: true, paid_date, updated_at: new Date().toISOString() })
      .eq('id', id).select('*').single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// POST /admin/vendor-payments/:id/unpay — revertir a pendiente.
admin.post('/vendor-payments/:id/unpay', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const id = c.req.param('id');
    const { data, error } = await db.from('vendor_payments')
      .update({ paid: false, paid_date: null, updated_at: new Date().toISOString() })
      .eq('id', id).select('*').single();
    if (error) throw new Error(error.message);
    return ok(c, data);
  } catch (err: any) { return fail(c, err.message, 500); }
});

// DELETE /admin/vendor-payments/:id
admin.delete('/vendor-payments/:id', async (c) => {
  if (!isAdminRole(c)) return fail(c, 'forbidden', 403);
  try {
    const id = c.req.param('id');
    const { error } = await db.from('vendor_payments').delete().eq('id', id);
    if (error) throw new Error(error.message);
    return ok(c, { deleted: true });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * GET /infra-usage — cuánto estamos usando de Supabase y de Vercel.
 *
 * Es una medición cara (cuenta las cien tablas y pesa todos los archivos),
 * así que se guarda un rato: nadie necesita el dato al segundo, y recargar la
 * pantalla tres veces no debería costar trescientas consultas.
 */
let cacheInfra: { en: number; datos: any } | null = null;
const INFRA_TTL = 10 * 60_000;

/**
 * GET /puntos — LAS DIRECCIONES DE TODOS LOS PROGRAMAS, para armar las piezas.
 *
 * Quien vende el módulo tiene que fabricar cosas físicas para cada negocio: el
 * afiche del mostrador y la calcomanía NFC. Las dos direcciones viven cada una
 * en la pantalla de SU negocio, así que armar las piezas de diez clientes
 * obligaba a entrar a diez cuentas. Acá están todas juntas.
 *
 * El token del tag es un secreto a medias: va impreso dentro de una
 * calcomanía que cualquiera puede leer con el teléfono. Lo único que protege
 * es que no se pueda adivinar el de OTRO negocio — y el sello que pide igual
 * lo aprueba el cajero. Por eso se puede mostrar acá sin problema.
 */
admin.get('/puntos', async (c) => {
  try {
    const { data: progs, error } = await db.from('loyalty_programs')
      .select('*').eq('is_active', true).order('created_at', { ascending: false }).limit(500);
    if (error) {
      if (/loyalty_programs/.test(error.message ?? '')) {
        return ok(c, { items: [], aviso: 'Falta correr la migración 158 (puntos y sellos).' });
      }
      throw new Error(error.message);
    }
    const filas = (progs ?? []) as any[];
    if (filas.length === 0) return ok(c, { items: [] });

    /* Los nombres y las tarjetas, en dos consultas y no en una por programa. */
    const ids = filas.map(p => p.tenant_id);
    const { data: tens } = await db.from('tenants').select('id, name, is_demo').in('id', ids);
    const nombre = new Map((tens ?? []).map((t: any) => [t.id, t]));

    const { data: cards } = await db.from('loyalty_cards')
      .select('program_id, last_activity').in('program_id', filas.map(p => p.id)).limit(20000);
    const hace30 = Date.now() - 30 * 86_400_000;
    const conteo = new Map<string, { total: number; activas: number }>();
    for (const t of ((cards ?? []) as any[])) {
      const c0 = conteo.get(t.program_id) ?? { total: 0, activas: 0 };
      c0.total++;
      if (t.last_activity && new Date(t.last_activity).getTime() > hace30) c0.activas++;
      conteo.set(t.program_id, c0);
    }

    return ok(c, {
      items: filas.map(p => {
        const t = nombre.get(p.tenant_id) as any;
        const c0 = conteo.get(p.id) ?? { total: 0, activas: 0 };
        return {
          tenant_id: p.tenant_id,
          negocio: t?.name ?? p.tenant_id,
          es_demo: !!t?.is_demo,
          programa: p.name,
          modo: p.mode,
          meta: p.mode === 'sellos' ? p.stamps_goal : p.points_goal,
          premio: p.reward_text,
          color: (p.design ?? {})?.color ?? null,
          /* Las dos direcciones, que es a lo que se viene. */
          slug_alta: p.public_slug ?? null,
          token_tag: p.stamp_token ?? null,
          wallet_clase: p.wallet_google_class_id ?? null,
          tarjetas: c0.total,
          activas: c0.activas,
        };
      }),
    });
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.get('/infra-usage', async (c) => {
  try {
    const refrescar = c.req.query('refresh') === '1';
    if (!refrescar && cacheInfra && Date.now() - cacheInfra.en < INFRA_TTL) {
      return ok(c, { ...cacheInfra.datos, desde_cache: true });
    }
    const datos = await medirInfraestructura({ refrescar: refrescar });
    /**
     * El consumo de Resend va en la misma respuesta.
     *
     * Es la pantalla donde se decide si hay que pagar un servicio, y el correo
     * es uno de los tres que se pagan. Y es una consulta barata contra nuestra
     * propia tabla: no justifica otra pantalla ni otra llamada.
     *
     * Si falla, no tumba la medición: se devuelve el resto con el motivo.
     */
    let resend: any;
    try {
      const { usoResend } = await import('../services/resendUso.js');
      resend = await usoResend();
    } catch (e: any) {
      resend = { disponible: false, error: e?.message ?? 'No se pudo contar los correos' };
    }
    const completo = { ...datos, resend };
    cacheInfra = { en: Date.now(), datos: completo };
    return ok(c, { ...completo, desde_cache: false });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * La edición de la página pública cuelga del panel admin, así que hereda su
 * guardia: solo el administrador de la plataforma puede cambiar lo que ve
 * internet.
 */
/**
 * GET /planes-costos — precio de costo contra precio de venta, por plan.
 *
 * Comparte el caché de la medición de infraestructura, que es la parte cara.
 */
let cachePlanes: { en: number; datos: any } | null = null;
admin.get('/planes-costos', async (c) => {
  try {
    if (c.req.query('refresh') !== '1' && cachePlanes && Date.now() - cachePlanes.en < 10 * 60_000) {
      return ok(c, { ...cachePlanes.datos, desde_cache: true });
    }
    const datos = await economiaDeLosPlanes();
    cachePlanes = { en: Date.now(), datos };
    return ok(c, { ...datos, desde_cache: false });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * PUT /planes-costos/ingreso  { plan_id, monto }
 *
 * Declarar cuánto deja POR NEGOCIO Y POR MES un plan que el sistema tiene en
 * ₡0. Pasa con los vitalicios y con lo que se cobra por fuera —una bolsa de
 * facturas, un arreglo aparte—: el sistema no tiene cómo saberlo y los
 * mostraba como un lastre cuando en realidad son entrada de plata.
 *
 * Es información comercial, no configuración del producto: se guarda aparte
 * y NO cambia lo que se le cobra a ningún cliente.
 */
admin.put('/planes-costos/ingreso', async (c) => {
  try {
    const b = await c.req.json().catch(() => ({} as any));
    const planId = String(b?.plan_id ?? '');
    if (!planId) return fail(c, 'Falta el plan', 422);
    const monto = Number(b?.monto);
    if (!Number.isFinite(monto) || monto < 0) return fail(c, 'El monto tiene que ser un número de cero para arriba', 422);

    const cfg: any = (await leerGlobal<any>('plan-ingresos')) ?? {};
    // Monto 0 = borrar lo declarado y volver al precio del plan.
    if (monto === 0) delete cfg[planId]; else cfg[planId] = monto;

    if (!(await guardarGlobal('plan-ingresos', cfg))) {
      return fail(c, 'No se pudo guardar. ¿Corriste la migración 120? Crea la tabla global_settings.', 500);
    }
    cachePlanes = null;          // el cálculo cambió: que se vuelva a hacer
    return ok(c, { guardado: true, declarado: cfg[planId] ?? null });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * PUT /costos-fijos  { fe_usd?, fe_incluidos?, fe_extra_crc?, vercel_usd?, supabase_usd? }
 *
 * Lo que se paga por mes. Son datos de TUS suscripciones: el sistema puede
 * medir cuánto se consume, pero no tiene forma de saber qué plan contrataste
 * ni cuánto te cuesta. Deducirlo del consumo fue justamente el error que
 * tenía esto antes: calculaba Supabase en cero porque el uso cabía en el plan
 * gratuito, cuando en realidad se estaba pagando Pro.
 */
admin.put('/costos-fijos', async (c) => {
  try {
    const b = await c.req.json().catch(() => ({} as any));
    const num = (v: any) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined);

    const fijos: any = (await leerGlobal<any>('costos-fijos')) ?? {};
    if (num(b?.vercel_usd) !== undefined) fijos.vercel_usd = num(b.vercel_usd);
    if (num(b?.supabase_usd) !== undefined) fijos.supabase_usd = num(b.supabase_usd);
    if (!(await guardarGlobal('costos-fijos', fijos))) {
      return fail(c, 'No se pudo guardar. ¿Corriste la migración 121?', 500);
    }

    // El proveedor de FE vive en su propia clave porque además de precio
    // tiene bolsa y costo por documento.
    const fe: any = (await leerGlobal<any>('costo-fe')) ?? {};
    let tocoFE = false;
    if (num(b?.fe_usd) !== undefined) { fe.mensual_usd = num(b.fe_usd); tocoFE = true; }
    if (num(b?.fe_incluidos) !== undefined) { fe.incluidos = num(b.fe_incluidos); tocoFE = true; }
    if (num(b?.fe_extra_crc) !== undefined) { fe.extra_crc = num(b.fe_extra_crc); tocoFE = true; }
    if (tocoFE && !(await guardarGlobal('costo-fe', fe))) {
      return fail(c, 'No se pudo guardar el costo de facturación electrónica', 500);
    }

    cachePlanes = null;   // el cálculo cambió
    return ok(c, { guardado: true, fijos, fe });
  } catch (err: any) { return fail(c, err.message, 500); }
});

/**
 * POST /planes-costos/publicar  { plan_id }
 *
 * Manda un plan a la página pública: lo agrega a los artículos del borrador
 * con su precio y sus módulos REALES. Va al borrador y no a lo publicado, a
 * propósito: que un clic acá cambie lo que ve internet sin una revisión sería
 * demasiado fácil de hacer sin querer.
 */
admin.post('/planes-costos/publicar', async (c) => {
  try {
    const { plan_id } = await c.req.json().catch(() => ({} as any));
    if (!plan_id) return fail(c, 'Falta el plan', 422);

    const { data: plan } = await db.from('subscription_plans')
      .select('name, price, billing_cycle, features, description').eq('id', plan_id).maybeSingle();
    if (!plan) return fail(c, 'Plan no encontrado', 404);
    const p: any = plan;

    const { data: fila } = await db.from('landing_content')
      .select('draft').eq('key', 'default').maybeSingle();
    const borrador: any = (fila as any)?.draft ?? {};
    const productos: any[] = Array.isArray(borrador.productos) ? borrador.productos : [];

    const precio = Number(p.price ?? 0);
    const ciclo = String(p.billing_cycle ?? '').toLowerCase();
    const esAnual = ciclo.includes('year') || ciclo.includes('anual');
    const esVitalicio = ciclo.includes('life') || ciclo.includes('vitalic');

    /**
     * El precio anual se PROPONE, no se inventa.
     *
     * Si el plan ya se cobra por año, ese es el anual y el mensual sale de
     * dividirlo. Si se cobra por mes, se propone el año con dos meses de
     * regalo —el descuento habitual— pero queda en el BORRADOR para que se
     * revise: cuánto descuento dar es una decisión comercial, no una fórmula.
     */
    const mensual = esAnual ? Math.round(precio / 12) : precio;
    const anual = esAnual ? precio : Math.round(precio * 10);
    // ₡ y no ¢: esto se muestra en la página web, no en un PDF.
    const fmt = (n: number) => `₡${n.toLocaleString('es-CR')}`;

    const nuevo = {
      nombre: p.name,
      precio: esVitalicio
        ? (precio > 0 ? `${fmt(precio)} una vez` : '')
        : (mensual > 0 ? `${fmt(mensual)}/mes` : ''),
      precio_anual: esVitalicio || anual <= 0 ? '' : `${fmt(anual)}/año`,
      ahorro: esVitalicio || anual <= 0 || mensual <= 0
        ? '' : `Ahorrás ${fmt(mensual * 12 - anual)}`,
      descripcion: String(p.description ?? '').trim(),
      incluye: planFeatureLabels(p.features),
      destacado: false,
      imagen: '',
    };

    // Si ya estaba, se actualiza en su lugar: publicarlo dos veces no debe
    // dejar la página con el mismo plan repetido.
    const i = productos.findIndex(x => String(x?.nombre ?? '').toLowerCase() === String(p.name).toLowerCase());
    if (i >= 0) productos[i] = { ...productos[i], ...nuevo, imagen: productos[i].imagen ?? '' };
    else productos.push(nuevo);

    const { error } = await db.from('landing_content').upsert(
      { key: 'default', draft: { ...borrador, productos }, updated_at: new Date().toISOString() },
      { onConflict: 'key' },
    );
    if (error) throw new Error(error.message);
    return ok(c, { agregado: i < 0, actualizado: i >= 0, articulo: nuevo });
  } catch (err: any) { return fail(c, err.message, 500); }
});

admin.route('/landing', landingAdmin);

/**
 * Los anuncios cuelgan del panel admin, así que heredan su guardia: le
 * escriben por WhatsApp a clientes reales y eso no lo puede disparar
 * cualquiera.
 */
admin.route('/anuncios', anuncios);

/**
 * POST /analizar-plan  { mensaje }
 *
 * El chat para pensar un plan antes de sacarlo. Se escribe en español —«un
 * plan de ₡8.000 con inventario y facturación»— y contesta qué tiene de bueno
 * y qué de malo, con los números del negocio.
 *
 * Los números NO pasan por el modelo. Un modelo contesta cosas ciertas y
 * genéricas —«considerá el valor percibido»— que ya se saben; lo que cambia
 * una decisión es saber que a ese precio hay once clientes pagando más que se
 * cambiarían. Eso sale de la base. Con la IA encendida, el modelo redacta el
 * cierre; el análisis sigue saliendo de acá.
 */
admin.post('/analizar-plan', async (c) => {
  try {
    const { mensaje } = await c.req.json().catch(() => ({ mensaje: '' }));
    const texto = String(mensaje ?? '').trim();
    if (!texto) return fail(c, 'Escribí qué plan querés analizar', 422);

    const analisis = await analizarPlan(texto);

    if (modoIA() === 'real' && analisis.entendido.precio) {
      const redactado = await pedirAlModelo({
        sistema: 'Sos un asesor comercial de un sistema de punto de venta en Costa Rica. '
          + 'Te paso un análisis YA CALCULADO con datos reales. Escribí un cierre de tres '
          + 'líneas en español de Costa Rica. NO inventes ningún número: usá solo los que te doy.',
        mensaje: `Propuesta: ${texto}\nA favor: ${analisis.bueno.join(' | ')}\n`
          + `En contra: ${analisis.malo.join(' | ')}\nNúmeros: ${JSON.stringify(analisis.numeros)}`,
        maxTokens: 220,
      });
      if (redactado && redactado.trim()) analisis.veredicto = redactado.trim();
    }

    return ok(c, respuestaIA(analisis));
  } catch (err: any) { return fail(c, err.message, 500); }
});

export default admin;
