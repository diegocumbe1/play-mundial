"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { esSuperadmin, getMembership } from "@/lib/auth";
import { ESTADOS_TENANT_BLOQUEADO } from "@/lib/errores";
import { formatFechaHoraCO } from "@/lib/fecha-co";
import {
  borrarSalaMarcador,
  crearSalaMarcador,
  enlacesMarcador,
  leerEstadoSala,
  leerMarcador,
  marcadorDisponible,
  probarVozMarcador,
  reiniciarSalaMarcador,
  sincronizarPatrocinadoresMarcador,
  salaDePartido,
  sincronizarNombresMarcador,
  type MarcadorLeido,
} from "@/lib/marcador-externo";
import { fraseDePrueba, limpiarOpcionesMarcador, type OpcionesMarcador } from "@/lib/marcador-voz";
import {
  choquePartido,
  leerRestricciones,
  restriccionesSchema,
  tieneRestricciones,
  type RestriccionesEquipo,
} from "@/lib/torneo-restricciones";
import {
  avisarEnVivo,
  avisarPartidosNuevos,
  guardarConstanciaJuez,
} from "@/lib/torneo-avisos";
import {
  cargarPartidoEnCanal,
  liberarCanal,
  recargarPartidoActual,
  regenerarSalaCanal,
  salaDeCanal,
  siguienteDeCancha,
  type CanalMarcador,
} from "@/lib/canal-marcador";
import { patrocinadoresPublicos, patrociniosParaMarcador } from "@/lib/patrocinadores-db";
import { resolverActivacion } from "@/lib/planes";
import { habilitarProductosIniciales, tieneProductoHabilitado } from "@/lib/productos";
import {
  calcularDashboardTorneo,
  construirEquiposPublicos,
  equiposVigentes,
  ESTADOS_TORNEO_PUBLICOS,
  formatCOP,
  saldoEquipo,
  premiosOrdenados,
  validarViabilidadTorneo,
} from "@/lib/torneos";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import {
  armarGrupos,
  armarLlave,
  asignarHorarios,
  calcularTabla,
  categoriaInicial,
  destinoEnLlave,
  validarSets,
  crucesConsolacion,
  crucesEliminatoria,
  equiposConsolacion,
  esConsolacion,
  esLlavePrincipal,
  rondasConsolacion,
  faseEliminatoria,
  fechaColombia,
  leerOrigen,
  proponerProgramacion,
  rngConSemilla,
  sembradosDesdeGrupos,
  siguienteFase,
  simularEnVivo,
  simularPartido,
  todosContraTodos,
} from "@/lib/torneo-fixture";
import {
  erroresPlantilla,
  jugadorInputSchema,
  jugadorPublicoSchema,
  normalizarDocumento,
  type JugadorInput,
} from "@/lib/torneo-jugadores";
import {
  generarReglamento,
  leerReglas,
  inscripcionCategoria,
  leerConfigPlantilla,
  PLANTILLA_VOLEIPLAYA,
  reglasSchema,
  type ConfigPlantilla,
} from "@/lib/torneo-reglas";
import type {
  ActionResult,
  AlertaTorneo,
  CategoriaTorneo,
  CategoriaTorneoPublica,
  DashboardTorneo,
  Encuentro,
  EncuentroPublico,
  EstadoEncuentro,
  FaseEncuentro,
  EquipoTorneo,
  EquipoTorneoPublico,
  GastoTorneo,
  IngresoTorneo,
  PatrocinadorPublico,
  PatrocinadorTorneo,
  JugadorTorneo,
  Membership,
  PagoEquipoTorneo,
  PlataformaPagoConfig,
  PremioTorneo,
  PremioTorneoPublico,
  TenantPagoConfig,
  Torneo,
  TorneoPublico,
} from "@/types";

/**
 * Server Actions de la vertical de torneos. Reglas clave (las mismas de rifas):
 * - Toda mutación valida sesión, membresía y que el tenant tenga habilitado el
 *   producto `torneos`. Ocultar la tarjeta no basta: una Server Function se
 *   puede invocar por POST directo.
 * - Todo lo PÚBLICO (ver torneo, inscribir equipo) pasa por service role y
 *   devuelve solo un corte seguro: nunca responsable, teléfono, correo,
 *   comprobante ni montos de otros equipos.
 * - `activarTorneo` aplica plan/cuota/cobro mediante el servicio común.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function slugify(nombre: string): string {
  const base = nombre
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // quita acentos/diacríticos
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const sufijo = crypto.randomUUID().slice(0, 6);
  return `${base || "torneo"}-${sufijo}`;
}

type Acceso =
  | { ok: true; membership: Membership }
  | { ok: false; error: string };

/** Sesión + membresía + producto `torneos` habilitado. El superadmin pasa siempre. */
async function accesoTorneos(): Promise<Acceso> {
  const membership = await getMembership();
  if (!membership) return { ok: false, error: "Sin sesión" };
  if (membership.rol === "superadmin") return { ok: true, membership };

  const habilitado = await tieneProductoHabilitado(membership.tenant_id, "torneos");
  if (!habilitado) {
    return {
      ok: false,
      error: "Tu cuenta no tiene habilitado el módulo de torneos deportivos",
    };
  }
  return { ok: true, membership };
}

/** Cuántos torneos lleva el organizador y cuántos puede crear (sin demos). */
interface CupoTorneos {
  usados: number;
  /** `null` = sin límite. */
  max: number | null;
  puedeCrear: boolean;
}

async function cupoTorneosTenant(tenantId: string): Promise<CupoTorneos> {
  const svc = createServiceRoleClient();
  const [{ data: tenant }, { count }] = await Promise.all([
    svc.from("tenants").select("max_torneos").eq("id", tenantId).maybeSingle(),
    svc
      .from("torneos")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", tenantId)
      .eq("es_demo", false),
  ]);
  // Sin fila o sin la columna todavía: se aplica el valor por defecto (1).
  const fila = tenant as { max_torneos?: number | null } | null;
  const max = fila && "max_torneos" in fila ? (fila.max_torneos ?? null) : 1;
  const usados = count ?? 0;
  return { usados, max, puedeCrear: max === null || usados < max };
}

/**
 * Cupo del usuario actual, para que la UI oculte "Nuevo torneo" cuando ya
 * llegó al tope. El superadmin no tiene tope.
 */
export async function getCupoTorneos(): Promise<CupoTorneos | null> {
  const membership = await getMembership();
  if (!membership) return null;
  if (membership.rol === "superadmin") return { usados: 0, max: null, puedeCrear: true };
  return cupoTorneosTenant(membership.tenant_id);
}

/** Trae el torneo verificando que el usuario pueda administrarlo. */
async function torneoDelUsuario(
  id: string,
  membership: Membership,
): Promise<Torneo | null> {
  const svc = createServiceRoleClient();
  const { data } = await svc.from("torneos").select("*").eq("id", id).maybeSingle();
  const torneo = (data as Torneo | null) ?? null;
  if (!torneo) return null;
  if (membership.rol !== "superadmin" && torneo.tenant_id !== membership.tenant_id) {
    return null;
  }
  return torneo;
}

/** ¿Ese estado de cuenta significa que el superadmin bloqueó al organizador? */
function esEstadoBloqueado(estado: string | undefined): boolean {
  return (ESTADOS_TENANT_BLOQUEADO as readonly string[]).includes(estado ?? "");
}

function revalidarTorneo(torneo: Pick<Torneo, "id" | "slug_publico">): void {
  revalidatePath("/admin/torneos");
  revalidatePath(`/admin/torneos/${torneo.id}`);
  revalidatePath(`/t/${torneo.slug_publico}`);
}

/** La categoría, solo si pertenece al torneo indicado. */
async function categoriaDelTorneo(
  torneoId: string,
  categoriaId: string,
): Promise<CategoriaTorneo | null> {
  const svc = createServiceRoleClient();
  const { data } = await svc
    .from("categorias_torneo")
    .select("*")
    .eq("id", categoriaId)
    .eq("torneo_id", torneoId)
    .maybeSingle();
  return (data as CategoriaTorneo | null) ?? null;
}

// ---------------------------------------------------------------------------
// Esquemas
// ---------------------------------------------------------------------------
const fechaOpcional = z.string().trim().min(1).nullable().optional();

const torneoSchema = z
  .object({
    nombre: z.string().trim().min(1, "El nombre es obligatorio"),
    deporte: z.string().trim().min(1, "Indica el deporte"),
    modalidad: z.string().trim().nullable().optional(),
    categoria: z.string().trim().nullable().optional(),
    rama: z.string().trim().nullable().optional(),
    formato: z.enum([
      "todos_contra_todos",
      "eliminacion_directa",
      "grupos_eliminacion",
      "personalizado",
    ]),
    ciudad: z.string().trim().nullable().optional(),
    escenario: z.string().trim().nullable().optional(),
    direccion: z.string().trim().nullable().optional(),
    fecha_inicio: fechaOpcional,
    fecha_fin: fechaOpcional,
    cierre_inscripciones: fechaOpcional,
    cupo_equipos: z
      .number()
      .int()
      .min(2, "El cupo debe ser de al menos 2 equipos")
      .max(256, "El cupo máximo es de 256 equipos"),
    minimo_equipos: z.number().int().min(2).nullable().optional(),
    jugadores_por_equipo: z.number().int().min(1).nullable().optional(),
    duracion_partido_minutos: z.number().int().min(1).nullable().optional(),
    cantidad_canchas: z.number().int().min(1).default(1),
    valor_inscripcion: z.number().int().min(0),
    reglamento: z.string().trim().nullable().optional(),
    premiacion_descripcion: z.string().trim().nullable().optional(),
    tema: z.string().trim().default("clasico"),
    /** Solo superadmin: delegar el torneo a otro organizador. */
    tenant_id: z.string().uuid().nullable().optional(),
  })
  .refine(
    (d) => d.minimo_equipos == null || d.minimo_equipos <= d.cupo_equipos,
    { message: "El mínimo de equipos no puede superar el cupo", path: ["minimo_equipos"] },
  )
  .refine(
    (d) => !d.fecha_inicio || !d.fecha_fin || d.fecha_inicio <= d.fecha_fin,
    { message: "La fecha de fin no puede ser anterior al inicio", path: ["fecha_fin"] },
  );

const equipoSchema = z.object({
  nombre: z.string().trim().min(1, "El nombre del equipo es obligatorio"),
  /** Opcional al registrar desde el panel: la plantilla se puede completar después. */
  jugadores: z.array(jugadorInputSchema).optional(),
  categoria_id: z.string().uuid().nullable().optional(),
  escudo_url: z.string().trim().nullable().optional(),
  responsable_nombre: z.string().trim().nullable().optional(),
  responsable_telefono: z.string().trim().nullable().optional(),
  responsable_correo: z.string().trim().email("Correo inválido").nullable().optional(),
  cantidad_jugadores: z.number().int().min(1).nullable().optional(),
  monto_inscripcion: z.number().int().min(0).nullable().optional(),
  estado: z
    .enum(["pendiente", "confirmado", "rechazado", "retirado"])
    .default("pendiente"),
  /** Qué falta verificar del equipo. `null` = revisado; ausente = no se toca. */
  nota_revision: z.string().trim().nullable().optional(),
  /** Cuándo puede jugar. `null` = sin restricciones; ausente = no se toca. */
  restricciones_horario: restriccionesSchema.nullable().optional(),
});

const premioSchema = z.object({
  puesto: z.number().int().min(1, "El puesto empieza en 1"),
  tipo: z.enum(["valor", "producto"]),
  descripcion: z.string().trim().min(1, "Describe qué se lleva ese puesto"),
  valor: z.number().int().min(0).nullable().optional(),
});

const gastoSchema = z.object({
  categoria: z.string().trim().min(1, "Elige una categoría"),
  descripcion: z.string().trim().nullable().optional(),
  cantidad: z.number().min(0).nullable().optional(),
  valor_unitario: z.number().int().min(0).nullable().optional(),
  valor_total: z.number().int().min(0, "El valor no puede ser negativo"),
  pagado: z.boolean().default(false),
  proveedor: z.string().trim().nullable().optional(),
});

const pagoEquipoSchema = z.object({
  /** Parte pagada en efectivo (0 si nada). */
  efectivo: z.number().int().min(0).default(0),
  /** Parte pagada por transferencia (0 si nada). */
  transferencia: z.number().int().min(0).default(0),
  nota: z.string().trim().max(200).nullable().optional(),
  comprobante_url: z.string().trim().nullable().optional(),
});

// ---------------------------------------------------------------------------
// Lectura (owner)
// ---------------------------------------------------------------------------
/** Torneos del tenant del usuario (el superadmin ve todos, vía RLS). */
export async function getTorneos(): Promise<ActionResult<Torneo[]>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("torneos")
    .select("*")
    .order("created_at", { ascending: false });

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data as Torneo[]) ?? [] };
}

/** Métricas resumidas para pintar la lista sin abrir cada torneo. */
export interface ResumenListaTorneo {
  equipos: number;
  ingresosEsperados: number;
  utilidadProyectada: number;
}

/**
 * Torneos del tenant + sus métricas clave. Trae equipos y gastos de todos los
 * torneos en dos consultas (no una por torneo) y agrupa en memoria.
 */
export async function getTorneosConResumen(): Promise<
  ActionResult<{ torneos: Torneo[]; resumenes: Record<string, ResumenListaTorneo> }>
> {
  const res = await getTorneos();
  if (!res.success) return { success: false, error: res.error };

  const torneos = res.data;
  if (torneos.length === 0) {
    return { success: true, data: { torneos, resumenes: {} } };
  }

  const ids = torneos.map((t) => t.id);
  const svc = createServiceRoleClient();
  const [{ data: equiposData }, { data: gastosData }] = await Promise.all([
    svc.from("equipos_torneo").select("*").in("torneo_id", ids),
    svc.from("gastos_torneo").select("*").in("torneo_id", ids),
  ]);

  const equipos = (equiposData as EquipoTorneo[]) ?? [];
  const gastos = (gastosData as GastoTorneo[]) ?? [];

  const resumenes: Record<string, ResumenListaTorneo> = {};
  for (const torneo of torneos) {
    const dash = calcularDashboardTorneo(
      torneo,
      equipos.filter((e) => e.torneo_id === torneo.id),
      gastos.filter((g) => g.torneo_id === torneo.id),
    );
    resumenes[torneo.id] = {
      equipos: dash.equiposRegistrados,
      ingresosEsperados: dash.ingresosProyectados,
      utilidadProyectada: dash.utilidadProyectada,
    };
  }

  return { success: true, data: { torneos, resumenes } };
}

export interface TorneoDetalle {
  torneo: Torneo;
  equipos: EquipoTorneo[];
  gastos: GastoTorneo[];
  premios: PremioTorneo[];
  categorias: CategoriaTorneo[];
  encuentros: Encuentro[];
  pagos: PagoEquipoTorneo[];
  jugadores: JugadorTorneo[];
  /** Otros ingresos (arbitraje, patrocinios…). */
  ingresos: IngresoTorneo[];
  patrocinadores: PatrocinadorTorneo[];
  /** El superadmin le habilitó los patrocinadores a este organizador. */
  patrociniosHabilitados: boolean;
  dashboard: DashboardTorneo;
  alertas: AlertaTorneo[];
}

/** Torneo + equipos + gastos + premios + métricas. Solo el organizador. */
export async function getTorneo(id: string): Promise<ActionResult<TorneoDetalle>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(id, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const svc = createServiceRoleClient();
  const [
    { data: equipos },
    { data: gastos },
    { data: premios },
    { data: categorias },
    { data: encuentros },
    { data: pagos },
    { data: jugadores },
  ] = await Promise.all([
    svc.from("equipos_torneo").select("*").eq("torneo_id", id).order("created_at"),
    svc.from("gastos_torneo").select("*").eq("torneo_id", id).order("created_at"),
    svc.from("premios_torneo").select("*").eq("torneo_id", id).order("puesto"),
    svc.from("categorias_torneo").select("*").eq("torneo_id", id).order("orden"),
    svc.from("encuentros").select("*").eq("torneo_id", id).order("programado_at").order("orden"),
    svc.from("pagos_equipo_torneo").select("*").eq("torneo_id", id).order("fecha", { ascending: false }),
    svc.from("jugadores_torneo").select("*").eq("torneo_id", id).order("orden"),
  ]);
  const [{ data: ingresos }, { data: patrocinadores }, habilitaPatrocinios] = await Promise.all([
    svc.from("ingresos_torneo").select("*").eq("torneo_id", id).order("fecha", { ascending: false }),
    svc.from("patrocinadores_torneo").select("*").eq("torneo_id", id).order("orden").order("created_at"),
    patrociniosHabilitados(torneo.tenant_id),
  ]);
  const listaIngresos = (ingresos as IngresoTorneo[]) ?? [];

  const listaEquipos = (equipos as EquipoTorneo[]) ?? [];
  const listaGastos = (gastos as GastoTorneo[]) ?? [];
  const listaPremios = (premios as PremioTorneo[]) ?? [];
  const listaCategorias = (categorias as CategoriaTorneo[]) ?? [];

  return {
    success: true,
    data: {
      torneo,
      equipos: listaEquipos,
      gastos: listaGastos,
      premios: listaPremios,
      categorias: listaCategorias,
      encuentros: (encuentros as Encuentro[]) ?? [],
      pagos: (pagos as PagoEquipoTorneo[]) ?? [],
      jugadores: (jugadores as JugadorTorneo[]) ?? [],
      ingresos: listaIngresos,
      // Inhabilitados por el superadmin: ni el panel ni los patrocinios de ingresos los ven.
      patrocinadores: habilitaPatrocinios ? ((patrocinadores as PatrocinadorTorneo[]) ?? []) : [],
      patrociniosHabilitados: habilitaPatrocinios,
      dashboard: calcularDashboardTorneo(torneo, listaEquipos, listaGastos, listaCategorias, listaPremios, listaIngresos),
      alertas: validarViabilidadTorneo(torneo, listaEquipos, listaGastos, listaPremios, Date.now(), listaCategorias, listaIngresos),
    },
  };
}

/** Premios por puesto de un torneo. */
export async function getPremiosTorneo(
  torneoId: string,
): Promise<ActionResult<PremioTorneo[]>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const svc = createServiceRoleClient();
  const { data, error } = await svc
    .from("premios_torneo")
    .select("*")
    .eq("torneo_id", torneoId)
    .order("puesto");

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data as PremioTorneo[]) ?? [] };
}

/**
 * Reemplaza la premiación completa del torneo. Se envía la lista entera (1°,
 * 2°, 3°…) y esta acción la vuelve a numerar en orden para que nunca queden
 * huecos ni puestos repetidos.
 */
export async function guardarPremiosTorneo(
  torneoId: string,
  premios: z.infer<typeof premioSchema>[],
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const parsed = z.array(premioSchema).safeParse(premios);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }

  // Solo la premiación general: la de cada categoría se guarda con sus categorías.
  const svc = createServiceRoleClient();
  await svc.from("premios_torneo").delete().eq("torneo_id", torneoId).is("categoria_id", null);

  if (parsed.data.length > 0) {
    const ordenados = [...parsed.data].sort((a, b) => a.puesto - b.puesto);
    const { error } = await svc.from("premios_torneo").insert(
      ordenados.map((p, i) => ({
        torneo_id: torneoId,
        tenant_id: torneo.tenant_id,
        categoria_id: null,
        puesto: i + 1, // renumera: 1°, 2°, 3°… sin huecos
        tipo: p.tipo,
        descripcion: p.descripcion,
        valor: p.tipo === "valor" ? (p.valor ?? 0) : null,
      })),
    );
    if (error) return { success: false, error: error.message };
  }

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/** Equipos inscritos de un torneo (con datos de contacto: solo organizador). */
export async function getEquiposTorneo(
  torneoId: string,
): Promise<ActionResult<EquipoTorneo[]>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const svc = createServiceRoleClient();
  const { data, error } = await svc
    .from("equipos_torneo")
    .select("*")
    .eq("torneo_id", torneoId)
    .order("created_at");

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data as EquipoTorneo[]) ?? [] };
}

/** Gastos de un torneo. Información interna de rentabilidad. */
export async function getGastosTorneo(
  torneoId: string,
): Promise<ActionResult<GastoTorneo[]>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const svc = createServiceRoleClient();
  const { data, error } = await svc
    .from("gastos_torneo")
    .select("*")
    .eq("torneo_id", torneoId)
    .order("created_at");

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data as GastoTorneo[]) ?? [] };
}

/** Métricas financieras del torneo (núcleo puro + alertas de viabilidad). */
export async function getDashboardTorneo(
  torneoId: string,
): Promise<ActionResult<{ dashboard: DashboardTorneo; alertas: AlertaTorneo[] }>> {
  const res = await getTorneo(torneoId);
  if (!res.success) return { success: false, error: res.error };
  return {
    success: true,
    data: { dashboard: res.data.dashboard, alertas: res.data.alertas },
  };
}

// ---------------------------------------------------------------------------
// CRUD del torneo (owner)
// ---------------------------------------------------------------------------
/** Crea un torneo en estado borrador para el tenant del usuario. */
export async function crearTorneo(
  input: z.infer<typeof torneoSchema>,
): Promise<ActionResult<{ id: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const parsed = torneoSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }
  const { tenant_id, ...d } = parsed.data;

  // Solo el superadmin puede crear a nombre de otro organizador.
  const tenantId =
    acceso.membership.rol === "superadmin" && tenant_id
      ? tenant_id
      : acceso.membership.tenant_id;

  // Tope de torneos: el organizador solo crea los que el superadmin le habilitó.
  // El superadmin no tiene tope, ni cuando crea a nombre de otro.
  if (acceso.membership.rol !== "superadmin") {
    const cupo = await cupoTorneosTenant(tenantId);
    if (!cupo.puedeCrear) {
      return {
        success: false,
        error: `Tu plan permite ${cupo.max} torneo${cupo.max === 1 ? "" : "s"}. Para crear más, escríbenos y te habilitamos el cupo.`,
      };
    }
  }

  const svc = createServiceRoleClient();
  const { data, error } = await svc
    .from("torneos")
    .insert({
      ...d,
      tenant_id: tenantId,
      slug_publico: slugify(d.nombre),
      estado: "borrador",
    })
    .select("id")
    .single();

  if (error) return { success: false, error: error.message };

  // Delegado a otro organizador: sin el módulo no podría abrir su propio torneo.
  if (tenantId !== acceso.membership.tenant_id) {
    await habilitarProductosIniciales(tenantId, ["torneos"]);
  }

  revalidatePath("/admin/torneos");
  return { success: true, data: { id: (data as { id: string }).id } };
}

/**
 * Pasa un torneo y todo lo suyo a otro organizador. Solo superadmin. El enlace
 * público no cambia, pero desde ahí se muestran los datos de cobro del nuevo.
 *
 * Quedan donde están los cobros ya pagados (los pagó el organizador anterior),
 * el cupo gratis que consumió y las suscripciones de avisos, que son de cada
 * dispositivo. El torneo se mueve de último: si algo falla a mitad de camino,
 * sigue siendo del organizador anterior y se puede reintentar.
 */
export async function reasignarTorneo(
  torneoId: string,
  tenantId: string,
): Promise<ActionResult> {
  const membership = await getMembership();
  if (membership?.rol !== "superadmin") {
    return { success: false, error: "Solo el superadmin puede reasignar torneos" };
  }

  const svc = createServiceRoleClient();
  const torneo = await torneoDelUsuario(torneoId, membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const { data: destino } = await svc
    .from("tenants")
    .select("estado")
    .eq("id", tenantId)
    .maybeSingle();
  if ((destino as { estado: string } | null)?.estado !== "activo") {
    return { success: false, error: "Ese organizador no está activo" };
  }

  for (const tabla of [
    "equipos_torneo",
    "gastos_torneo",
    "premios_torneo",
    "categorias_torneo",
    "encuentros",
    "pagos_equipo_torneo",
    "jugadores_torneo",
  ]) {
    const { error } = await svc.from(tabla).update({ tenant_id: tenantId }).eq("torneo_id", torneoId);
    if (error) return { success: false, error: error.message };
  }

  // Lo que falta por pagar ahora lo debe el nuevo responsable.
  const { error: errCobros } = await svc
    .from("cobros")
    .update({ tenant_id: tenantId })
    .eq("torneo_id", torneoId)
    .eq("estado", "pendiente");
  if (errCobros) return { success: false, error: errCobros.message };

  await habilitarProductosIniciales(tenantId, ["torneos"]);

  const { error } = await svc.from("torneos").update({ tenant_id: tenantId }).eq("id", torneoId);
  if (error) return { success: false, error: error.message };

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/** Actualiza la configuración de un torneo. */
export async function actualizarTorneo(
  id: string,
  input: z.infer<typeof torneoSchema>,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(id, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const parsed = torneoSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }
  const { tenant_id: _ignorado, ...d } = parsed.data;
  void _ignorado; // reasignar el torneo es otra acción, no un efecto del formulario

  // No se puede reducir el cupo por debajo de los equipos ya inscritos.
  const svc = createServiceRoleClient();
  const { data: equipos } = await svc
    .from("equipos_torneo")
    .select("*")
    .eq("torneo_id", id);
  const ocupados = equiposVigentes((equipos as EquipoTorneo[]) ?? []).length;
  if (d.cupo_equipos < ocupados) {
    return {
      success: false,
      error: `Ya hay ${ocupados} equipos registrados: el cupo no puede ser menor`,
    };
  }

  const { error } = await svc.from("torneos").update(d).eq("id", id);
  if (error) return { success: false, error: error.message };

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/** Elimina un torneo. Solo si todavía no tiene equipos registrados. */
export async function eliminarTorneo(id: string): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(id, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const svc = createServiceRoleClient();
  const { count } = await svc
    .from("equipos_torneo")
    .select("id", { count: "exact", head: true })
    .eq("torneo_id", id);

  if ((count ?? 0) > 0) {
    return {
      success: false,
      error: "El torneo ya tiene equipos inscritos: cancélalo en vez de borrarlo",
    };
  }

  const { error } = await svc.from("torneos").delete().eq("id", id);
  if (error) return { success: false, error: error.message };

  revalidatePath("/admin/torneos");
  return { success: true, data: undefined };
}

// ---------------------------------------------------------------------------
// Ciclo de vida y monetización
// ---------------------------------------------------------------------------
/**
 * Activa el torneo (borrador → inscripciones) aplicando plan y cuota.
 *
 * Usa el mismo servicio que `activarRifa`: suscripción vigente → capa gratuita
 * → cobro pendiente. Si toca pagar, el torneo sigue en borrador hasta que el
 * superadmin confirme el pago.
 */
export async function activarTorneo(id: string): Promise<
  ActionResult<{
    activado: boolean;
    pendiente?: boolean;
    monto?: number;
    pago?: PlataformaPagoConfig | null;
  }>
> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(id, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  if (torneo.estado !== "borrador") {
    return { success: false, error: "El torneo ya fue activado" };
  }

  // El superadmin publica sin pasar por planes ni cobros (demos, torneos de
  // cortesía, acompañar a un cliente). `cobro_tipo` queda en null: no fue
  // gratis ni pagado, así no consume la cuota gratuita del organizador. Si un
  // intento anterior dejó un cobro pendiente, se anula.
  if (acceso.membership.rol === "superadmin") {
    const svc = createServiceRoleClient();
    await svc
      .from("cobros")
      .update({ estado: "anulado" })
      .eq("torneo_id", id)
      .eq("estado", "pendiente");
    await svc
      .from("torneos")
      .update({
        estado: "inscripciones",
        cobro_tipo: null,
        activado_at: new Date().toISOString(),
      })
      .eq("id", id);
    revalidarTorneo(torneo);
    revalidatePath("/superadmin");
    return { success: true, data: { activado: true } };
  }

  const resolucion = await resolverActivacion({
    tenantId: torneo.tenant_id,
    producto: "torneos",
    entidadId: torneo.id,
    tamano: torneo.cupo_equipos,
  });

  const svc = createServiceRoleClient();
  if (resolucion.activada) {
    await svc
      .from("torneos")
      .update({
        estado: "inscripciones",
        cobro_tipo: resolucion.cobroTipo,
        activado_at: new Date().toISOString(),
      })
      .eq("id", id);
    revalidarTorneo(torneo);
    return { success: true, data: { activado: true } };
  }

  revalidarTorneo(torneo);
  return {
    success: true,
    data: {
      activado: false,
      pendiente: true,
      monto: resolucion.monto,
      pago: resolucion.pago,
    },
  };
}

/**
 * Abre (o reabre) las inscripciones. Si el torneo aún está en borrador, delega
 * en `activarTorneo` para que pase por el control de plan y cuota.
 */
export async function abrirInscripciones(id: string): Promise<
  ActionResult<{
    activado: boolean;
    pendiente?: boolean;
    monto?: number;
    pago?: PlataformaPagoConfig | null;
  }>
> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(id, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  if (torneo.estado === "borrador") return activarTorneo(id);

  if (torneo.estado === "finalizado" || torneo.estado === "cancelado") {
    return { success: false, error: "Este torneo ya terminó" };
  }

  const svc = createServiceRoleClient();
  const { error } = await svc
    .from("torneos")
    .update({ estado: "inscripciones" })
    .eq("id", id);
  if (error) return { success: false, error: error.message };

  revalidarTorneo(torneo);
  return { success: true, data: { activado: true } };
}

const estadoSchema = z.enum([
  "borrador",
  "inscripciones",
  "programado",
  "en_curso",
  "finalizado",
  "cancelado",
]);

/** Mueve el torneo a otro estado del ciclo de vida (sin volver a borrador). */
export async function cambiarEstadoTorneo(
  id: string,
  estado: z.infer<typeof estadoSchema>,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const parsed = estadoSchema.safeParse(estado);
  if (!parsed.success) return { success: false, error: "Estado inválido" };
  if (parsed.data === "borrador") {
    return { success: false, error: "Un torneo activado no vuelve a borrador" };
  }

  const torneo = await torneoDelUsuario(id, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  if (torneo.estado === "borrador") {
    return { success: false, error: "Actívalo primero para publicarlo" };
  }

  const svc = createServiceRoleClient();
  const { error } = await svc.from("torneos").update({ estado: parsed.data }).eq("id", id);
  if (error) return { success: false, error: error.message };

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/** Cierra el torneo: ya no recibe inscripciones ni cambios de resultado. */
export async function finalizarTorneo(id: string): Promise<ActionResult> {
  return cambiarEstadoTorneo(id, "finalizado");
}

// ---------------------------------------------------------------------------
// Equipos (owner)
// ---------------------------------------------------------------------------
/** Registra un equipo manualmente desde el backoffice. */
export async function crearEquipoTorneo(
  torneoId: string,
  input: z.input<typeof equipoSchema>,
): Promise<ActionResult<{ id: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const parsed = equipoSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }
  const d = parsed.data;

  const svc = createServiceRoleClient();
  const { data: existentes } = await svc
    .from("equipos_torneo")
    .select("*")
    .eq("torneo_id", torneoId);
  const vigentes = equiposVigentes((existentes as EquipoTorneo[]) ?? []);
  if (vigentes.length >= torneo.cupo_equipos) {
    return { success: false, error: "El torneo ya llegó a su cupo de equipos" };
  }
  const categoria = d.categoria_id ? await categoriaDelTorneo(torneoId, d.categoria_id) : null;
  if (d.categoria_id && !categoria) {
    return { success: false, error: "La categoría no pertenece a este torneo" };
  }
  if (
    categoria &&
    vigentes.filter((e) => e.categoria_id === categoria.id).length >= categoria.cupo_equipos
  ) {
    return { success: false, error: `La categoría ${categoria.nombre} ya llegó a su cupo` };
  }
  const jugadores = d.jugadores ?? [];
  if (jugadores.length > 0) {
    const errorPlantilla = await validarPlantilla(torneo, null, categoria, jugadores, true);
    if (errorPlantilla) return { success: false, error: errorPlantilla };
  }

  const { data, error } = await svc
    .from("equipos_torneo")
    .insert({
      torneo_id: torneoId,
      tenant_id: torneo.tenant_id,
      nombre: d.nombre,
      categoria_id: categoria?.id ?? null,
      escudo_url: d.escudo_url ?? null,
      responsable_nombre: d.responsable_nombre ?? null,
      responsable_telefono: d.responsable_telefono ?? null,
      responsable_correo: d.responsable_correo ?? null,
      cantidad_jugadores: jugadores.length || (d.cantidad_jugadores ?? null),
      monto_inscripcion:
        d.monto_inscripcion ??
        (categoria ? inscripcionCategoria(categoria, torneo) : torneo.valor_inscripcion),
      estado: d.estado,
      confirmado_at: d.estado === "confirmado" ? new Date().toISOString() : null,
      // El organizador registra el equipo: el consentimiento lo recoge él.
      consentimiento_datos: true,
    })
    .select("id")
    .single();

  if (error) {
    if (error.code === "23505") {
      return { success: false, error: "Ya hay un equipo con ese nombre en el torneo" };
    }
    return { success: false, error: error.message };
  }

  const equipoId = (data as { id: string }).id;
  if (jugadores.length > 0) {
    const errJugadores = await insertarJugadores(torneo, equipoId, jugadores);
    if (errJugadores) {
      await svc.from("equipos_torneo").delete().eq("id", equipoId);
      return { success: false, error: errJugadores };
    }
  }

  revalidarTorneo(torneo);
  return { success: true, data: { id: equipoId } };
}

// ---------------------------------------------------------------------------
// Plantilla de jugadores
// ---------------------------------------------------------------------------
/**
 * Documentos que este equipo NO puede repetir: los de los demás equipos
 * vigentes del torneo, o solo los de su categoría si el reglamento permite
 * jugar en varias categorías.
 */
async function documentosOcupados(
  torneo: Torneo,
  equipoId: string | null,
  categoriaId: string | null,
): Promise<Set<string>> {
  const reglas = leerReglas(torneo.reglas).participacion;
  const svc = createServiceRoleClient();
  const [{ data: jugadoresData }, { data: equiposData }] = await Promise.all([
    svc.from("jugadores_torneo").select("documento, equipo_id").eq("torneo_id", torneo.id),
    svc.from("equipos_torneo").select("*").eq("torneo_id", torneo.id),
  ]);
  const vigentes = new Map(
    equiposVigentes((equiposData as EquipoTorneo[]) ?? []).map((e) => [e.id, e]),
  );
  const ocupados = new Set<string>();
  for (const j of (jugadoresData as Pick<JugadorTorneo, "documento" | "equipo_id">[]) ?? []) {
    if (j.equipo_id === equipoId) continue;
    const equipo = vigentes.get(j.equipo_id);
    if (!equipo) continue;
    if (reglas.jugador_varias_categorias && equipo.categoria_id !== categoriaId) continue;
    ocupados.add(normalizarDocumento(j.documento));
  }
  return ocupados;
}

/** Valida la plantilla contra las reglas del torneo. Devuelve el primer error o null. */
async function validarPlantilla(
  torneo: Torneo,
  equipoId: string | null,
  categoria: CategoriaTorneo | null,
  jugadores: JugadorInput[],
  /**
   * Panel del organizador: lo que puede completar después (referencia de
   * cliente) no bloquea el guardado. La inscripción pública sí lo exige.
   */
  organizador = false,
): Promise<string | null> {
  const parsed = z.array(jugadorInputSchema).safeParse(jugadores);
  if (!parsed.success) return parsed.error.issues[0].message;
  const errores = erroresPlantilla(
    parsed.data,
    leerReglas(torneo.reglas).participacion,
    {
      minimo: categoria?.jugadores_en_cancha ?? null,
      maximo: categoria?.max_jugadores ?? null,
    },
    await documentosOcupados(torneo, equipoId, categoria?.id ?? null),
    { referenciaOpcional: organizador },
  );
  return errores[0] ?? null;
}

/** Reemplaza la plantilla del equipo (ya validada). */
async function insertarJugadores(
  torneo: Torneo,
  equipoId: string,
  jugadores: JugadorInput[],
): Promise<string | null> {
  const parsed = z.array(jugadorInputSchema).parse(jugadores);
  const svc = createServiceRoleClient();
  await svc.from("jugadores_torneo").delete().eq("equipo_id", equipoId);
  if (parsed.length === 0) return null;
  const { error } = await svc.from("jugadores_torneo").insert(
    parsed.map((j, i) => ({
      tenant_id: torneo.tenant_id,
      torneo_id: torneo.id,
      equipo_id: equipoId,
      nombre: j.nombre,
      documento: j.documento || null,
      genero: j.genero,
      es_externo: j.es_externo,
      es_referente: j.es_referente,
      referencia_cliente: j.es_externo ? null : (j.referencia_cliente ?? null),
      nota_revision: j.nota_revision || null,
      orden: i,
    })),
  );
  if (error) {
    return error.code === "23505" ? "Hay un documento repetido en el equipo" : error.message;
  }
  await svc
    .from("equipos_torneo")
    .update({ cantidad_jugadores: parsed.length })
    .eq("id", equipoId);
  return null;
}

/** El organizador completa o corrige la plantilla de un equipo. */
export async function guardarJugadoresEquipo(
  equipoId: string,
  jugadores: JugadorInput[],
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const dueno = await equipoDelUsuario(equipoId, acceso.membership);
  if (!dueno) return { success: false, error: "Equipo no encontrado" };
  const { equipo, torneo } = dueno;

  const categoria = equipo.categoria_id
    ? await categoriaDelTorneo(torneo.id, equipo.categoria_id)
    : null;
  const errorPlantilla = await validarPlantilla(torneo, equipo.id, categoria, jugadores, true);
  if (errorPlantilla) return { success: false, error: errorPlantilla };

  const err = await insertarJugadores(torneo, equipo.id, jugadores);
  if (err) return { success: false, error: err };

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/** Edita los datos de un equipo inscrito. */
export async function actualizarEquipoTorneo(
  id: string,
  input: z.input<typeof equipoSchema>,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const parsed = equipoSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }
  const d = parsed.data;

  const svc = createServiceRoleClient();
  const { data: equipo } = await svc
    .from("equipos_torneo")
    .select("torneo_id")
    .eq("id", id)
    .maybeSingle();
  if (!equipo) return { success: false, error: "Equipo no encontrado" };

  const torneo = await torneoDelUsuario(
    (equipo as { torneo_id: string }).torneo_id,
    acceso.membership,
  );
  if (!torneo) return { success: false, error: "No autorizado" };
  if (d.categoria_id && !(await categoriaDelTorneo(torneo.id, d.categoria_id))) {
    return { success: false, error: "La categoría no pertenece a este torneo" };
  }

  const { error } = await svc
    .from("equipos_torneo")
    .update({
      nombre: d.nombre,
      escudo_url: d.escudo_url ?? null,
      responsable_nombre: d.responsable_nombre ?? null,
      responsable_telefono: d.responsable_telefono ?? null,
      responsable_correo: d.responsable_correo ?? null,
      cantidad_jugadores: d.cantidad_jugadores ?? null,
      monto_inscripcion: d.monto_inscripcion ?? null,
      estado: d.estado,
      // Solo se toca si el formulario la envía (los que no la conocen no la borran).
      ...(d.categoria_id !== undefined ? { categoria_id: d.categoria_id } : {}),
      ...(d.nota_revision !== undefined ? { nota_revision: d.nota_revision || null } : {}),
      ...(d.restricciones_horario !== undefined
        ? {
            // Sin ninguna restricción ni nota se guarda `null` (equipo libre).
            restricciones_horario:
              d.restricciones_horario &&
              (tieneRestricciones(d.restricciones_horario) || d.restricciones_horario.nota)
                ? d.restricciones_horario
                : null,
          }
        : {}),
    })
    .eq("id", id);

  if (error) {
    if (error.code === "23505") {
      return { success: false, error: "Ya hay un equipo con ese nombre en el torneo" };
    }
    return { success: false, error: error.message };
  }

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/**
 * Ajuste manual de lo que la tabla muestra de un equipo: cuántos PJ y PG se le suman (negativo = resta).
 * No toca puntos, sets ni partidos; se guarda en `reglas.tabla.ajustes`. Valor absoluto: 0 y 0 lo quita.
 * Sirve cuando un equipo se retira y su rival se queda con un partido de más que los demás del grupo.
 */
export async function ajustarTablaEquipo(
  torneoId: string,
  equipoId: string,
  ajuste: { pj: number; pg: number },
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const parsed = z
    .object({ pj: z.number().int().min(-50).max(50), pg: z.number().int().min(-50).max(50) })
    .safeParse(ajuste);
  if (!parsed.success) return { success: false, error: "Escribe números enteros entre -50 y 50." };

  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "No autorizado" };

  const svc = createServiceRoleClient();
  const { data: equipo } = await svc
    .from("equipos_torneo")
    .select("id")
    .eq("id", equipoId)
    .eq("torneo_id", torneoId)
    .maybeSingle();
  if (!equipo) return { success: false, error: "Equipo no encontrado en este torneo" };

  const reglas = leerReglas(torneo.reglas);
  const ajustes = { ...reglas.tabla.ajustes };
  if (parsed.data.pj === 0 && parsed.data.pg === 0) delete ajustes[equipoId];
  else ajustes[equipoId] = parsed.data;

  const { error } = await svc
    .from("torneos")
    .update({ reglas: { ...reglas, tabla: { ...reglas.tabla, ajustes } } })
    .eq("id", torneoId);
  if (error) return { success: false, error: error.message };

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/** Cambia el estado de un equipo verificando pertenencia y cupo. */
/** Equipos que ya no juegan (retirados o rechazados): no aparecen en tablas ni clasifican. */
async function idsFueraDeJuego(torneoId: string): Promise<Set<string>> {
  const { data } = await createServiceRoleClient()
    .from("equipos_torneo")
    .select("id")
    .eq("torneo_id", torneoId)
    .in("estado", ["retirado", "rechazado"]);
  return new Set(((data as { id: string }[]) ?? []).map((e) => e.id));
}

async function cambiarEstadoEquipo(
  id: string,
  estado: EquipoTorneo["estado"],
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const svc = createServiceRoleClient();
  const { data: equipoData } = await svc
    .from("equipos_torneo")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  const equipo = (equipoData as EquipoTorneo | null) ?? null;
  if (!equipo) return { success: false, error: "Equipo no encontrado" };

  const torneo = await torneoDelUsuario(equipo.torneo_id, acceso.membership);
  if (!torneo) return { success: false, error: "No autorizado" };

  // Confirmar un equipo consume cupo: verificamos que quede lugar.
  if (estado === "confirmado" && equipo.estado !== "confirmado") {
    const { data: todos } = await svc
      .from("equipos_torneo")
      .select("*")
      .eq("torneo_id", torneo.id);
    const vigentes = equiposVigentes((todos as EquipoTorneo[]) ?? []).filter(
      (e) => e.id !== equipo.id,
    );
    if (vigentes.length >= torneo.cupo_equipos) {
      return { success: false, error: "El torneo ya llegó a su cupo de equipos" };
    }
  }

  const { error } = await svc
    .from("equipos_torneo")
    .update({
      estado,
      confirmado_at: estado === "confirmado" ? new Date().toISOString() : null,
    })
    .eq("id", id);
  if (error) return { success: false, error: error.message };

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/** Confirma el cupo de un equipo. */
export async function confirmarEquipoTorneo(id: string): Promise<ActionResult> {
  return cambiarEstadoEquipo(id, "confirmado");
}

/** Rechaza la solicitud de un equipo (libera el cupo). */
export async function rechazarEquipoTorneo(id: string): Promise<ActionResult> {
  return cambiarEstadoEquipo(id, "rechazado");
}

/** Marca un equipo como retirado del torneo (libera el cupo). */
export async function retirarEquipoTorneo(id: string): Promise<ActionResult> {
  return cambiarEstadoEquipo(id, "retirado");
}

/**
 * Retira a un equipo que ya está en el fixture: lo marca «retirado», borra sus
 * partidos SIN JUGAR de grupos y deja los ya jugados tal cual, para que sus rivales
 * conserven sus puntos. El equipo retirado deja de salir en la tabla y no clasifica.
 * Si ya está en la llave o tiene un partido en vivo, no se toca nada: hay que
 * resolver eso primero.
 */
export async function retirarEquipoDelFixture(
  id: string,
): Promise<ActionResult<{ quitados: number; conservados: number }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const svc = createServiceRoleClient();
  const { data: equipoData } = await svc.from("equipos_torneo").select("*").eq("id", id).maybeSingle();
  const equipo = (equipoData as EquipoTorneo | null) ?? null;
  if (!equipo) return { success: false, error: "Equipo no encontrado" };
  const torneo = await torneoDelUsuario(equipo.torneo_id, acceso.membership);
  if (!torneo) return { success: false, error: "No autorizado" };

  const { data } = await svc
    .from("encuentros")
    .select("id, fase, estado")
    .eq("torneo_id", torneo.id)
    .or(`equipo_a_id.eq.${id},equipo_b_id.eq.${id}`);
  const suyos = (data as Pick<Encuentro, "id" | "fase" | "estado">[]) ?? [];

  if (suyos.some((m) => m.estado === "en_vivo")) {
    return { success: false, error: "Tiene un partido en vivo: termínalo primero." };
  }
  if (suyos.some((m) => m.fase !== "grupos" && m.estado === "programado")) {
    return { success: false, error: "Ya está en la llave de eliminatorias: ajústala primero." };
  }

  const r = await cambiarEstadoEquipo(id, "retirado");
  if (!r.success) return r;

  const sinJugar = suyos.filter((m) => m.fase === "grupos" && m.estado === "programado").map((m) => m.id);
  if (sinJugar.length > 0) {
    const { error } = await svc.from("encuentros").delete().in("id", sinJugar).eq("estado", "programado");
    if (error) return { success: false, error: error.message };
  }
  revalidarTorneo(torneo);
  return {
    success: true,
    data: { quitados: sinJugar.length, conservados: suyos.length - sinJugar.length },
  };
}

/**
 * Deshace un retiro: el equipo vuelve a «pendiente» y se le crean de nuevo los
 * partidos que le faltan contra los demás de su grupo (sin fecha, para programarlos).
 * Lo que ya jugó se conserva tal cual. Solo se puede mientras la llave de
 * eliminatorias no tenga equipos reales: después, la tabla ya decidió quién pasa.
 */
export async function reintegrarEquipoAlFixture(
  id: string,
): Promise<ActionResult<{ creados: number }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const svc = createServiceRoleClient();
  const { data: equipoData } = await svc.from("equipos_torneo").select("*").eq("id", id).maybeSingle();
  const equipo = (equipoData as EquipoTorneo | null) ?? null;
  if (!equipo) return { success: false, error: "Equipo no encontrado" };
  if (equipo.estado !== "retirado") return { success: false, error: "Este equipo no está retirado." };
  const torneo = await torneoDelUsuario(equipo.torneo_id, acceso.membership);
  if (!torneo) return { success: false, error: "No autorizado" };

  const { data } = await svc.from("encuentros").select("*").eq("torneo_id", torneo.id);
  const todos = (data as Encuentro[]) ?? [];
  const suyos = todos.filter((m) => m.equipo_a_id === id || m.equipo_b_id === id);

  // Su grupo y categoría salen de lo que ya jugó (lo único que quedó de él).
  const base = suyos.find((m) => m.fase === "grupos");
  if (!base) {
    return {
      success: false,
      error: "No quedó ningún partido suyo para saber su grupo. Vuelve a generar los partidos.",
    };
  }
  const categoriaId = base.categoria_id;
  const grupo = base.grupo;

  // Con la llave ya armada con equipos reales, volver a meterlo cambiaría quién pasa.
  const llaveReal = todos.some(
    (m) => m.categoria_id === categoriaId && m.fase !== "grupos" && !!m.equipo_a_id && !!m.equipo_b_id,
  );
  if (llaveReal) {
    return { success: false, error: "La llave de eliminatorias ya tiene equipos: no se puede reintegrar." };
  }

  const fuera = await idsFueraDeJuego(torneo.id);
  const delGrupo = todos.filter((m) => m.fase === "grupos" && m.categoria_id === categoriaId && m.grupo === grupo);
  const rivales = [
    ...new Set(delGrupo.flatMap((m) => [m.equipo_a_id, m.equipo_b_id]).filter((x): x is string => !!x)),
  ].filter((r) => r !== id && !fuera.has(r));

  const yaTiene = (rival: string) =>
    delGrupo.some(
      (m) =>
        (m.equipo_a_id === id && m.equipo_b_id === rival) || (m.equipo_a_id === rival && m.equipo_b_id === id),
    );
  const faltan = rivales.filter((r) => !yaTiene(r));

  // Primero vuelve al torneo; luego se le crean los partidos que faltan.
  const r = await cambiarEstadoEquipo(id, "pendiente");
  if (!r.success) return r;

  if (faltan.length > 0) {
    const ronda = Math.max(1, ...delGrupo.map((m) => m.ronda)) + 1;
    const { error } = await svc.from("encuentros").insert(
      faltan.map((rival, i) => ({
        tenant_id: torneo.tenant_id,
        torneo_id: torneo.id,
        categoria_id: categoriaId,
        fase: "grupos" as const,
        grupo,
        ronda,
        orden: i,
        equipo_a_id: id,
        equipo_b_id: rival,
        cancha: null,
        programado_at: null,
        estado: "programado" as const,
        sets: [],
        ganador_id: null,
        sala_marcador: null,
      })),
    );
    if (error) return { success: false, error: error.message };
  }
  revalidarTorneo(torneo);
  return { success: true, data: { creados: faltan.length } };
}

/**
 * Mete a un equipo confirmado que llegó tarde (sin partidos) a un grupo que ya
 * tiene fixture: le crea, sin fecha, un partido contra cada rival del grupo.
 * No toca nada de lo ya creado, jugado o programado. Solo mientras la llave de
 * eliminatorias de su categoría no tenga equipos reales.
 */
export async function agregarEquipoAGrupo(
  id: string,
  grupo: string | null,
): Promise<ActionResult<{ creados: number }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const svc = createServiceRoleClient();
  const { data: equipoData } = await svc.from("equipos_torneo").select("*").eq("id", id).maybeSingle();
  const equipo = (equipoData as EquipoTorneo | null) ?? null;
  if (!equipo) return { success: false, error: "Equipo no encontrado" };
  if (equipo.estado !== "confirmado") return { success: false, error: "Primero confirma el equipo." };
  const torneo = await torneoDelUsuario(equipo.torneo_id, acceso.membership);
  if (!torneo) return { success: false, error: "No autorizado" };

  const { data } = await svc.from("encuentros").select("*").eq("torneo_id", torneo.id);
  const todos = (data as Encuentro[]) ?? [];
  if (todos.some((m) => m.equipo_a_id === id || m.equipo_b_id === id)) {
    return { success: false, error: "Este equipo ya tiene partidos." };
  }

  const categoriaId = equipo.categoria_id;
  const deCategoria = todos.filter((m) => m.categoria_id === categoriaId);
  if (deCategoria.some((m) => m.fase !== "grupos" && !!m.equipo_a_id && !!m.equipo_b_id)) {
    return { success: false, error: "La llave de eliminatorias ya tiene equipos: no se puede agregar." };
  }

  const delGrupo = deCategoria.filter((m) => m.fase === "grupos" && (m.grupo ?? null) === grupo);
  if (delGrupo.length === 0) return { success: false, error: "Ese grupo no tiene partidos creados." };

  const fuera = await idsFueraDeJuego(torneo.id);
  const rivales = [
    ...new Set(delGrupo.flatMap((m) => [m.equipo_a_id, m.equipo_b_id]).filter((x): x is string => !!x)),
  ].filter((r) => r !== id && !fuera.has(r));
  if (rivales.length === 0) return { success: false, error: "El grupo no tiene rivales para este equipo." };

  const ronda = Math.max(1, ...delGrupo.map((m) => m.ronda)) + 1;
  const { error } = await svc.from("encuentros").insert(
    rivales.map((rival, i) => ({
      tenant_id: torneo.tenant_id,
      torneo_id: torneo.id,
      categoria_id: categoriaId,
      fase: "grupos" as const,
      grupo,
      ronda,
      orden: i,
      equipo_a_id: id,
      equipo_b_id: rival,
      cancha: null,
      programado_at: null,
      estado: "programado" as const,
      sets: [],
      ganador_id: null,
      sala_marcador: null,
    })),
  );
  if (error) return { success: false, error: error.message };
  revalidarTorneo(torneo);
  return { success: true, data: { creados: rivales.length } };
}

/** Recalcula el total pagado del equipo a partir de sus abonos. */
async function sincronizarPagado(equipoId: string): Promise<void> {
  const svc = createServiceRoleClient();
  const { data } = await svc
    .from("pagos_equipo_torneo")
    .select("monto, metodo")
    .eq("equipo_id", equipoId);
  const pagos = (data as Pick<PagoEquipoTorneo, "monto" | "metodo">[]) ?? [];
  const metodos = [...new Set(pagos.map((p) => p.metodo))];
  await svc
    .from("equipos_torneo")
    .update({
      monto_pagado: pagos.reduce((s, p) => s + p.monto, 0),
      // Un solo medio → ese; mezclado o sin pagos → null (el detalle está en los abonos).
      metodo_pago: metodos.length === 1 ? metodos[0] : null,
    })
    .eq("id", equipoId);
}

/** Equipo + torneo, verificando que el usuario pueda administrarlo. */
async function equipoDelUsuario(
  equipoId: string,
  membership: Membership,
): Promise<{ equipo: EquipoTorneo; torneo: Torneo } | null> {
  const svc = createServiceRoleClient();
  const { data } = await svc.from("equipos_torneo").select("*").eq("id", equipoId).maybeSingle();
  const equipo = (data as EquipoTorneo | null) ?? null;
  if (!equipo) return null;
  const torneo = await torneoDelUsuario(equipo.torneo_id, membership);
  return torneo ? { equipo, torneo } : null;
}

/**
 * Registra un abono a la inscripción. Admite pago dividido: una parte en
 * efectivo y otra por transferencia en el mismo registro (quedan dos abonos).
 * No deja pagar más del saldo pendiente.
 */
export async function registrarPagoEquipo(
  equipoId: string,
  input: z.infer<typeof pagoEquipoSchema>,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const parsed = pagoEquipoSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const d = parsed.data;

  const dueno = await equipoDelUsuario(equipoId, acceso.membership);
  if (!dueno) return { success: false, error: "Equipo no encontrado" };
  const { equipo, torneo } = dueno;

  const total = d.efectivo + d.transferencia;
  if (total <= 0) return { success: false, error: "Escribe cuánto pagó" };
  const saldo = saldoEquipo(torneo, equipo);
  if (total > saldo) {
    return {
      success: false,
      error: `El abono supera lo que debe (${formatCOP(saldo)})`,
    };
  }

  const base = {
    tenant_id: torneo.tenant_id,
    torneo_id: torneo.id,
    equipo_id: equipo.id,
    nota: d.nota || null,
    comprobante_url: d.comprobante_url || null,
  };
  const filas = (
    [
      { ...base, monto: d.efectivo, metodo: "efectivo" },
      { ...base, monto: d.transferencia, metodo: "transferencia" },
    ] as const
  ).filter((f) => f.monto > 0);

  const svc = createServiceRoleClient();
  const { error } = await svc.from("pagos_equipo_torneo").insert(filas);
  if (error) return { success: false, error: error.message };

  await sincronizarPagado(equipo.id);
  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

const pagoGrupalSchema = z.object({
  metodo: z.enum(["efectivo", "transferencia"]),
  nota: z.string().trim().max(200).nullable().optional(),
  pagos: z
    .array(z.object({ equipoId: z.string().uuid(), monto: z.number().int().min(1, "Cada equipo debe tener un monto") }))
    .min(1, "Marca al menos un equipo")
    .max(100),
});

/**
 * Un ingreso que cubre a varios equipos (ej. llegan $800.000 de 4 equipos):
 * deja un abono en cada equipo, con su monto, y actualiza lo pagado de cada
 * uno. Todo o nada: si algún equipo no es del torneo o pagaría de más, no se
 * registra ninguno.
 */
export async function registrarPagoGrupal(
  torneoId: string,
  input: z.input<typeof pagoGrupalSchema>,
): Promise<ActionResult<{ equipos: number; total: number }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  const parsed = pagoGrupalSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const d = parsed.data;
  if (new Set(d.pagos.map((p) => p.equipoId)).size !== d.pagos.length) {
    return { success: false, error: "Un equipo aparece dos veces" };
  }

  const svc = createServiceRoleClient();
  const { data } = await svc
    .from("equipos_torneo")
    .select("*")
    .eq("torneo_id", torneoId)
    .in("id", d.pagos.map((p) => p.equipoId));
  const equipos = (data as EquipoTorneo[]) ?? [];
  for (const p of d.pagos) {
    const e = equipos.find((x) => x.id === p.equipoId);
    if (!e) return { success: false, error: "Un equipo no es de este torneo" };
    const saldo = saldoEquipo(torneo, e);
    if (p.monto > saldo) {
      return { success: false, error: `${e.nombre}: el abono supera lo que debe (${formatCOP(saldo)})` };
    }
  }

  const nota = d.nota || `Pago agrupado de ${d.pagos.length} equipos`;
  const { error } = await svc.from("pagos_equipo_torneo").insert(
    d.pagos.map((p) => ({
      tenant_id: torneo.tenant_id,
      torneo_id: torneo.id,
      equipo_id: p.equipoId,
      monto: p.monto,
      metodo: d.metodo,
      nota,
    })),
  );
  if (error) return { success: false, error: error.message };
  for (const p of d.pagos) await sincronizarPagado(p.equipoId);
  revalidarTorneo(torneo);
  return { success: true, data: { equipos: d.pagos.length, total: d.pagos.reduce((s, p) => s + p.monto, 0) } };
}

/** Borra un abono registrado por error. El saldo del equipo se recalcula. */
export async function eliminarPagoEquipo(pagoId: string): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const svc = createServiceRoleClient();
  const { data } = await svc
    .from("pagos_equipo_torneo")
    .select("equipo_id")
    .eq("id", pagoId)
    .maybeSingle();
  const pago = data as { equipo_id: string } | null;
  if (!pago) return { success: false, error: "Pago no encontrado" };

  const dueno = await equipoDelUsuario(pago.equipo_id, acceso.membership);
  if (!dueno) return { success: false, error: "No autorizado" };

  const { error } = await svc.from("pagos_equipo_torneo").delete().eq("id", pagoId);
  if (error) return { success: false, error: error.message };

  await sincronizarPagado(pago.equipo_id);
  revalidarTorneo(dueno.torneo);
  return { success: true, data: undefined };
}

// ---------------------------------------------------------------------------
// Gastos (owner)
// ---------------------------------------------------------------------------
/** Registra un gasto del torneo. */
export async function crearGastoTorneo(
  torneoId: string,
  input: z.infer<typeof gastoSchema>,
): Promise<ActionResult<{ id: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const parsed = gastoSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }
  const d = parsed.data;

  const svc = createServiceRoleClient();
  const { data, error } = await svc
    .from("gastos_torneo")
    .insert({
      torneo_id: torneoId,
      tenant_id: torneo.tenant_id,
      categoria: d.categoria,
      descripcion: d.descripcion ?? null,
      cantidad: d.cantidad ?? null,
      valor_unitario: d.valor_unitario ?? null,
      valor_total: d.valor_total,
      pagado: d.pagado,
      proveedor: d.proveedor ?? null,
    })
    .select("id")
    .single();

  if (error) return { success: false, error: error.message };

  revalidarTorneo(torneo);
  return { success: true, data: { id: (data as { id: string }).id } };
}

/** Edita un gasto ya registrado. */
export async function actualizarGastoTorneo(
  id: string,
  input: z.infer<typeof gastoSchema>,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const parsed = gastoSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }
  const d = parsed.data;

  const svc = createServiceRoleClient();
  const { data: gasto } = await svc
    .from("gastos_torneo")
    .select("torneo_id")
    .eq("id", id)
    .maybeSingle();
  if (!gasto) return { success: false, error: "Gasto no encontrado" };

  const torneo = await torneoDelUsuario(
    (gasto as { torneo_id: string }).torneo_id,
    acceso.membership,
  );
  if (!torneo) return { success: false, error: "No autorizado" };

  const { error } = await svc
    .from("gastos_torneo")
    .update({
      categoria: d.categoria,
      descripcion: d.descripcion ?? null,
      cantidad: d.cantidad ?? null,
      valor_unitario: d.valor_unitario ?? null,
      valor_total: d.valor_total,
      pagado: d.pagado,
      proveedor: d.proveedor ?? null,
    })
    .eq("id", id);
  if (error) return { success: false, error: error.message };

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/** Elimina un gasto. */
export async function eliminarGastoTorneo(id: string): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const svc = createServiceRoleClient();
  const { data: gasto } = await svc
    .from("gastos_torneo")
    .select("torneo_id")
    .eq("id", id)
    .maybeSingle();
  if (!gasto) return { success: false, error: "Gasto no encontrado" };

  const torneo = await torneoDelUsuario(
    (gasto as { torneo_id: string }).torneo_id,
    acceso.membership,
  );
  if (!torneo) return { success: false, error: "No autorizado" };

  const { error } = await svc.from("gastos_torneo").delete().eq("id", id);
  if (error) return { success: false, error: error.message };

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

// ---------------------------------------------------------------------------
// Público (anon) — corte seguro vía service role
// ---------------------------------------------------------------------------
export interface TorneoPublicoDetalle {
  torneo: TorneoPublico;
  /** Premiación por puesto: es lo que decide inscribirse. */
  premios: PremioTorneoPublico[];
  /** Categorías con sus cupos libres (vacío si el torneo no tiene categorías). */
  categorias: CategoriaTorneoPublica[];
  /** Fixture y resultados (sin ids de tenant). */
  encuentros: EncuentroPublico[];
  /** Reglas de la tabla de posiciones, para calcularla igual que el panel. */
  tablaReglas: ReturnType<typeof leerReglas>["tabla"];
  /** Nombres de las canchas (vacío = "Cancha N"). */
  nombresCanchas: string[];
  /** Categoría que se muestra primero (la elegida o la de más inscritos). */
  categoriaInicial: string | null;
  /** Reglas de quién puede jugar: el formulario valida la plantilla con ellas. */
  participacion: ReturnType<typeof leerReglas>["participacion"];
  equipos: EquipoTorneoPublico[];
  /** Retirados: su nombre se ve en los partidos que jugaron, pero no salen en las tablas. */
  equiposRetirados: { id: string; nombre: string }[];
  equiposConfirmados: number;
  cuposDisponibles: number;
  /** Si en este momento se pueden enviar solicitudes de inscripción. */
  inscripcionesAbiertas: boolean;
  /** El superadmin bloqueó al organizador: se ve el torneo, pero no se inscribe ni se cobra. */
  inscripcionesPausadas: boolean;
  /** Datos de contacto/cobro del organizador (ya son públicos por diseño). */
  pago: TenantPagoConfig | null;
  organizador: string;
  /**
   * Organizador, gestores y patrocinadores publicados (con imagen). Vacío si
   * no hay o si el superadmin no le habilitó la función al organizador.
   */
  patrocinadores: PatrocinadorPublico[];
}

/** Datos públicos de un torneo por slug. Nunca expone contactos ni finanzas. */
export async function getTorneoPublico(
  slug: string,
): Promise<ActionResult<TorneoPublicoDetalle>> {
  const svc = createServiceRoleClient();
  const { data } = await svc
    .from("torneos")
    .select("*")
    .eq("slug_publico", slug)
    .maybeSingle();

  const torneo = (data as Torneo | null) ?? null;
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  if (!ESTADOS_TORNEO_PUBLICOS.includes(torneo.estado)) {
    return { success: false, error: "Este torneo no está disponible" };
  }

  const [
    { data: equiposData },
    { data: premiosData },
    { data: pagoData },
    { data: tenantData },
    { data: categoriasData },
    { data: encuentrosData },
  ] = await Promise.all([
    svc.from("equipos_torneo").select("*").eq("torneo_id", torneo.id).order("created_at"),
    svc
      .from("premios_torneo")
      .select("puesto, tipo, descripcion, valor, categoria_id")
      .eq("torneo_id", torneo.id)
      .order("puesto"),
    svc
      .from("tenant_pago_config")
      .select("*")
      .eq("tenant_id", torneo.tenant_id)
      .maybeSingle(),
    svc.from("tenants").select("nombre, estado").eq("id", torneo.tenant_id).maybeSingle(),
    svc.from("categorias_torneo").select("*").eq("torneo_id", torneo.id).order("orden"),
    svc
      .from("encuentros")
      .select(
        "id, torneo_id, categoria_id, fase, grupo, ronda, orden, equipo_a_id, equipo_b_id, origen_a, origen_b, cancha, programado_at, estado, sets, ganador_id, sala_marcador",
      )
      .eq("torneo_id", torneo.id)
      .order("programado_at")
      .order("orden"),
  ]);

  const tenant = tenantData as { nombre: string; estado: string } | null;
  const bloqueado = esEstadoBloqueado(tenant?.estado);
  const equipos = (equiposData as EquipoTorneo[]) ?? [];
  const vigentes = equiposVigentes(equipos);
  const categorias = ((categoriasData as CategoriaTorneo[]) ?? []).map((c) => ({
    id: c.id,
    nombre: c.nombre,
    jugadores_en_cancha: c.jugadores_en_cancha,
    max_jugadores: c.max_jugadores,
    cupo_equipos: c.cupo_equipos,
    valor_inscripcion: inscripcionCategoria(c, torneo),
    cuposDisponibles: Math.max(
      0,
      c.cupo_equipos - vigentes.filter((e) => e.categoria_id === c.id).length,
    ),
    inscritos: vigentes.filter((e) => e.categoria_id === c.id).length,
  }));

  return {
    success: true,
    data: {
      torneo: {
        nombre: torneo.nombre,
        slug_publico: torneo.slug_publico,
        deporte: torneo.deporte,
        modalidad: torneo.modalidad,
        categoria: torneo.categoria,
        rama: torneo.rama,
        formato: torneo.formato,
        estado: torneo.estado,
        ciudad: torneo.ciudad,
        escenario: torneo.escenario,
        direccion: torneo.direccion,
        fecha_inicio: torneo.fecha_inicio,
        fecha_fin: torneo.fecha_fin,
        cierre_inscripciones: torneo.cierre_inscripciones,
        cupo_equipos: torneo.cupo_equipos,
        jugadores_por_equipo: torneo.jugadores_por_equipo,
        valor_inscripcion: torneo.valor_inscripcion,
        reglamento: torneo.reglamento,
        premiacion_descripcion: torneo.premiacion_descripcion,
        tema: torneo.tema,
      },
      premios: premiosOrdenados((premiosData as PremioTorneoPublico[]) ?? []),
      categorias,
      encuentros: await conMarcadorEnVivo((encuentrosData as EncuentroPublico[]) ?? []),
      patrocinadores: await patrocinadoresPublicos(torneo),
      tablaReglas: leerReglas(torneo.reglas).tabla,
      nombresCanchas: leerReglas(torneo.reglas).juego.nombres_canchas,
      categoriaInicial: categoriaInicial(
        categorias,
        vigentes,
        leerReglas(torneo.reglas).publico.categoria_inicial,
      ),
      participacion: leerReglas(torneo.reglas).participacion,
      equipos: construirEquiposPublicos(equipos),
      // Retirados que jugaron algo: sus partidos siguen en «Resultados» con su nombre,
      // pero no salen en las tablas.
      equiposRetirados: equipos
        .filter((e) => e.estado === "retirado")
        .map((e) => ({ id: e.id, nombre: e.nombre })),
      equiposConfirmados: vigentes.filter((e) => e.estado === "confirmado").length,
      cuposDisponibles: Math.max(0, torneo.cupo_equipos - vigentes.length),
      inscripcionesAbiertas: !bloqueado && inscripcionesVigentes(torneo, vigentes.length),
      inscripcionesPausadas: bloqueado,
      pago: bloqueado ? null : ((pagoData as TenantPagoConfig | null) ?? null),
      organizador: tenant?.nombre ?? "El organizador",
    },
  };
}

/**
 * Para los partidos en vivo con marcador abierto, toma los puntos que lleva el
 * juez en ese momento (sin guardarlos). Si el marcador no responde, se queda
 * con lo último guardado: la página nunca se rompe por eso.
 */
async function conMarcadorEnVivo(encuentros: EncuentroPublico[]): Promise<EncuentroPublico[]> {
  return Promise.all(
    encuentros.map(async (e) => {
      if (e.estado !== "en_vivo" || !e.sala_marcador) return e;
      const leido = await leerMarcador(e.sala_marcador, 1500);
      return leido && leido.sets.length > 0 ? { ...e, sets: leido.sets } : e;
    }),
  );
}

/** ¿El torneo admite inscripciones ahora mismo? */
function inscripcionesVigentes(torneo: Torneo, ocupados: number): boolean {
  if (torneo.estado !== "inscripciones") return false;
  if (ocupados >= torneo.cupo_equipos) return false;
  if (
    torneo.cierre_inscripciones &&
    new Date(torneo.cierre_inscripciones).getTime() < Date.now()
  ) {
    return false;
  }
  return true;
}

const inscripcionSchema = z.object({
  nombre: z.string().trim().min(2, "El nombre del equipo es obligatorio"),
  responsable_nombre: z.string().trim().min(2, "Indica quién responde por el equipo"),
  responsable_telefono: z
    .string()
    .trim()
    .regex(/^[+()\d\s.-]{7,20}$/, "WhatsApp inválido"),
  responsable_correo: z
    .string()
    .trim()
    .email("Correo inválido")
    .nullable()
    .optional()
    .or(z.literal("")),
  cantidad_jugadores: z.number().int().min(1).nullable().optional(),
  categoria_id: z.string().uuid().nullable().optional(),
  // El público siempre da el documento, y no puede dejar notas de revisión.
  jugadores: z
    .array(jugadorPublicoSchema.transform((j) => ({ ...j, nota_revision: null })))
    .min(1, "Inscribe a los jugadores del equipo"),
  consentimiento: z.literal(true, {
    error: "Debes aceptar el reglamento y el tratamiento de datos",
  }),
});

/**
 * Inscripción pública de un equipo (sin cuenta). Entra SIEMPRE como
 * `pendiente` y sin pago: confirmar el cupo y registrar el dinero son
 * decisiones del organizador.
 */
export async function inscribirEquipoPublico(
  slug: string,
  input: z.input<typeof inscripcionSchema>,
): Promise<ActionResult<{ nombre: string }>> {
  const parsed = inscripcionSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }
  const d = parsed.data;

  const svc = createServiceRoleClient();
  const { data } = await svc
    .from("torneos")
    .select("*")
    .eq("slug_publico", slug)
    .maybeSingle();

  const torneo = (data as Torneo | null) ?? null;
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const { data: equiposData } = await svc
    .from("equipos_torneo")
    .select("*")
    .eq("torneo_id", torneo.id);
  const vigentes = equiposVigentes((equiposData as EquipoTorneo[]) ?? []);

  const { data: tenantData } = await svc
    .from("tenants")
    .select("estado")
    .eq("id", torneo.tenant_id)
    .maybeSingle();
  if (
    torneo.estado !== "inscripciones" ||
    esEstadoBloqueado((tenantData as { estado: string } | null)?.estado)
  ) {
    return { success: false, error: "Este torneo no está recibiendo inscripciones" };
  }
  if (
    torneo.cierre_inscripciones &&
    new Date(torneo.cierre_inscripciones).getTime() < Date.now()
  ) {
    return { success: false, error: "El plazo de inscripciones ya cerró" };
  }
  if (vigentes.length >= torneo.cupo_equipos) {
    return { success: false, error: "El torneo ya completó su cupo de equipos" };
  }

  // Con categorías, el equipo elige una y el cupo se cuenta por categoría.
  const { count: totalCategorias } = await svc
    .from("categorias_torneo")
    .select("id", { count: "exact", head: true })
    .eq("torneo_id", torneo.id);
  const categoria = d.categoria_id ? await categoriaDelTorneo(torneo.id, d.categoria_id) : null;
  if ((totalCategorias ?? 0) > 0 && !categoria) {
    return { success: false, error: "Elige la categoría en la que va a jugar el equipo" };
  }
  if (
    categoria &&
    vigentes.filter((e) => e.categoria_id === categoria.id).length >= categoria.cupo_equipos
  ) {
    return { success: false, error: `La categoría ${categoria.nombre} ya completó su cupo` };
  }

  // La plantilla se valida ANTES de crear el equipo: no queda una solicitud a medias.
  const errorPlantilla = await validarPlantilla(torneo, null, categoria, d.jugadores);
  if (errorPlantilla) return { success: false, error: errorPlantilla };

  const { data: equipoData, error } = await svc
    .from("equipos_torneo")
    .insert({
      torneo_id: torneo.id,
      tenant_id: torneo.tenant_id,
      categoria_id: categoria?.id ?? null,
      nombre: d.nombre,
      responsable_nombre: d.responsable_nombre,
      responsable_telefono: d.responsable_telefono,
      responsable_correo: d.responsable_correo || null,
      cantidad_jugadores: d.jugadores.length,
      monto_inscripcion: categoria
        ? inscripcionCategoria(categoria, torneo)
        : torneo.valor_inscripcion,
      estado: "pendiente",
      consentimiento_datos: true,
    })
    .select("id")
    .single();

  if (error) {
    if (error.code === "23505") {
      return { success: false, error: "Ya hay un equipo inscrito con ese nombre" };
    }
    return { success: false, error: error.message };
  }

  const equipoId = (equipoData as { id: string }).id;
  const errJugadores = await insertarJugadores(torneo, equipoId, d.jugadores);
  if (errJugadores) {
    await svc.from("equipos_torneo").delete().eq("id", equipoId);
    return { success: false, error: errJugadores };
  }

  revalidatePath(`/t/${slug}`);
  revalidatePath(`/admin/torneos/${torneo.id}`);
  // La respuesta solo devuelve lo que el propio visitante escribió.
  return { success: true, data: { nombre: d.nombre } };
}

// ---------------------------------------------------------------------------
// Categorías, reglas y plantillas (owner)
// ---------------------------------------------------------------------------
const categoriaInputSchema = z.object({
  /** Presente si la categoría ya existe (se actualiza en vez de recrearse). */
  id: z.string().uuid().nullable().optional(),
  nombre: z.string().trim().min(1, "Cada categoría necesita un nombre"),
  jugadores_en_cancha: z.number().int().min(1).nullable().optional(),
  max_jugadores: z.number().int().min(1).nullable().optional(),
  cupo_equipos: z.number().int().min(2, "El cupo de cada categoría es de al menos 2 equipos"),
  valor_inscripcion: z.number().int().min(0).nullable().optional(),
  /** Premios en dinero por puesto: [1°, 2°, 3°…]. */
  premios: z.array(z.number().int().min(0)).default([]),
});

export type CategoriaInput = z.input<typeof categoriaInputSchema>;

/**
 * Guarda las categorías del torneo con su premiación. Se envía la lista
 * completa: las que no vienen se borran (solo si no tienen equipos), las que
 * traen `id` se actualizan y las nuevas se crean. El cupo del torneo pasa a ser
 * la suma de los cupos (define el escalón del plan).
 */
export async function guardarCategoriasTorneo(
  torneoId: string,
  input: CategoriaInput[],
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const parsed = z.array(categoriaInputSchema).safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const categorias = parsed.data;

  const nombres = categorias.map((c) => c.nombre.toLowerCase());
  if (new Set(nombres).size !== nombres.length) {
    return { success: false, error: "Hay dos categorías con el mismo nombre" };
  }

  const svc = createServiceRoleClient();
  const [{ data: actualesData }, { data: equiposData }] = await Promise.all([
    svc.from("categorias_torneo").select("*").eq("torneo_id", torneoId),
    svc.from("equipos_torneo").select("*").eq("torneo_id", torneoId),
  ]);
  const actuales = (actualesData as CategoriaTorneo[]) ?? [];
  const vigentes = equiposVigentes((equiposData as EquipoTorneo[]) ?? []);

  // Una categoría con equipos no se puede borrar ni quedar con menos cupo.
  const idsEnviados = new Set(categorias.map((c) => c.id).filter(Boolean));
  for (const c of actuales) {
    const ocupados = vigentes.filter((e) => e.categoria_id === c.id).length;
    const enviada = categorias.find((x) => x.id === c.id);
    if (!idsEnviados.has(c.id) && ocupados > 0) {
      return {
        success: false,
        error: `${c.nombre} ya tiene ${ocupados} equipo(s): no se puede quitar`,
      };
    }
    if (enviada && enviada.cupo_equipos < ocupados) {
      return {
        success: false,
        error: `${c.nombre} ya tiene ${ocupados} equipos: el cupo no puede ser menor`,
      };
    }
  }

  const borrar = actuales.filter((c) => !idsEnviados.has(c.id)).map((c) => c.id);
  if (borrar.length > 0) {
    const { error } = await svc.from("categorias_torneo").delete().in("id", borrar);
    if (error) return { success: false, error: error.message };
  }

  for (const [orden, c] of categorias.entries()) {
    const fila = {
      tenant_id: torneo.tenant_id,
      torneo_id: torneoId,
      nombre: c.nombre,
      jugadores_en_cancha: c.jugadores_en_cancha ?? null,
      max_jugadores: c.max_jugadores ?? null,
      cupo_equipos: c.cupo_equipos,
      valor_inscripcion: c.valor_inscripcion ?? null,
      orden,
    };
    const existe = c.id && actuales.some((a) => a.id === c.id);
    const { data, error } = existe
      ? await svc.from("categorias_torneo").update(fila).eq("id", c.id!).select("id").single()
      : await svc.from("categorias_torneo").insert(fila).select("id").single();
    if (error) {
      if (error.code === "23505") {
        return { success: false, error: "Hay dos categorías con el mismo nombre" };
      }
      return { success: false, error: error.message };
    }
    const categoriaId = (data as { id: string }).id;

    await svc.from("premios_torneo").delete().eq("categoria_id", categoriaId);
    const premios = c.premios.filter((v) => v > 0);
    if (premios.length > 0) {
      const { error: errPremios } = await svc.from("premios_torneo").insert(
        premios.map((valor, i) => ({
          tenant_id: torneo.tenant_id,
          torneo_id: torneoId,
          categoria_id: categoriaId,
          puesto: i + 1,
          tipo: "valor",
          descripcion: formatCOP(valor),
          valor,
        })),
      );
      if (errPremios) return { success: false, error: errPremios.message };
    }
  }

  if (categorias.length > 0) {
    const cupoTotal = categorias.reduce((s, c) => s + c.cupo_equipos, 0);
    await svc.from("torneos").update({ cupo_equipos: cupoTotal }).eq("id", torneoId);
  }

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/**
 * Guarda las reglas del torneo y, si se pide, vuelve a redactar el reglamento
 * con ellas. Así el reglamento nunca queda desalineado con lo configurado.
 */
export async function guardarReglasTorneo(
  torneoId: string,
  reglas: unknown,
  opciones: { regenerarReglamento: boolean },
): Promise<ActionResult<{ reglamento: string | null }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const parsed = reglasSchema.safeParse(reglas);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };

  const reglamento = opciones.regenerarReglamento
    ? await redactarReglamento(torneo, parsed.data)
    : torneo.reglamento;

  const svc = createServiceRoleClient();
  const { error } = await svc
    .from("torneos")
    .update({ reglas: parsed.data, reglamento })
    .eq("id", torneoId);
  if (error) return { success: false, error: error.message };

  revalidarTorneo(torneo);
  return { success: true, data: { reglamento } };
}

async function redactarReglamento(
  torneo: Torneo,
  reglas: z.infer<typeof reglasSchema>,
): Promise<string> {
  const svc = createServiceRoleClient();
  const [{ data: categorias }, { data: premios }, { data: tenant }] = await Promise.all([
    svc.from("categorias_torneo").select("*").eq("torneo_id", torneo.id).order("orden"),
    svc.from("premios_torneo").select("*").eq("torneo_id", torneo.id),
    svc.from("tenants").select("nombre").eq("id", torneo.tenant_id).maybeSingle(),
  ]);
  return generarReglamento(
    torneo,
    (categorias as CategoriaTorneo[]) ?? [],
    (premios as PremioTorneo[]) ?? [],
    (tenant as { nombre: string } | null)?.nombre ?? "el organizador",
    reglas,
  );
}

/** Plantilla editable de la base; si no existe, la de respaldo en código. */
async function getPlantilla(slug: string): Promise<ConfigPlantilla> {
  const svc = createServiceRoleClient();
  const { data } = await svc
    .from("plantillas_torneo")
    .select("config")
    .eq("slug", slug)
    .eq("activa", true)
    .maybeSingle();
  return data ? leerConfigPlantilla((data as { config: unknown }).config) : PLANTILLA_VOLEIPLAYA;
}

const NOMBRES_M = ["Andrés", "Camilo", "Juan", "Sebastián", "Diego", "Felipe", "Mateo", "Santiago", "Julián", "Carlos"];
const NOMBRES_F = ["Laura", "Valentina", "Daniela", "Camila", "Sofía", "Paula", "María", "Natalia", "Juliana", "Ana"];
const APELLIDOS = ["Pérez", "Gómez", "Rodríguez", "Cuéllar", "Trujillo", "Perdomo", "Vargas", "Rojas", "Polanía", "Medina"];

/**
 * Plantillas de ejemplo que CUMPLEN las reglas de la demo: los de cancha más
 * un suplente, mujeres suficientes, a veces un externo y un referente.
 * Documentos ficticios y únicos.
 */
async function sembrarJugadoresDemo(
  torneo: Torneo,
  equipos: { id: string; categoria_id: string | null }[],
  categorias: CategoriaTorneo[],
  rng: () => number,
): Promise<void> {
  const reglas = leerReglas(torneo.reglas).participacion;
  const pick = (lista: string[]) => lista[Math.floor(rng() * lista.length)];
  let doc = 1_000_000_000 + Math.floor(rng() * 1_000_000);
  const filas = equipos.flatMap((e) => {
    const c = categorias.find((x) => x.id === e.categoria_id);
    const enCancha = c?.jugadores_en_cancha ?? 3;
    const cuantos = Math.min(c?.max_jugadores ?? enCancha + 1, enCancha + 1);
    const mujeres = Math.max(reglas.min_mujeres_cancha, 1) + (rng() < 0.4 ? 1 : 0);
    const externo = reglas.solo_clientes && (reglas.max_externos ?? 1) > 0 && rng() < 0.5;
    const referente = reglas.max_referentes !== 0 && rng() < 0.3;
    return Array.from({ length: cuantos }, (_, i) => {
      const esMujer = i < mujeres;
      const esExterno = externo && i === cuantos - 1;
      return {
        tenant_id: torneo.tenant_id,
        torneo_id: torneo.id,
        equipo_id: e.id,
        nombre: `${pick(esMujer ? NOMBRES_F : NOMBRES_M)} ${pick(APELLIDOS)}`,
        documento: String(doc++),
        genero: esMujer ? "femenino" : "masculino",
        es_externo: esExterno,
        es_referente: referente && i === 0,
        referencia_cliente:
          reglas.solo_clientes && !esExterno ? `FAC-${10000 + Math.floor(rng() * 89999)}` : null,
        orden: i,
      };
    });
  });
  const svc = createServiceRoleClient();
  if (filas.length > 0) await svc.from("jugadores_torneo").insert(filas);
  for (const e of equipos) {
    await svc
      .from("equipos_torneo")
      .update({ cantidad_jugadores: filas.filter((f) => f.equipo_id === e.id).length })
      .eq("id", e.id);
  }
}

/**
 * Abonos de ejemplo para la demo: reparte lo pagado de cada equipo entre
 * efectivo, transferencia o ambos (pago dividido) y deja `metodo_pago`
 * coherente con `sincronizarPagado`.
 */
async function sembrarPagosDemo(
  equipos: { id: string; tenant_id: string; torneo_id: string; monto_pagado: number }[],
  rng: () => number,
): Promise<void> {
  const svc = createServiceRoleClient();
  const filas: Omit<PagoEquipoTorneo, "id" | "created_at" | "fecha" | "comprobante_url">[] = [];
  for (const e of equipos) {
    if (e.monto_pagado <= 0) continue;
    const base = { tenant_id: e.tenant_id, torneo_id: e.torneo_id, equipo_id: e.id };
    const r = rng();
    if (r < 0.3 && e.monto_pagado >= 2) {
      const mitad = Math.round(e.monto_pagado / 2);
      filas.push({ ...base, monto: mitad, metodo: "efectivo", nota: "Primer abono en la cancha" });
      filas.push({ ...base, monto: e.monto_pagado - mitad, metodo: "transferencia", nota: "Saldo por Nequi" });
    } else {
      filas.push({ ...base, monto: e.monto_pagado, metodo: r < 0.6 ? "efectivo" : "transferencia", nota: null });
    }
  }
  if (filas.length > 0) await svc.from("pagos_equipo_torneo").insert(filas);
  for (const e of equipos) {
    const metodos = [...new Set(filas.filter((f) => f.equipo_id === e.id).map((f) => f.metodo))];
    if (metodos.length > 0) {
      await svc
        .from("equipos_torneo")
        .update({ metodo_pago: metodos.length === 1 ? metodos[0] : null })
        .eq("id", e.id);
    }
  }
}

/**
 * Crea en borrador una DEMO completa del Torneo Familia Fase 4: categorías,
 * premios, reglas, reglamento redactado, equipos de ejemplo con pagos y
 * gastos. Sirve para mostrarle al cliente cómo funciona y como base para
 * configurar el torneo real con él en minutos.
 */
export type VarianteDemo = "configuracion" | "en_juego" | "finalizado";

const NOMBRE_DEMO: Record<VarianteDemo, string> = {
  configuracion: "DEMO · Torneo Familia Fase 4",
  en_juego: "DEMO · Fase 4 en juego",
  finalizado: "DEMO · Fase 4 finalizado",
};

/**
 * Demos separadas, cada una fija en su etapa:
 * - `configuracion`: en borrador, lista para configurar (categorías, reglas…).
 * - `en_juego`: 30 equipos inscritos con plantilla y pagos, fase de grupos con
 *   partidos en vivo y página pública activa.
 * - `finalizado`: campeonato terminado, con llaves y podio.
 * Crear de nuevo una variante reemplaza la anterior (no se acumulan).
 */
export async function crearTorneoDemo(
  variante: VarianteDemo = "configuracion",
): Promise<ActionResult<{ id: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const tenantId = acceso.membership.tenant_id;

  // Reemplaza la demo anterior de esta misma variante.
  const svcPrevio = createServiceRoleClient();
  await svcPrevio
    .from("torneos")
    .delete()
    .eq("tenant_id", tenantId)
    .eq("es_demo", true)
    .eq("nombre", NOMBRE_DEMO[variante]);

  const plantilla = await getPlantilla("voleiplaya");
  const reglas = reglasSchema.parse({
    ...plantilla.reglas,
    participacion: {
      ...plantilla.reglas.participacion,
      solo_clientes: true,
      como_verificar_cliente: "número de factura o membresía del parque",
      max_externos: 1,
      max_referentes: 1,
      que_es_referente: "jugador reconocido de liga o selección departamental",
      min_mujeres_cancha: 1,
    },
    premiacion: {
      ...plantilla.reglas.premiacion,
      politica: "minimo_equipos",
      minimo_equipos: 8,
    },
  });

  const svc = createServiceRoleClient();
  const nombre = NOMBRE_DEMO[variante];
  const { data: torneoData, error } = await svc
    .from("torneos")
    .insert({
      tenant_id: tenantId,
      nombre,
      slug_publico: slugify(nombre),
      deporte: "Voleiplaya",
      modalidad: "Arena",
      rama: "mixta",
      formato: plantilla.formato,
      estado: "borrador",
      ciudad: "Garzón, Huila",
      escenario: "Xtreme Park Fase 4",
      fecha_inicio: "2026-11-04",
      fecha_fin: "2026-11-27",
      cierre_inscripciones: "2026-11-03T23:59:00-05:00",
      cupo_equipos: 28,
      minimo_equipos: 8,
      duracion_partido_minutos: 45,
      cantidad_canchas: 2,
      valor_inscripcion: 200_000,
      premiacion_descripcion: "Exclusivo para clientes, más un externo por equipo.",
      plantilla: "voleiplaya",
      es_demo: true,
      reglas,
    })
    .select("*")
    .single();
  if (error) return { success: false, error: error.message };
  const torneo = torneoData as Torneo;

  const categorias: CategoriaInput[] = [
    { nombre: "3 vs 3", jugadores_en_cancha: 3, max_jugadores: 5, cupo_equipos: 12, premios: [900_000, 400_000, 250_000] },
    { nombre: "5 vs 5", jugadores_en_cancha: 5, max_jugadores: 8, cupo_equipos: 16, premios: [1_200_000, 800_000, 500_000] },
  ];
  const rc = await guardarCategoriasTorneo(torneo.id, categorias);
  if (!rc.success) return { success: false, error: rc.error };

  const { data: catsData } = await svc
    .from("categorias_torneo")
    .select("*")
    .eq("torneo_id", torneo.id)
    .order("orden");
  const [tres, cinco] = (catsData as CategoriaTorneo[]) ?? [];

  // Equipos ficticios en distintos estados para mostrar el flujo completo.
  const equipos = [
    { nombre: "Los Arenosos", cat: tres, estado: "confirmado", pagado: 200_000 },
    { nombre: "Saque Fuerte", cat: tres, estado: "confirmado", pagado: 100_000 },
    { nombre: "Red Caliente", cat: tres, estado: "pendiente", pagado: 0 },
    { nombre: "Titanes del Huila", cat: cinco, estado: "confirmado", pagado: 200_000 },
    { nombre: "Bloqueo Total", cat: cinco, estado: "confirmado", pagado: 200_000 },
    { nombre: "Familia Pérez", cat: cinco, estado: "pendiente", pagado: 0 },
  ] as const;
  const { data: equiposCreados } = await svc.from("equipos_torneo").insert(
    equipos.map((e, i) => ({
      tenant_id: tenantId,
      torneo_id: torneo.id,
      categoria_id: e.cat?.id ?? null,
      nombre: e.nombre,
      responsable_nombre: `Capitán de ejemplo ${i + 1}`,
      responsable_telefono: "3000000000",
      estado: e.estado,
      monto_inscripcion: 200_000,
      monto_pagado: e.pagado,
      metodo_pago: null,
      consentimiento_datos: true,
      confirmado_at: e.estado === "confirmado" ? new Date().toISOString() : null,
    })),
  ).select("id, tenant_id, torneo_id, monto_pagado, categoria_id");
  await sembrarJugadoresDemo(
    torneo,
    (equiposCreados as { id: string; categoria_id: string | null }[]) ?? [],
    [tres, cinco].filter(Boolean),
    rngConSemilla(`${torneo.id}-jugadores`),
  );
  await sembrarPagosDemo(
    (equiposCreados as { id: string; tenant_id: string; torneo_id: string; monto_pagado: number }[]) ?? [],
    rngConSemilla(torneo.id),
  );

  await svc.from("gastos_torneo").insert(
    [
      { categoria: "premiacion", descripcion: "Premiación 3 vs 3", valor_total: 1_550_000 },
      { categoria: "premiacion", descripcion: "Premiación 5 vs 5", valor_total: 2_500_000 },
      { categoria: "arbitraje", descripcion: "Árbitros (estimado)", valor_total: 600_000 },
      { categoria: "hidratacion", descripcion: "Agua y frutas", valor_total: 250_000 },
    ].map((g) => ({ ...g, tenant_id: tenantId, torneo_id: torneo.id, pagado: false })),
  );

  const reglamento = await redactarReglamento(torneo, reglas);
  await svc.from("torneos").update({ reglamento }).eq("id", torneo.id);

  // Las variantes avanzadas parten de la misma base y se llevan a su etapa.
  if (variante !== "configuracion") {
    const r = await simularEtapaDemo(torneo.id, variante === "en_juego" ? "grupos" : "finalizado");
    if (!r.success) return { success: false, error: r.error };
  }

  revalidatePath("/admin/torneos");
  return { success: true, data: { id: torneo.id } };
}


/**
 * Crea un torneo REAL (borrador) a partir de una demo: copia la configuración,
 * reglas, reglamento, categorías, premios, gastos y los equipos con sus
 * jugadores, para que el organizador solo cambie nombres y participantes.
 *
 * Todos los equipos quedan `pendiente` y sin pagos: lo cobrado en la demo es
 * ficticio. No copia partidos (el fixture se genera con los equipos reales).
 * Cuenta para el tope de torneos del organizador.
 */
export async function crearTorneoDesdeDemo(
  demoId: string,
): Promise<ActionResult<{ id: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const demo = await torneoDelUsuario(demoId, acceso.membership);
  if (!demo) return { success: false, error: "Torneo no encontrado" };
  if (!demo.es_demo) return { success: false, error: "Solo se puede copiar un torneo demo" };

  const tenantId = demo.tenant_id;
  if (acceso.membership.rol !== "superadmin") {
    const cupo = await cupoTorneosTenant(tenantId);
    if (!cupo.puedeCrear) {
      return {
        success: false,
        error: `Tu plan permite ${cupo.max} torneo${cupo.max === 1 ? "" : "s"}. Para crear más, escríbenos y te habilitamos el cupo.`,
      };
    }
  }

  const svc = createServiceRoleClient();
  const [cats, premios, gastos, equipos, jugadores] = await Promise.all([
    svc.from("categorias_torneo").select("*").eq("torneo_id", demoId).order("orden"),
    svc.from("premios_torneo").select("*").eq("torneo_id", demoId),
    svc.from("gastos_torneo").select("*").eq("torneo_id", demoId),
    svc.from("equipos_torneo").select("*").eq("torneo_id", demoId).order("created_at"),
    svc.from("jugadores_torneo").select("*").eq("torneo_id", demoId).order("orden"),
  ]);

  type Fila = Record<string, unknown>;
  const omitir = (fila: Fila, claves: string[]): Fila =>
    Object.fromEntries(Object.entries(fila).filter(([k]) => !claves.includes(k)));
  const META = ["id", "torneo_id", "tenant_id", "created_at", "updated_at"];
  const sinMeta = (fila: Fila) => omitir(fila, META);

  // Columnas que no se copian: identidad, estado y lo que pertenece a la demo.
  const config = omitir(demo as unknown as Fila, [
    "id", "slug_publico", "estado", "es_demo", "cobro_tipo", "activado_at", "created_at", "updated_at",
  ]);
  const nombre = demo.nombre.replace(/^\s*\[?demo\]?\s*[:·-]?\s*/i, "").trim() || demo.nombre;

  const { data: nuevoData, error } = await svc
    .from("torneos")
    .insert({
      ...config,
      nombre,
      slug_publico: slugify(nombre),
      estado: "borrador",
      es_demo: false,
    })
    .select("id")
    .single();
  if (error) return { success: false, error: error.message };
  const nuevoId = (nuevoData as { id: string }).id;

  // Si algo falla a mitad de camino se borra el torneo nuevo (cascada) para no
  // dejar una copia a medias que además gaste el cupo.
  const fallar = async (msg: string): Promise<ActionResult<{ id: string }>> => {
    await svc.from("torneos").delete().eq("id", nuevoId);
    return { success: false, error: msg };
  };
  const base = { tenant_id: tenantId, torneo_id: nuevoId };

  // Categorías: se copian una a una para mapear el id viejo → nuevo.
  const mapaCat = new Map<string, string>();
  for (const c of (cats.data as CategoriaTorneo[]) ?? []) {
    const { data, error: e } = await svc
      .from("categorias_torneo")
      .insert({ ...sinMeta(c as unknown as Fila), ...base })
      .select("id")
      .single();
    if (e) return fallar(e.message);
    mapaCat.set(c.id, (data as { id: string }).id);
  }
  const nuevaCat = (id: string | null | undefined) => (id ? (mapaCat.get(id) ?? null) : null);

  const filasPremios = ((premios.data as Fila[]) ?? []).map((p) => ({
    ...sinMeta(p),
    ...base,
    ...("categoria_id" in p ? { categoria_id: nuevaCat(p.categoria_id as string | null) } : {}),
  }));
  if (filasPremios.length > 0) {
    const { error: e } = await svc.from("premios_torneo").insert(filasPremios);
    if (e) return fallar(e.message);
  }

  const filasGastos = ((gastos.data as Fila[]) ?? []).map((g) => ({
    ...sinMeta(g),
    ...base,
    pagado: false,
  }));
  if (filasGastos.length > 0) {
    const { error: e } = await svc.from("gastos_torneo").insert(filasGastos);
    if (e) return fallar(e.message);
  }

  // Equipos: todos pendientes de pago, sin comprobantes ni confirmación.
  const equiposDemo = (equipos.data as EquipoTorneo[]) ?? [];
  const mapaEquipo = new Map<string, string>();
  if (equiposDemo.length > 0) {
    const { data: creados, error: e } = await svc
      .from("equipos_torneo")
      .insert(
        equiposDemo.map((eq) => ({
          ...sinMeta(eq as unknown as Fila),
          ...base,
          categoria_id: nuevaCat(eq.categoria_id),
          estado: "pendiente",
          monto_pagado: 0,
          metodo_pago: null,
          comprobante_url: null,
          confirmado_at: null,
        })),
      )
      .select("id, nombre");
    if (e) return fallar(e.message);
    // `nombre` es único por torneo: sirve para emparejar cada copia con su original.
    const porNombre = new Map(
      ((creados as { id: string; nombre: string }[]) ?? []).map((c) => [c.nombre, c.id]),
    );
    for (const eq of equiposDemo) {
      const nuevo = porNombre.get(eq.nombre);
      if (nuevo) mapaEquipo.set(eq.id, nuevo);
    }
  }

  const filasJugadores = ((jugadores.data as Fila[]) ?? [])
    .filter((j) => mapaEquipo.has(j.equipo_id as string))
    .map((j) => ({
      ...sinMeta(j),
      ...base,
      equipo_id: mapaEquipo.get(j.equipo_id as string),
    }));
  if (filasJugadores.length > 0) {
    const { error: e } = await svc.from("jugadores_torneo").insert(filasJugadores);
    if (e) return fallar(e.message);
  }

  revalidatePath("/admin/torneos");
  return { success: true, data: { id: nuevoId } };
}

// ---------------------------------------------------------------------------
// Simulador de la demo
// ---------------------------------------------------------------------------
export type EtapaDemo = "inscripciones" | "grupos" | "eliminatorias" | "finalizado";

const NOMBRES_DEMO = [
  "Los Arenosos", "Saque Fuerte", "Red Caliente", "Bloqueo Total", "Titanes del Huila",
  "Familia Pérez", "Los Remates", "Playa Garzón", "Sol y Arena", "Club del Saque",
  "Los Tiburones", "Punto de Set", "Mate Final", "Las Águilas", "Furia Opita",
  "Los del Parque", "Arena Roja", "Rally Point", "Doble Toque", "Los Halcones",
  "Volea Brava", "Team Fase 4", "Los Bravos", "Ataque Rápido", "Los Primos",
  "Las Panteras", "Muro de Arena", "Saque y Punto", "Los Recios", "Huila Beach",
];

/**
 * Llena la demo con 30 equipos y la deja en la etapa pedida, con resultados
 * simulados que respetan las reglas (sets, puntos, diferencia de 2):
 * - `inscripciones`: equipos inscribiéndose, unos pagaron y otros deben.
 * - `grupos`: fase de grupos en curso, con partidos en vivo.
 * - `eliminatorias`: grupos cerrados, cuartos jugados y una semifinal en vivo.
 * - `finalizado`: torneo terminado con campeón, subcampeón y tercer puesto.
 * Solo funciona en torneos marcados como demo: borra sus equipos y partidos.
 */
export async function simularEtapaDemo(
  torneoId: string,
  etapa: EtapaDemo,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  if (!torneo.es_demo) {
    return { success: false, error: "El simulador solo funciona en torneos de demostración" };
  }

  const svc = createServiceRoleClient();
  const { data: catsData } = await svc
    .from("categorias_torneo")
    .select("*")
    .eq("torneo_id", torneoId)
    .order("orden");
  const categorias = (catsData as CategoriaTorneo[]) ?? [];
  if (categorias.length === 0) {
    return { success: false, error: "Guarda primero las categorías del torneo" };
  }

  // 30 equipos: 14 en la primera categoría y 16 en la segunda (o repartidos).
  const cupos =
    categorias.length === 2
      ? [14, 16]
      : categorias.map((_, i) =>
          Math.floor(30 / categorias.length) + (i < 30 % categorias.length ? 1 : 0),
        );
  for (const [i, c] of categorias.entries()) {
    c.cupo_equipos = cupos[i];
    await svc.from("categorias_torneo").update({ cupo_equipos: cupos[i] }).eq("id", c.id);
  }

  await svc.from("encuentros").delete().eq("torneo_id", torneoId);
  await svc.from("equipos_torneo").delete().eq("torneo_id", torneoId);

  const rng = rngConSemilla(`${torneoId}-${etapa}`);
  const reglas = leerReglas(torneo.reglas);
  const enInscripciones = etapa === "inscripciones";

  // --- Equipos ---
  let n = 0;
  const filasEquipos = categorias.flatMap((c) => {
    const cuantos = enInscripciones ? Math.round(c.cupo_equipos * 0.75) : c.cupo_equipos;
    const valor = inscripcionCategoria(c, torneo);
    return Array.from({ length: cuantos }, () => {
      const i = n++;
      const r = rng();
      // En inscripciones: unos confirmados al día, otros con abono, otros pendientes.
      const estado = enInscripciones && r < 0.25 ? "pendiente" : "confirmado";
      const pagado =
        estado === "pendiente" ? 0 : r < 0.4 ? Math.round(valor / 2) : r < 0.5 && enInscripciones ? 0 : valor;
      return {
        tenant_id: torneo.tenant_id,
        torneo_id: torneoId,
        categoria_id: c.id,
        nombre: NOMBRES_DEMO[i % NOMBRES_DEMO.length],
        responsable_nombre: `Capitán de ejemplo ${i + 1}`,
        responsable_telefono: "3000000000",
        estado,
        monto_inscripcion: valor,
        monto_pagado: pagado,
        metodo_pago: null,
        consentimiento_datos: true,
        confirmado_at: estado === "confirmado" ? new Date().toISOString() : null,
      };
    });
  });
  const { data: equiposData, error: errEquipos } = await svc
    .from("equipos_torneo")
    .insert(filasEquipos)
    .select("id, categoria_id, tenant_id, torneo_id, monto_pagado");
  if (errEquipos) return { success: false, error: errEquipos.message };
  const equipos =
    (equiposData as {
      id: string;
      categoria_id: string;
      tenant_id: string;
      torneo_id: string;
      monto_pagado: number;
    }[]) ?? [];
  await sembrarPagosDemo(equipos, rng);
  await sembrarJugadoresDemo(torneo, equipos, categorias, rng);

  // --- Partidos ---
  const encuentros: Omit<Encuentro, "id" | "created_at" | "updated_at">[] = [];
  if (!enInscripciones) {
    const inicio = new Date(`${torneo.fecha_inicio ?? new Date().toISOString().slice(0, 10)}T17:00:00-05:00`);
    const canchas = Math.max(1, torneo.cantidad_canchas);
    // Franjas por día: cada partido toma la siguiente cancha libre y, cuando se
    // llenan todas, pasa a la hora siguiente. Nunca dos partidos en la misma
    // cancha a la misma hora.
    const franjas = new Map<number, number>();
    const horario = (dia: number) => {
      const franja = franjas.get(dia) ?? 0;
      franjas.set(dia, franja + 1);
      const d = new Date(inicio);
      d.setDate(d.getDate() + dia);
      d.setHours(d.getHours() + Math.floor(franja / canchas));
      return { programado_at: d.toISOString(), cancha: (franja % canchas) + 1 };
    };
    const partido = (
      c: CategoriaTorneo,
      fase: FaseEncuentro,
      a: string | null,
      b: string | null,
      estado: EstadoEncuentro,
      extra: { grupo?: string; ronda?: number; orden: number; dia: number },
    ) => {
      const sets =
        estado === "finalizado"
          ? simularPartido(reglas.juego, rng)
          : estado === "en_vivo"
            ? simularEnVivo(reglas.juego, rng)
            : [];
      const ganaA = sets.filter(([x, y]) => x > y).length > sets.filter(([x, y]) => y > x).length;
      const fila = {
        tenant_id: torneo.tenant_id,
        torneo_id: torneoId,
        categoria_id: c.id,
        fase,
        grupo: extra.grupo ?? null,
        ronda: extra.ronda ?? 1,
        orden: extra.orden,
        equipo_a_id: a,
        equipo_b_id: b,
        ...horario(extra.dia),
        estado,
        sets,
        ganador_id: estado === "finalizado" ? (ganaA ? a : b) : null,
        sala_marcador: null,
      };
      encuentros.push(fila);
      return fila;
    };

    for (const [ci, c] of categorias.entries()) {
      const ids = equipos.filter((e) => e.categoria_id === c.id).map((e) => e.id);
      const grupos = armarGrupos(ids, 4);
      const delGrupo: typeof encuentros = [];
      let enVivo = 0;

      for (const g of grupos) {
        const jornadas = todosContraTodos(g.equipos);
        jornadas.forEach((cruces, r) => {
          cruces.forEach(([a, b], i) => {
            const ultima = r === jornadas.length - 1;
            let estado: EstadoEncuentro = "finalizado";
            if (etapa === "grupos" && ultima) {
              estado = enVivo < canchas ? "en_vivo" : "programado";
              if (estado === "en_vivo") enVivo += 1;
            }
            delGrupo.push(
              partido(c, "grupos", a, b, estado, {
                grupo: g.nombre,
                ronda: r + 1,
                orden: i,
                dia: r * 7 + ci,
              }),
            );
          });
        });
      }
      if (etapa === "grupos") continue;

      // Clasifican los dos primeros de cada grupo.
      const tablas = grupos.map((g) =>
        calcularTabla(
          g.equipos,
          delGrupo.filter((e) => e.grupo === g.nombre),
          reglas.tabla,
        ),
      );
      let ronda: [string | null, string | null][] = crucesEliminatoria(
        tablas.map((t) => t[0]?.equipoId ?? null),
        tablas.map((t) => t[1]?.equipoId ?? null),
      );
      let fase: FaseEncuentro | null = faseEliminatoria(ronda.length * 2);
      const dia = 21 + ci;

      while (fase) {
        const ganadores: (string | null)[] = [];
        const perdedores: (string | null)[] = [];
        for (const [i, [a, b]] of ronda.entries()) {
          let estado: EstadoEncuentro = "finalizado";
          if (etapa === "eliminatorias") {
            if (fase === "final") estado = "programado";
            else if (fase === "semifinal" && i === 1) estado = "en_vivo";
          }
          if (!a || !b) estado = "programado";
          const fila = partido(c, fase, a, b, estado, {
            orden: i,
            dia: fase === "final" ? dia + 2 : dia,
          });
          const ganador = fila.ganador_id;
          ganadores.push(ganador);
          perdedores.push(ganador ? (ganador === a ? b : a) : null);
        }
        if (fase === "semifinal") {
          const finalista = etapa === "eliminatorias" ? "programado" : "finalizado";
          partido(
            c,
            "tercer_puesto",
            perdedores[0],
            perdedores[1],
            perdedores[0] && perdedores[1] ? finalista : "programado",
            { orden: 0, dia: dia + 2 },
          );
          ronda = [[ganadores[0], ganadores[1]]];
          fase = "final";
          continue;
        }
        if (fase === "final") break;
        ronda = Array.from({ length: Math.ceil(ganadores.length / 2) }, (_, i) => [
          ganadores[i * 2] ?? null,
          ganadores[i * 2 + 1] ?? null,
        ]);
        fase = siguienteFase(fase);
      }
    }

    if (encuentros.length > 0) {
      const { error } = await svc.from("encuentros").insert(encuentros);
      if (error) return { success: false, error: error.message };
    }
  }

  const estadoTorneo =
    etapa === "inscripciones" ? "inscripciones" : etapa === "finalizado" ? "finalizado" : "en_curso";
  await svc
    .from("torneos")
    .update({
      estado: estadoTorneo,
      cupo_equipos: cupos.reduce((s, v) => s + v, 0),
      activado_at: torneo.activado_at ?? new Date().toISOString(),
    })
    .eq("id", torneoId);

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

// ---------------------------------------------------------------------------
// Fixture y resultados (torneos reales)
// ---------------------------------------------------------------------------
const opcionesFixtureSchema = z.object({
  /** grupos → luego eliminatorias · liga → todos contra todos · eliminacion → llave directa. */
  modo: z.enum(["grupos", "liga", "eliminacion"]),
  por_grupo: z.number().int().min(3).max(8).default(4),
  fecha_inicio: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Elige la fecha del primer partido"),
  hora_inicio: z.string().regex(/^\d{2}:\d{2}$/, "Elige la hora del primer partido"),
  dias_entre_jornadas: z.number().int().min(0).max(30).default(7),
});

export type OpcionesFixture = z.input<typeof opcionesFixtureSchema>;

type FilaEncuentro = Omit<Encuentro, "id" | "created_at" | "updated_at">;

async function encuentrosDeCategoria(
  torneoId: string,
  categoriaId: string | null,
): Promise<Encuentro[]> {
  const svc = createServiceRoleClient();
  let q = svc.from("encuentros").select("*").eq("torneo_id", torneoId);
  q = categoriaId ? q.eq("categoria_id", categoriaId) : q.is("categoria_id", null);
  const { data } = await q;
  return (data as Encuentro[]) ?? [];
}

/** Filas de la llave (con horarios) a partir de los sembrados. */
function filasLlave(
  torneo: Torneo,
  categoriaId: string | null,
  sembrados: string[],
  diaBase: number,
  horario: { fechaInicio: string; horaInicio: string; diasEntreJornadas: number },
): FilaEncuentro[] {
  const llave = armarLlave(sembrados);
  const fases = [...new Set(llave.map((p) => p.fase))];
  // Una jornada por ronda; tercer puesto y final el mismo día.
  const diaDe = (fase: FaseEncuentro) => {
    const ronda = fases.filter((f) => f !== "tercer_puesto").indexOf(fase === "tercer_puesto" ? "final" : fase);
    return diaBase + Math.max(0, ronda) * Math.max(1, horario.diasEntreJornadas);
  };
  const horarios = asignarHorarios(llave.map((p) => diaDe(p.fase)), {
    fechaInicio: horario.fechaInicio,
    horaInicio: horario.horaInicio,
    canchas: torneo.cantidad_canchas,
    duracionMin: torneo.duracion_partido_minutos ?? 45,
  });
  return llave.map((p, i) => {
    // Pase directo: un solo equipo en la primera ronda → gana sin jugar.
    const directo = (p.a && !p.b) || (!p.a && p.b);
    const esPrimera = p.fase === llave[0].fase;
    return {
      tenant_id: torneo.tenant_id,
      torneo_id: torneo.id,
      categoria_id: categoriaId,
      fase: p.fase,
      grupo: null,
      ronda: 1,
      orden: p.orden,
      equipo_a_id: p.a,
      equipo_b_id: p.b,
      ...horarios[i],
      estado: directo && esPrimera ? "wo" : "programado",
      sets: [],
      ganador_id: directo && esPrimera ? (p.a ?? p.b) : null,
      sala_marcador: null,
    };
  });
}

/** Pone al ganador (y al perdedor de semifinal) en el partido que sigue. */
async function avanzarLlave(e: Encuentro): Promise<string | null> {
  if (e.fase === "grupos" || !e.ganador_id) return null;
  const perdedorId = e.ganador_id === e.equipo_a_id ? e.equipo_b_id : e.equipo_a_id;
  const destino = destinoEnLlave(e.fase, e.orden);
  const todos = await encuentrosDeCategoria(e.torneo_id, e.categoria_id);
  const svc = createServiceRoleClient();
  for (const [quien, d] of [
    [e.ganador_id, destino.ganador],
    [perdedorId, destino.perdedor],
  ] as const) {
    if (!d) continue;
    // Si el organizador intercambió equipos en la ronda siguiente, se respeta: el equipo que ya
    // está en esa ronda no se duplica, y si este partido cambió de ganador, el nuevo ocupa el
    // lugar donde quedó el anterior (aunque no sea su casilla original de la llave).
    const otro: string | null = quien === e.ganador_id ? perdedorId : e.ganador_id;
    const enFase = (id: string | null) =>
      !!id && todos.some((m) => m.fase === d.fase && (m.equipo_a_id === id || m.equipo_b_id === id));
    if (enFase(quien)) continue;
    const dondeOtro: Encuentro | undefined = otro
      ? todos.find((m) => m.fase === d.fase && (m.equipo_a_id === otro || m.equipo_b_id === otro))
      : undefined;
    const siguiente = dondeOtro ?? todos.find((m) => m.fase === d.fase && m.orden === d.orden);
    if (!siguiente) continue;
    const columna = dondeOtro
      ? dondeOtro.equipo_a_id === otro
        ? "equipo_a_id"
        : "equipo_b_id"
      : d.lado === "a"
        ? "equipo_a_id"
        : "equipo_b_id";
    if (siguiente[columna] === quien) continue;
    if (siguiente.estado !== "programado") {
      return "El partido siguiente de la llave ya empezó: corrige primero ese resultado.";
    }
    await svc.from("encuentros").update({ [columna]: quien }).eq("id", siguiente.id);
  }
  return null;
}

/**
 * Genera el fixture de una categoría con los equipos CONFIRMADOS: grupos
 * (luego eliminatorias), liga o eliminación directa, con fecha, hora y cancha.
 * Se puede rehacer mientras no haya resultados.
 */
export async function generarFixture(
  torneoId: string,
  categoriaId: string | null,
  input: OpcionesFixture,
): Promise<ActionResult<{ partidos: number }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const parsed = opcionesFixtureSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const o = parsed.data;

  const existentes = await encuentrosDeCategoria(torneoId, categoriaId);
  if (existentes.some((e) => e.estado === "en_vivo" || (e.estado === "finalizado" && e.sets.length > 0))) {
    return { success: false, error: "Ya hay partidos jugados: los partidos no se pueden rehacer." };
  }

  const svc = createServiceRoleClient();
  let q = svc.from("equipos_torneo").select("id").eq("torneo_id", torneoId).eq("estado", "confirmado");
  q = categoriaId ? q.eq("categoria_id", categoriaId) : q;
  const { data: equiposData } = await q.order("confirmado_at");
  const ids = ((equiposData as { id: string }[]) ?? []).map((e) => e.id);
  if (ids.length < 2) {
    return { success: false, error: "Se necesitan al menos 2 equipos confirmados para armar los partidos." };
  }

  const horario = {
    fechaInicio: o.fecha_inicio,
    horaInicio: o.hora_inicio,
    diasEntreJornadas: o.dias_entre_jornadas,
  };
  let filas: FilaEncuentro[] = [];

  if (o.modo === "eliminacion") {
    filas = filasLlave(torneo, categoriaId, ids, 0, horario);
  } else {
    const grupos = o.modo === "liga" ? [{ nombre: "A", equipos: ids }] : armarGrupos(ids, o.por_grupo);
    const base: Omit<FilaEncuentro, "programado_at" | "cancha">[] = [];
    const dias: number[] = [];
    for (const g of grupos) {
      todosContraTodos(g.equipos).forEach((cruces, r) => {
        cruces.forEach(([a, b], i) => {
          base.push({
            tenant_id: torneo.tenant_id,
            torneo_id: torneo.id,
            categoria_id: categoriaId,
            fase: "grupos",
            grupo: o.modo === "liga" ? null : g.nombre,
            ronda: r + 1,
            orden: i,
            equipo_a_id: a,
            equipo_b_id: b,
            estado: "programado",
            sets: [],
            ganador_id: null,
            sala_marcador: null,
          });
          dias.push(r * o.dias_entre_jornadas);
        });
      });
    }
    const horarios = asignarHorarios(dias, {
      fechaInicio: o.fecha_inicio,
      horaInicio: o.hora_inicio,
      canchas: torneo.cantidad_canchas,
      duracionMin: torneo.duracion_partido_minutos ?? 45,
    });
    filas = base.map((f, i) => ({ ...f, ...horarios[i] }));
  }

  let del = svc.from("encuentros").delete().eq("torneo_id", torneoId);
  del = categoriaId ? del.eq("categoria_id", categoriaId) : del.is("categoria_id", null);
  await del;
  const { data: creados, error } = await svc.from("encuentros").insert(filas).select("*");
  if (error) return { success: false, error: error.message };

  // Los pases directos avanzan solos a la ronda siguiente.
  for (const e of ((creados as Encuentro[]) ?? []).filter((m) => m.estado === "wo")) {
    await avanzarLlave(e);
  }
  if (torneo.estado === "inscripciones") {
    await svc.from("torneos").update({ estado: "programado" }).eq("id", torneoId);
  }

  await avisarPartidosNuevos(torneo, `Partidos listos: ${filas.length} creados`);

  revalidarTorneo(torneo);
  return { success: true, data: { partidos: filas.length } };
}

/**
 * Cuando terminan los grupos: arma la llave con los mejores de cada grupo
 * (primeros, luego segundos…) según la tabla calculada con las reglas.
 */
export async function generarEliminatorias(
  torneoId: string,
  categoriaId: string | null,
  clasificanPorGrupo: number,
  fechaInicio: string,
  horaInicio: string,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const todos = await encuentrosDeCategoria(torneoId, categoriaId);
  const deGrupos = todos.filter((e) => e.fase === "grupos");
  if (deGrupos.length === 0) return { success: false, error: "Primero genera la fase de grupos." };
  if (todos.some((e) => esLlavePrincipal(e.fase))) {
    return { success: false, error: "Las eliminatorias ya fueron generadas." };
  }
  const pendientes = deGrupos.filter((e) => e.estado !== "finalizado" && e.estado !== "wo").length;
  if (pendientes > 0) {
    return { success: false, error: `Faltan ${pendientes} partido(s) de grupos por terminar.` };
  }

  const reglas = leerReglas(torneo.reglas);
  const fuera = await idsFueraDeJuego(torneo.id);
  const grupos = [...new Set(deGrupos.map((e) => e.grupo ?? ""))].sort();
  const tablas = grupos.map((g) => {
    const partidos = deGrupos.filter((e) => (e.grupo ?? "") === g);
    const ids = ([...new Set(partidos.flatMap((e) => [e.equipo_a_id, e.equipo_b_id]).filter(Boolean))] as string[]).filter(
      (id) => !fuera.has(id),
    );
    return calcularTabla(ids, partidos, reglas.tabla);
  });
  const sembrados: string[] = [];
  for (let puesto = 0; puesto < Math.max(1, clasificanPorGrupo); puesto++) {
    for (const t of tablas) if (t[puesto]) sembrados.push(t[puesto].equipoId);
  }
  if (sembrados.length < 2) return { success: false, error: "No hay suficientes clasificados." };

  const filas = filasLlave(torneo, categoriaId, sembrados, 0, {
    fechaInicio,
    horaInicio,
    diasEntreJornadas: 1,
  });
  const svc = createServiceRoleClient();
  const { data: creados, error } = await svc.from("encuentros").insert(filas).select("*");
  if (error) return { success: false, error: error.message };
  for (const e of ((creados as Encuentro[]) ?? []).filter((m) => m.estado === "wo")) {
    await avanzarLlave(e);
  }
  await avisarPartidosNuevos(torneo, "Eliminatorias listas");

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/**
 * Llave estilo Mundial: arma las eliminatorias antes de que terminen los grupos
 * ("1° A vs 4° B", "Ganador cuartos 1"…). Los lugares se llenan solos cuando
 * cada grupo termina. Mismos cruces que `generarEliminatorias`.
 */
export async function armarLlaveAnticipada(
  torneoId: string,
  categoriaId: string | null,
): Promise<ActionResult<{ partidos: number }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const todos = await encuentrosDeCategoria(torneoId, categoriaId);
  const deGrupos = todos.filter((e) => e.fase === "grupos");
  if (deGrupos.length === 0) return { success: false, error: "Primero genera la fase de grupos." };
  if (todos.some((e) => esLlavePrincipal(e.fase))) {
    return { success: false, error: "La llave ya está armada." };
  }
  const grupos = [...new Set(deGrupos.map((e) => e.grupo ?? ""))].sort();
  const clasifican = leerReglas(torneo.reglas).tabla.clasifican;
  const porGrupo = Math.min(
    ...grupos.map(
      (g) =>
        new Set(deGrupos.filter((e) => (e.grupo ?? "") === g).flatMap((e) => [e.equipo_a_id, e.equipo_b_id])).size,
    ),
  );
  if (clasifican > porGrupo) {
    return { success: false, error: `Clasifican ${clasifican} por grupo, pero hay grupos de ${porGrupo} equipos.` };
  }
  const codigos = sembradosDesdeGrupos(grupos, clasifican);
  if (codigos.length < 2) return { success: false, error: "No hay suficientes clasificados." };

  const filas: FilaEncuentro[] = armarLlave(codigos).map((p) => ({
    tenant_id: torneo.tenant_id,
    torneo_id: torneo.id,
    categoria_id: categoriaId,
    fase: p.fase,
    grupo: null,
    ronda: 1,
    orden: p.orden,
    equipo_a_id: null,
    equipo_b_id: null,
    origen_a: p.a,
    origen_b: p.b,
    cancha: null,
    programado_at: null,
    estado: "programado",
    sets: [],
    ganador_id: null,
    sala_marcador: null,
  }));
  const svc = createServiceRoleClient();
  const { error } = await svc.from("encuentros").insert(filas);
  if (error) return { success: false, error: error.message };

  // Si algún grupo ya terminó, sus lugares se llenan de una vez.
  await completarLlaveDesdeGrupos(torneo, categoriaId);
  await avisarPartidosNuevos(torneo, "Llave de eliminatorias lista");
  revalidarTorneo(torneo);
  return { success: true, data: { partidos: filas.length } };
}

/**
 * Llena los lugares de la llave anticipada con la tabla de cada grupo que ya
 * terminó (y los vacía si un grupo se reabre por una corrección). Solo toca
 * partidos que no han empezado. Un lugar sin rival (pase directo) avanza solo.
 */
async function completarLlaveDesdeGrupos(torneo: Torneo, categoriaId: string | null): Promise<void> {
  const todos = await encuentrosDeCategoria(torneo.id, categoriaId);
  // La consolación guarda texto en `origen_*` («Mejor perdedor»): no sale de las posiciones.
  const conOrigen = todos.filter((m) => esLlavePrincipal(m.fase) && (m.origen_a || m.origen_b));
  if (conOrigen.length === 0) return;

  const reglas = leerReglas(torneo.reglas);
  const deGrupos = todos.filter((m) => m.fase === "grupos");
  const fuera = await idsFueraDeJuego(torneo.id);
  const posiciones = new Map<string, string[] | null>();
  for (const g of new Set(deGrupos.map((m) => m.grupo ?? ""))) {
    const partidos = deGrupos.filter((m) => (m.grupo ?? "") === g);
    const completo = partidos.every((m) => m.estado === "finalizado" || m.estado === "wo");
    const ids = ([...new Set(partidos.flatMap((m) => [m.equipo_a_id, m.equipo_b_id]).filter(Boolean))] as string[]).filter(
      (id) => !fuera.has(id),
    );
    posiciones.set(g, completo ? calcularTabla(ids, partidos, reglas.tabla).map((f) => f.equipoId) : null);
  }

  const svc = createServiceRoleClient();
  for (const m of conOrigen) {
    if (m.estado !== "programado") continue;
    const cambios: Partial<Encuentro> = {};
    for (const lado of ["a", "b"] as const) {
      const codigo = lado === "a" ? m.origen_a : m.origen_b;
      const o = codigo ? leerOrigen(codigo) : null;
      if (!o) continue;
      const quien = posiciones.get(o.grupo)?.[o.puesto - 1] ?? null;
      const columna = lado === "a" ? "equipo_a_id" : "equipo_b_id";
      if (m[columna] !== quien) cambios[columna] = quien;
    }
    const a = cambios.equipo_a_id !== undefined ? cambios.equipo_a_id : m.equipo_a_id;
    const b = cambios.equipo_b_id !== undefined ? cambios.equipo_b_id : m.equipo_b_id;
    // Pase directo: un lado sin origen (no hay rival) y el otro ya definido.
    const directo = (!m.origen_a && b && !a) || (!m.origen_b && a && !b);
    if (directo) {
      cambios.estado = "wo";
      cambios.ganador_id = a ?? b;
    }
    if (Object.keys(cambios).length === 0) continue;
    await svc.from("encuentros").update(cambios).eq("id", m.id);
    if (directo) await avanzarLlave({ ...m, ...cambios } as Encuentro);
  }
}

// ---------------------------------------------------------------------------
// Torneo consolación (zona naranja): cruces, mejor perdedor, semifinales y final
// ---------------------------------------------------------------------------
/**
 * Arma la llave de consolación con la zona naranja de cada grupo (Configuración → Tabla →
 * «Torneo consolación», posiciones desde/hasta). Requiere los grupos terminados y DOS grupos.
 * Los cruces quedan sin hora: se programan como cualquier partido. Semifinales y final se
 * llenan solas al cargar los resultados (ganadores por puntos y mejor perdedor).
 */
export async function generarConsolacion(
  torneoId: string,
  categoriaId: string | null,
): Promise<ActionResult<{ partidos: number }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const reglas = leerReglas(torneo.reglas);
  const zona = reglas.tabla.consolacion;
  if (!zona?.activo) {
    return { success: false, error: "Activa primero el torneo consolación en Configuración → Tabla." };
  }
  const todos = await encuentrosDeCategoria(torneoId, categoriaId);
  if (todos.some((e) => esConsolacion(e.fase))) {
    return { success: false, error: "La consolación ya está armada. Para cambiarla, primero «Deshacer consolación»." };
  }
  const deGrupos = todos.filter((e) => e.fase === "grupos");
  if (deGrupos.length === 0) return { success: false, error: "Primero genera la fase de grupos." };
  const pendientes = deGrupos.filter((e) => e.estado !== "finalizado" && e.estado !== "wo").length;
  if (pendientes > 0) {
    return { success: false, error: `Faltan ${pendientes} partido(s) de grupos por terminar.` };
  }
  const grupos = [...new Set(deGrupos.map((e) => e.grupo ?? ""))].sort();
  if (grupos.length !== 2) {
    return { success: false, error: `La consolación automática es para 2 grupos (hay ${grupos.length}).` };
  }
  const k = zona.hasta - zona.desde + 1;
  if (k < 1 || k > 4) {
    return { success: false, error: "La zona de consolación debe tener entre 1 y 4 posiciones por grupo." };
  }

  const fuera = await idsFueraDeJuego(torneo.id);
  const zonaDe = (g: string) => {
    const partidos = deGrupos.filter((e) => (e.grupo ?? "") === g);
    const ids = ([...new Set(partidos.flatMap((e) => [e.equipo_a_id, e.equipo_b_id]).filter(Boolean))] as string[]).filter(
      (id) => !fuera.has(id),
    );
    return calcularTabla(ids, partidos, reglas.tabla)
      .slice(zona.desde - 1, zona.hasta)
      .map((f) => f.equipoId);
  };
  const [zonaA, zonaB] = grupos.map(zonaDe);
  if (zonaA.length !== k || zonaB.length !== k) {
    return {
      success: false,
      error: `Cada grupo debe tener equipos en las posiciones ${zona.desde} a ${zona.hasta}.`,
    };
  }

  const base = {
    tenant_id: torneo.tenant_id,
    torneo_id: torneo.id,
    categoria_id: categoriaId,
    grupo: null,
    ronda: 1,
    cancha: null,
    programado_at: null,
    estado: "programado" as const,
    sets: [] as [number, number][],
    ganador_id: null,
    sala_marcador: null,
  };
  const cruces = crucesConsolacion(zonaA, zonaB);
  const filas: FilaEncuentro[] = [
    ...cruces.map(([a, b], i) => ({
      ...base,
      fase: "consolacion" as const,
      orden: i,
      equipo_a_id: a,
      equipo_b_id: b,
      origen_a: null,
      origen_b: null,
    })),
    ...rondasConsolacion(cruces.length).map((r) => ({
      ...base,
      fase: r.fase,
      orden: r.orden,
      equipo_a_id: null,
      equipo_b_id: null,
      origen_a: r.origen_a,
      origen_b: r.origen_b,
    })),
  ];
  const svc = createServiceRoleClient();
  const { error } = await svc.from("encuentros").insert(filas);
  if (error) {
    return {
      success: false,
      error: /fase_check/.test(error.message)
        ? "Falta actualizar la base de datos para la consolación. Avísale al administrador de la plataforma."
        : error.message,
    };
  }
  await avisarPartidosNuevos(torneo, `${zona.nombre?.trim() || "Torneo consolación"} armado`);
  revalidarTorneo(torneo);
  return { success: true, data: { partidos: filas.length } };
}

/** Borra la llave de consolación mientras ninguno de sus partidos haya empezado. */
export async function deshacerConsolacion(torneoId: string, categoriaId: string | null): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  const todos = (await encuentrosDeCategoria(torneoId, categoriaId)).filter((e) => esConsolacion(e.fase));
  if (todos.length === 0) return { success: false, error: "No hay consolación armada." };
  if (todos.some((e) => e.estado !== "programado" || e.sets.length > 0 || e.sala_marcador)) {
    return { success: false, error: "Ya empezó un partido de consolación: no se puede deshacer." };
  }
  const svc = createServiceRoleClient();
  const { error } = await svc.from("encuentros").delete().in("id", todos.map((e) => e.id));
  if (error) return { success: false, error: error.message };
  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/**
 * Llena (o vacía) semifinales y final de consolación según los resultados. Solo cambia partidos
 * que no han empezado; si uno ya empezó y su cruce cambiaría, devuelve el error.
 */
async function actualizarConsolacion(torneoId: string, categoriaId: string | null): Promise<string | null> {
  const todos = (await encuentrosDeCategoria(torneoId, categoriaId)).filter((e) => esConsolacion(e.fase));
  const svc = createServiceRoleClient();
  for (const d of equiposConsolacion(todos)) {
    const m = todos.find((x) => x.fase === d.fase && x.orden === d.orden);
    if (!m || (m.equipo_a_id === d.a && m.equipo_b_id === d.b)) continue;
    if (m.estado !== "programado" || m.sets.length > 0) {
      return "El partido siguiente de la consolación ya empezó: corrige primero ese resultado.";
    }
    await svc.from("encuentros").update({ equipo_a_id: d.a, equipo_b_id: d.b }).eq("id", m.id);
  }
  return null;
}

/** ¿Cambiar este resultado movería a alguien en un partido de consolación que ya empezó? */
async function consolacionBloqueada(e: Encuentro, actualizado: Encuentro): Promise<boolean> {
  const todos = (await encuentrosDeCategoria(e.torneo_id, e.categoria_id)).filter((m) => esConsolacion(m.fase));
  const simulados = todos.map((m) => (m.id === e.id ? actualizado : m));
  const antes = equiposConsolacion(todos);
  const despues = equiposConsolacion(simulados);
  return despues.some((d, i) => {
    const m = todos.find((x) => x.fase === d.fase && x.orden === d.orden);
    const cambia = d.a !== antes[i]?.a || d.b !== antes[i]?.b;
    return !!m && cambia && (m.estado !== "programado" || m.sets.length > 0);
  });
}

// ---------------------------------------------------------------------------
// Programación de partidos (calendario del torneo) y edición de horarios
// ---------------------------------------------------------------------------
/**
 * Equipo (de `equipos`) que ya juega a esa misma hora en otro partido (otra cancha), o `null`.
 * Un equipo no puede estar en dos canchas a la vez: nunca se permite, ni a mano.
 */
function equipoCruzado(
  otros: { id: string; equipo_a_id: string | null; equipo_b_id: string | null; programado_at: string | null }[],
  equipos: (string | null)[],
  iso: string,
  excluir: Set<string>,
): string | null {
  const ms = new Date(iso).getTime();
  for (const o of otros) {
    if (excluir.has(o.id) || !o.programado_at || new Date(o.programado_at).getTime() !== ms) continue;
    for (const id of equipos) if (id && (o.equipo_a_id === id || o.equipo_b_id === id)) return id;
  }
  return null;
}

const programarSchema = z.object({
  desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Elige desde qué día programar"),
  dias: z.number().int().min(1).max(30),
  /**
   * Qué se programa:
   * - `sin_fecha`: solo los partidos sin fecha (lo de siempre).
   * - `conflictos`: además, los ya programados que chocan con las restricciones de sus equipos.
   * - `todo`: rehace la programación de todos los partidos no jugados desde `desde`.
   * - `seleccion`: solo los partidos elegidos en `ids` (uno, varios o todos); lo demás queda igual.
   */
  modo: z.enum(["sin_fecha", "conflictos", "todo", "seleccion"]).default("sin_fecha"),
  /** Con modo `seleccion`: los partidos no jugados (con o sin fecha) que se programan de nuevo; el resto no se toca. */
  ids: z.array(z.string().uuid()).max(500).optional(),
  /** Último día en que se programa (p. ej. domingo de «esta semana» o de «la siguiente»). */
  hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Partidos por día (todas las canchas). Vacío = el del calendario del torneo. */
  por_dia: z.number().int().min(1).max(40).optional(),
  /**
   * Partidos que se dejan exactamente en este turno (los que el organizador marcó «Conservar» en la
   * propuesta o ajustó a mano). No se vuelven a sugerir; ocupan su turno y cuentan en la carga.
   */
  fijos: z
    .array(z.object({ id: z.string().uuid(), programado_at: z.string(), cancha: z.number().int().min(1) }))
    .max(500)
    .optional(),
  /** Si viene, solo se programan los partidos sin fecha de ese equipo (p. ej. uno que llegó tarde). */
  equipo_id: z.string().uuid().optional(),
  /** Canchas en las que se programa (por defecto, todas las del torneo). */
  canchas: z.array(z.number().int().min(1)).optional(),
});

/**
 * Reparte los partidos sin fecha (con los dos equipos definidos) en los
 * próximos días de juego del calendario. Con `aplicar = false` solo devuelve
 * la propuesta, para revisarla; el cálculo es el mismo al guardar.
 */
export async function programarPartidos(
  torneoId: string,
  categoriaId: string | null,
  input: z.input<typeof programarSchema>,
  aplicar: boolean,
): Promise<
  ActionResult<{
    propuesta: { id: string; programado_at: string; cancha: number; grupo: string | null; fase: string; a: string; b: string; antes: string | null }[];
    sinFecha: number;
    /** Partidos que no caben en ningún turno (quedarán «Por programar»), con el porqué. */
    sinCupo: { a: string; b: string; motivo: string }[];
  }>
> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  const parsed = programarSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };

  if (parsed.data.canchas?.some((c) => c > Math.max(1, torneo.cantidad_canchas))) {
    return { success: false, error: `El torneo tiene ${torneo.cantidad_canchas} cancha(s).` };
  }

  const svc = createServiceRoleClient();
  const [{ data: todosData }, { data: eqs }] = await Promise.all([
    svc.from("encuentros").select("*").eq("torneo_id", torneoId),
    svc.from("equipos_torneo").select("id, nombre, restricciones_horario").eq("torneo_id", torneoId),
  ]);
  const equipos = (eqs as { id: string; nombre: string; restricciones_horario: unknown }[]) ?? [];
  const restricciones = new Map<string, RestriccionesEquipo>(
    equipos.map((e) => [e.id, leerRestricciones(e.restricciones_horario)]),
  );
  const nombre = (id: string | null) => equipos.find((e) => e.id === id)?.nombre ?? "Equipo";
  const choque = (m: Encuentro) =>
    m.programado_at
      ? choquePartido(m.programado_at, [
          { nombre: nombre(m.equipo_a_id), restricciones: restricciones.get(m.equipo_a_id ?? "") },
          { nombre: nombre(m.equipo_b_id), restricciones: restricciones.get(m.equipo_b_id ?? "") },
        ])
      : null;

  const todos = (todosData as Encuentro[]) ?? [];
  const deCategoria = todos.filter((m) => m.categoria_id === categoriaId);
  const conEquipos = (m: Encuentro) => m.estado === "programado" && !!m.equipo_a_id && !!m.equipo_b_id;
  const soloEquipo = parsed.data.equipo_id;
  const modo0 = parsed.data.modo;
  const sinFecha = deCategoria.filter(
    (m) =>
      conEquipos(m) &&
      !m.programado_at &&
      (modo0 !== "seleccion" || (parsed.data.ids ?? []).includes(m.id)) &&
      (!soloEquipo || m.equipo_a_id === soloEquipo || m.equipo_b_id === soloEquipo),
  );
  // Partidos con fecha que se vuelven a programar (no jugados y a partir de `desde`).
  const desdeISO = new Date(`${parsed.data.desde}T00:00:00-05:00`).getTime();
  const { modo } = parsed.data;
  const idsElegidos = new Set(parsed.data.ids ?? []);
  if (modo === "seleccion" && idsElegidos.size === 0) {
    return { success: false, error: "Marca al menos un partido para reprogramar." };
  }
  const reprogramar = deCategoria.filter(
    (m) =>
      conEquipos(m) &&
      !!m.programado_at &&
      (modo === "todo"
        ? new Date(m.programado_at).getTime() >= desdeISO &&
          (!parsed.data.hasta || fechaColombia(m.programado_at) <= parsed.data.hasta)
        : modo === "seleccion"
          ? idsElegidos.has(m.id)
          : modo === "conflictos" && !!choque(m)),
  );
  const fijos = parsed.data.fijos ?? [];
  const fijoIds = new Set(fijos.map((f) => f.id));
  const moverIds = new Set(reprogramar.filter((m) => !fijoIds.has(m.id)).map((m) => m.id));
  const pendientes = [...sinFecha, ...reprogramar].filter((m) => !fijoIds.has(m.id));
  const fijosFilas = fijos.map((f) => ({ f, m: todos.find((m) => m.id === f.id && m.estado === "programado") }));
  const turnosFijos = new Set<string>();
  for (const { f, m } of fijosFilas) {
    if (!m || !m.equipo_a_id || !m.equipo_b_id) return { success: false, error: "Un partido conservado ya no se puede mover." };
    if (f.cancha > Math.max(1, torneo.cantidad_canchas)) {
      return { success: false, error: `El torneo tiene ${torneo.cantidad_canchas} cancha(s).` };
    }
    const llave = `${new Date(f.programado_at).getTime()}|${f.cancha}`;
    if (Number.isNaN(new Date(f.programado_at).getTime())) return { success: false, error: "Fecha inválida en un partido conservado." };
    if (turnosFijos.has(llave)) return { success: false, error: "Dos partidos conservados quedaron a la misma hora y cancha." };
    turnosFijos.add(llave);
    const cruzado = equipoCruzado(
      [
        ...todos.filter((o) => !moverIds.has(o.id) && !fijoIds.has(o.id)),
        ...fijosFilas
          .filter((x) => x.f.id !== f.id && x.m)
          .map((x) => ({ id: x.f.id, equipo_a_id: x.m!.equipo_a_id, equipo_b_id: x.m!.equipo_b_id, programado_at: x.f.programado_at })),
      ],
      [m.equipo_a_id, m.equipo_b_id],
      f.programado_at,
      new Set([m.id]),
    );
    if (cruzado) {
      return { success: false, error: `${nombre(cruzado)} ya juega a esa hora en otra cancha: cámbiale la hora a uno de los dos.` };
    }
    const choca = todos.find(
      (o) => o.id !== m.id && o.programado_at && !moverIds.has(o.id) && !fijoIds.has(o.id) &&
        `${new Date(o.programado_at).getTime()}|${o.cancha ?? 1}` === llave,
    );
    if (choca) return { success: false, error: "Un partido conservado choca con otro que ya está en esa hora y cancha." };
  }
  // Carga de cada equipo: partidos ya jugados o con fecha (sin contar los que se mueven).
  const cargas = new Map<string, number>();
  for (const m of deCategoria) {
    if (moverIds.has(m.id) || fijoIds.has(m.id) || (m.estado === "programado" && !m.programado_at)) continue;
    for (const id of [m.equipo_a_id, m.equipo_b_id]) if (id) cargas.set(id, (cargas.get(id) ?? 0) + 1);
  }
  for (const { m } of fijosFilas) {
    for (const id of [m?.equipo_a_id, m?.equipo_b_id]) if (id) cargas.set(id, (cargas.get(id) ?? 0) + 1);
  }

  const asignados = proponerProgramacion({
    pendientes,
    // Las canchas son del torneo: cuenta lo programado de todas las categorías
    // (menos lo que se está moviendo, que libera su turno).
    ocupados: [
      ...todos.filter((m) => m.programado_at && !moverIds.has(m.id) && !fijoIds.has(m.id)),
      ...fijosFilas.map(({ f, m }) => ({
        equipo_a_id: m!.equipo_a_id,
        equipo_b_id: m!.equipo_b_id,
        programado_at: f.programado_at,
        cancha: f.cancha,
      })),
    ],
    restricciones,
    cargas,
    desde: parsed.data.desde,
    diasDeJuego: parsed.data.dias,
    hasta: parsed.data.hasta,
    porDia: parsed.data.por_dia,
    calendario: leerReglas(torneo.reglas).calendario,
    canchas: torneo.cantidad_canchas,
    canchasUsar: parsed.data.canchas,
    duracionMin: torneo.duracion_partido_minutos ?? 45,
  });

  const propuesta = asignados.map((x) => {
    const m = pendientes.find((p) => p.id === x.id)!;
    return {
      ...x,
      grupo: m.grupo,
      fase: m.fase,
      a: nombre(m.equipo_a_id),
      b: nombre(m.equipo_b_id),
      antes: m.programado_at,
    };
  });
  const asignadoIds = new Set(asignados.map((x) => x.id));
  const sinCupo = pendientes
    .filter((m) => !asignadoIds.has(m.id))
    .map((m) => {
      const restringidos = [m.equipo_a_id, m.equipo_b_id].filter((id) =>
        tieneRestricciones(restricciones.get(id ?? "")),
      );
      return {
        a: nombre(m.equipo_a_id),
        b: nombre(m.equipo_b_id),
        motivo:
          restringidos.length > 0
            ? `Ningún turno les sirve: revisa las restricciones de ${restringidos.map(nombre).join(" y ")} o programa más días.`
            : "No alcanzaron los turnos: programa más días.",
      };
    });

  if (aplicar && (asignados.length > 0 || reprogramar.length > 0 || fijos.length > 0)) {
    for (const { f } of fijosFilas) {
      const { error } = await svc
        .from("encuentros")
        .update({ programado_at: f.programado_at, cancha: f.cancha })
        .eq("id", f.id)
        .eq("estado", "programado");
      if (error) return { success: false, error: error.message };
    }
    for (const x of asignados) {
      const query = svc.from("encuentros").update({ programado_at: x.programado_at, cancha: x.cancha }).eq("id", x.id);
      // Uno sin fecha solo se llena si sigue sin fecha; uno que se mueve, si aún no se jugó.
      const { error } = await (moverIds.has(x.id) ? query.eq("estado", "programado") : query.is("programado_at", null));
      if (error) return { success: false, error: error.message };
    }
    // Los que se iban a mover y no cupieron quedan «Por programar»: su turno viejo
    // ya pudo quedar ocupado (o choca con las restricciones).
    const sinTurno = reprogramar.filter((m) => !asignadoIds.has(m.id) && !fijoIds.has(m.id)).map((m) => m.id);
    if (sinTurno.length > 0) {
      const { error } = await svc
        .from("encuentros")
        .update({ programado_at: null, cancha: null })
        .in("id", sinTurno)
        .eq("estado", "programado");
      if (error) return { success: false, error: error.message };
    }
    if (asignados.length > 0) {
      await avisarPartidosNuevos(
        torneo,
        reprogramar.length > 0
          ? `Reprogramación: ${asignados.length} partidos`
          : `Nueva programación: ${asignados.length} partidos`,
      );
    }
    revalidarTorneo(torneo);
  }
  return { success: true, data: { propuesta, sinFecha: pendientes.length, sinCupo } };
}

const horarioSchema = z.object({
  /** `null` = quitarle la fecha (vuelve a "Por programar"). */
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha inválida").nullable(),
  hora: z.string().regex(/^\d{2}:\d{2}$/, "Hora inválida"),
  cancha: z.number().int().min(1),
});

/**
 * El organizador cambia a mano la fecha, hora o cancha de un partido. Si choca
 * con las restricciones de un equipo se guarda igual (manda el organizador),
 * pero vuelve un `aviso` para que lo sepa.
 */
export async function editarHorarioEncuentro(
  encuentroId: string,
  input: z.input<typeof horarioSchema>,
): Promise<ActionResult<{ aviso: string | null }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const parsed = horarioSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const d = parsed.data;

  const svc = createServiceRoleClient();
  const { data } = await svc.from("encuentros").select("*").eq("id", encuentroId).maybeSingle();
  const e = (data as Encuentro | null) ?? null;
  if (!e) return { success: false, error: "Partido no encontrado" };
  const torneo = await torneoDelUsuario(e.torneo_id, acceso.membership);
  if (!torneo) return { success: false, error: "No autorizado" };
  if (d.cancha > Math.max(1, torneo.cantidad_canchas)) {
    return { success: false, error: `El torneo tiene ${torneo.cantidad_canchas} cancha(s).` };
  }

  const programado_at = d.fecha ? new Date(`${d.fecha}T${d.hora}:00-05:00`).toISOString() : null;
  if (programado_at) {
    const { data: choque } = await svc
      .from("encuentros")
      .select("id")
      .eq("torneo_id", e.torneo_id)
      .eq("programado_at", programado_at)
      .eq("cancha", d.cancha)
      .neq("id", e.id)
      .limit(1);
    if (choque && choque.length > 0) {
      return { success: false, error: "Ya hay otro partido en esa cancha a esa hora." };
    }
    if (e.equipo_a_id || e.equipo_b_id) {
      const { data: mismaHora } = await svc
        .from("encuentros")
        .select("id, equipo_a_id, equipo_b_id, programado_at")
        .eq("torneo_id", e.torneo_id)
        .eq("programado_at", programado_at)
        .neq("id", e.id);
      const cruzado = equipoCruzado(
        (mismaHora as { id: string; equipo_a_id: string | null; equipo_b_id: string | null; programado_at: string | null }[]) ?? [],
        [e.equipo_a_id, e.equipo_b_id],
        programado_at,
        new Set(),
      );
      if (cruzado) {
        const { data: eq } = await svc.from("equipos_torneo").select("nombre").eq("id", cruzado).maybeSingle();
        return { success: false, error: `${(eq as { nombre: string } | null)?.nombre ?? "Un equipo"} ya juega a esa hora en otra cancha.` };
      }
    }
  }

  const { error } = await svc
    .from("encuentros")
    .update({ programado_at, cancha: programado_at ? d.cancha : null })
    .eq("id", encuentroId);
  if (error) return { success: false, error: error.message };
  revalidarTorneo(torneo);

  let aviso: string | null = null;
  if (programado_at && e.equipo_a_id && e.equipo_b_id) {
    const { data: eqs } = await svc
      .from("equipos_torneo")
      .select("id, nombre, restricciones_horario")
      .in("id", [e.equipo_a_id, e.equipo_b_id]);
    aviso = choquePartido(
      programado_at,
      ((eqs as { nombre: string; restricciones_horario: unknown }[]) ?? []).map((x) => ({
        nombre: x.nombre,
        restricciones: leerRestricciones(x.restricciones_horario),
      })),
    );
  }
  return { success: true, data: { aviso } };
}

/**
 * Cambia el cruce de la llave a mano: intercambia un equipo de este partido con uno de otro partido
 * de la MISMA fase (p. ej. semifinales). Ninguno de los dos puede haber empezado. Lo que avance
 * después respeta el cambio (ver `avanzarLlave`).
 */
export async function intercambiarEquipos(
  encuentroId: string,
  lado: "a" | "b",
  otroId: string,
  otroLado: "a" | "b",
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  if (encuentroId === otroId) return { success: false, error: "Elige un equipo de otro partido." };
  const svc = createServiceRoleClient();
  const { data } = await svc.from("encuentros").select("*").in("id", [encuentroId, otroId]);
  const filas = (data as Encuentro[]) ?? [];
  const e = filas.find((m) => m.id === encuentroId);
  const o = filas.find((m) => m.id === otroId);
  if (!e || !o) return { success: false, error: "Partido no encontrado" };
  const torneo = await torneoDelUsuario(e.torneo_id, acceso.membership);
  if (!torneo || o.torneo_id !== e.torneo_id) return { success: false, error: "No autorizado" };
  if (esConsolacion(e.fase)) {
    return { success: false, error: "En la consolación los cruces salen de los puntos: no se cambian a mano." };
  }
  if (e.fase === "grupos" || e.fase !== o.fase || e.categoria_id !== o.categoria_id) {
    return { success: false, error: "Solo se intercambian equipos entre partidos de la misma ronda de la llave." };
  }
  const empezado = (m: Encuentro) => m.estado !== "programado" || m.sets.length > 0 || !!m.sala_marcador;
  if (empezado(e) || empezado(o)) {
    return { success: false, error: "Uno de los dos partidos ya empezó o tiene el marcador abierto." };
  }
  const col = (l: "a" | "b") => (l === "a" ? "equipo_a_id" : "equipo_b_id") as "equipo_a_id" | "equipo_b_id";
  const x = e[col(lado)];
  const y = o[col(otroLado)];
  if (!x || !y) return { success: false, error: "Los dos lugares deben tener equipo." };

  const r1 = await svc.from("encuentros").update({ [col(lado)]: y }).eq("id", e.id);
  if (r1.error) return { success: false, error: r1.error.message };
  const r2 = await svc.from("encuentros").update({ [col(otroLado)]: x }).eq("id", o.id);
  if (r2.error) {
    await svc.from("encuentros").update({ [col(lado)]: x }).eq("id", e.id);
    return { success: false, error: r2.error.message };
  }
  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/**
 * Intercambia fecha, hora y cancha entre dos partidos no jugados del mismo
 * torneo (así se cambia quién juega en un turno sin romper el fixture). Se
 * guarda igual aunque choque con restricciones o un equipo quede jugando dos
 * veces el mismo día, pero vuelve un `aviso` para que el organizador lo sepa.
 */
export async function intercambiarHorarios(
  encuentroId: string,
  otroId: string,
): Promise<ActionResult<{ aviso: string | null }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  if (encuentroId === otroId) return { success: false, error: "Elige otro partido" };

  const svc = createServiceRoleClient();
  const { data } = await svc.from("encuentros").select("*").in("id", [encuentroId, otroId]);
  const lista = (data as Encuentro[]) ?? [];
  const a = lista.find((x) => x.id === encuentroId);
  const b = lista.find((x) => x.id === otroId);
  if (!a || !b) return { success: false, error: "Partido no encontrado" };
  if (a.torneo_id !== b.torneo_id) return { success: false, error: "Los partidos son de torneos distintos" };
  const torneo = await torneoDelUsuario(a.torneo_id, acceso.membership);
  if (!torneo) return { success: false, error: "No autorizado" };
  if (a.estado !== "programado" || b.estado !== "programado") {
    return { success: false, error: "Solo se intercambian partidos que aún no se juegan." };
  }
  if (!a.programado_at && !b.programado_at) {
    return { success: false, error: "Ninguno de los dos tiene horario." };
  }

  // Un equipo no puede quedar en dos canchas a la misma hora.
  const { data: otrosData } = await svc
    .from("encuentros")
    .select("id, equipo_a_id, equipo_b_id, programado_at")
    .eq("torneo_id", a.torneo_id)
    .not("programado_at", "is", null);
  const otros = (otrosData as { id: string; equipo_a_id: string | null; equipo_b_id: string | null; programado_at: string | null }[]) ?? [];
  for (const [m, nuevo] of [[a, b.programado_at], [b, a.programado_at]] as const) {
    if (nuevo && equipoCruzado(otros, [m.equipo_a_id, m.equipo_b_id], nuevo, new Set([a.id, b.id]))) {
      return { success: false, error: "Un equipo quedaría jugando a la misma hora en dos canchas. Elige otro partido." };
    }
  }

  // Dos pasos: primero se libera el turno de `a` (evita chocar con algún índice de turno único).
  const pasos = [
    svc.from("encuentros").update({ programado_at: null, cancha: null }).eq("id", a.id).eq("estado", "programado"),
    svc.from("encuentros").update({ programado_at: a.programado_at, cancha: a.cancha }).eq("id", b.id).eq("estado", "programado"),
    svc.from("encuentros").update({ programado_at: b.programado_at, cancha: b.cancha }).eq("id", a.id).eq("estado", "programado"),
  ];
  for (const paso of pasos) {
    const { error } = await paso;
    if (error) return { success: false, error: error.message };
  }

  // Avisos: restricciones y equipos que quedan jugando dos veces el mismo día.
  const { data: todosData } = await svc
    .from("encuentros")
    .select("id, equipo_a_id, equipo_b_id, programado_at, estado")
    .eq("torneo_id", a.torneo_id);
  const ids = [a.equipo_a_id, a.equipo_b_id, b.equipo_a_id, b.equipo_b_id].filter((x): x is string => !!x);
  const { data: eqs } = await svc.from("equipos_torneo").select("id, nombre, restricciones_horario").in("id", ids);
  const equipos = (eqs as { id: string; nombre: string; restricciones_horario: unknown }[]) ?? [];
  const eq = (id: string | null) => equipos.find((e) => e.id === id);
  const avisos: string[] = [];
  const todos = (todosData as Pick<Encuentro, "id" | "equipo_a_id" | "equipo_b_id" | "programado_at" | "estado">[]) ?? [];
  for (const [m, nuevo] of [[a, b.programado_at], [b, a.programado_at]] as const) {
    if (!nuevo) continue;
    const choque = choquePartido(
      nuevo,
      [m.equipo_a_id, m.equipo_b_id].map((id) => ({
        nombre: eq(id)?.nombre ?? "Equipo",
        restricciones: leerRestricciones(eq(id)?.restricciones_horario),
      })),
    );
    if (choque) avisos.push(choque);
    const dia = fechaColombia(nuevo);
    for (const id of [m.equipo_a_id, m.equipo_b_id]) {
      const otro = todos.find(
        (x) =>
          x.id !== m.id &&
          x.programado_at &&
          fechaColombia(x.programado_at) === dia &&
          (x.equipo_a_id === id || x.equipo_b_id === id),
      );
      if (otro) avisos.push(`${eq(id)?.nombre ?? "Un equipo"} queda con dos partidos el mismo día`);
    }
  }

  revalidarTorneo(torneo);
  return { success: true, data: { aviso: avisos.length > 0 ? [...new Set(avisos)].join(". ") : null } };
}

const diaSchema = z.object({
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Elige el día"),
  turnos: z
    .array(
      z.object({
        hora: z.string().regex(/^\d{2}:\d{2}$/, "Hora inválida"),
        cancha: z.number().int().min(1),
        equipoAId: z.string().uuid(),
        equipoBId: z.string().uuid(),
      }),
    )
    .max(60),
});

/**
 * Arma un día completo con libertad total: el organizador elige, hora por hora
 * (y cancha), qué dos equipos juegan. Si ese cruce ya existe en el fixture
 * (sin jugar) se usa ese partido; si no, se crea uno nuevo. El día queda
 * exactamente como se envía: los partidos no jugados que estaban ese día y ya
 * no aparecen vuelven a «Por programar». Los partidos en vivo o terminados nunca
 * se tocan. Si algo choca con las restricciones de un equipo o un equipo juega
 * dos veces el día, se guarda igual (manda el organizador) y vuelve un `aviso`.
 */
export async function programarDia(
  torneoId: string,
  input: z.input<typeof diaSchema>,
): Promise<ActionResult<{ programados: number; liberados: number; creados: number; avisos: string[] }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  const parsed = diaSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const { fecha, turnos } = parsed.data;

  const canchas = Math.max(1, torneo.cantidad_canchas);
  const vistosTurno = new Set<string>();
  for (const t of turnos) {
    if (t.cancha > canchas) return { success: false, error: `El torneo tiene ${canchas} cancha(s).` };
    if (t.equipoAId === t.equipoBId) return { success: false, error: `A las ${t.hora}: elige dos equipos distintos.` };
    const llave = `${t.hora}|${t.cancha}`;
    if (vistosTurno.has(llave)) return { success: false, error: `Dos partidos a las ${t.hora} en la misma cancha.` };
    vistosTurno.add(llave);
  }

  const svc = createServiceRoleClient();
  const [{ data: todosData }, { data: eqs }] = await Promise.all([
    svc.from("encuentros").select("*").eq("torneo_id", torneoId),
    svc.from("equipos_torneo").select("id, nombre, categoria_id, restricciones_horario").eq("torneo_id", torneoId),
  ]);
  const todos = (todosData as Encuentro[]) ?? [];
  const equipos =
    (eqs as { id: string; nombre: string; categoria_id: string | null; restricciones_horario: unknown }[]) ?? [];
  const equipo = (id: string | null) => equipos.find((e) => e.id === id);
  const nombre = (id: string | null) => equipo(id)?.nombre ?? "Equipo";
  for (const t of turnos) {
    if (!equipo(t.equipoAId) || !equipo(t.equipoBId)) return { success: false, error: "Equipo no encontrado" };
  }

  // Turnos del día ocupados por partidos que no se pueden mover (en vivo, terminados…).
  const fijos = todos.filter(
    (m) => m.estado !== "programado" && m.programado_at && fechaColombia(m.programado_at) === fecha,
  );
  const turnoFijo = new Set(fijos.map((m) => `${new Date(m.programado_at!).getTime()}|${m.cancha ?? 1}`));
  const inicios = turnos.map((t) => new Date(`${fecha}T${t.hora}:00-05:00`).toISOString());
  for (const [i, t] of turnos.entries()) {
    if (turnoFijo.has(`${new Date(inicios[i]).getTime()}|${t.cancha}`)) {
      return { success: false, error: `A las ${t.hora} esa cancha ya tiene un partido jugado o en vivo.` };
    }
  }

  // Cada turno usa el partido sin jugar de ese cruce si existe (prefiere el que ya estaba ese día).
  const usados = new Set<string>();
  const asignado: (Encuentro | null)[] = turnos.map((t, i) => {
    const candidatos = todos.filter(
      (m) =>
        m.estado === "programado" &&
        !usados.has(m.id) &&
        ((m.equipo_a_id === t.equipoAId && m.equipo_b_id === t.equipoBId) ||
          (m.equipo_a_id === t.equipoBId && m.equipo_b_id === t.equipoAId)),
    );
    const mismoDia = candidatos.find((m) => m.programado_at && fechaColombia(m.programado_at) === fecha);
    const m = mismoDia ?? candidatos[0] ?? null;
    if (m) usados.add(m.id);
    void i;
    return m;
  });

  // Los que estaban ese día, sin jugar, y ya no están en el plan, quedan por programar.
  const liberar = todos.filter(
    (m) =>
      m.estado === "programado" &&
      m.programado_at &&
      fechaColombia(m.programado_at) === fecha &&
      !usados.has(m.id),
  );
  const mover = [...liberar.map((m) => m.id), ...usados];
  const ocupadosOtros = new Set(
    todos
      .filter((m) => m.programado_at && !mover.includes(m.id))
      .map((m) => `${new Date(m.programado_at!).getTime()}|${m.cancha ?? 1}`),
  );
  for (const [i, t] of turnos.entries()) {
    if (ocupadosOtros.has(`${new Date(inicios[i]).getTime()}|${t.cancha}`)) {
      return { success: false, error: `A las ${t.hora} esa cancha ya está ocupada por otro partido.` };
    }
  }

  // Un equipo no puede jugar a la misma hora en dos canchas (ni contra lo que no se mueve).
  const nombresPorId = (id: string) => nombre(id);
  for (const [i, t] of turnos.entries()) {
    const otrosTurnos = turnos
      .map((x, j) => ({ id: `t${j}`, equipo_a_id: x.equipoAId, equipo_b_id: x.equipoBId, programado_at: inicios[j] }))
      .filter((x) => x.id !== `t${i}`);
    const fuera = todos
      .filter((m) => m.programado_at && !mover.includes(m.id))
      .map((m) => ({ id: m.id, equipo_a_id: m.equipo_a_id, equipo_b_id: m.equipo_b_id, programado_at: m.programado_at }));
    const cruzado = equipoCruzado([...otrosTurnos, ...fuera], [t.equipoAId, t.equipoBId], inicios[i], new Set());
    if (cruzado) {
      return { success: false, error: `A las ${t.hora}: ${nombresPorId(cruzado)} ya juega a esa hora en otra cancha.` };
    }
  }

  // Todos los que se mueven liberan su turno primero (así dos partidos pueden cambiar de turno entre sí).
  if (mover.length > 0) {
    const { error } = await svc
      .from("encuentros")
      .update({ programado_at: null, cancha: null })
      .in("id", mover)
      .eq("estado", "programado");
    if (error) return { success: false, error: error.message };
  }

  let creados = 0;
  for (const [i, t] of turnos.entries()) {
    const m = asignado[i];
    if (m) {
      const { error } = await svc
        .from("encuentros")
        .update({ programado_at: inicios[i], cancha: t.cancha })
        .eq("id", m.id)
        .eq("estado", "programado");
      if (error) return { success: false, error: error.message };
      continue;
    }
    // Cruce que no está en el fixture: se crea (como partido de grupos de la categoría del equipo A).
    const a = equipo(t.equipoAId)!;
    const grupoDe = (id: string) => todos.find((x) => x.fase === "grupos" && (x.equipo_a_id === id || x.equipo_b_id === id))?.grupo ?? null;
    const gA = grupoDe(t.equipoAId);
    const { error } = await svc.from("encuentros").insert({
      tenant_id: torneo.tenant_id,
      torneo_id: torneo.id,
      categoria_id: a.categoria_id,
      fase: "grupos",
      grupo: gA && gA === grupoDe(t.equipoBId) ? gA : null,
      ronda: Math.max(1, ...todos.filter((x) => x.fase === "grupos" && x.categoria_id === a.categoria_id).map((x) => x.ronda)) + 1,
      orden: 0,
      equipo_a_id: t.equipoAId,
      equipo_b_id: t.equipoBId,
      cancha: t.cancha,
      programado_at: inicios[i],
      estado: "programado",
      sets: [],
      ganador_id: null,
      sala_marcador: null,
    });
    if (error) return { success: false, error: error.message };
    creados++;
  }
  revalidarTorneo(torneo);

  // Avisos (no bloquean).
  const avisos: string[] = [];
  const restricciones = new Map<string, RestriccionesEquipo>(
    equipos.map((e) => [e.id, leerRestricciones(e.restricciones_horario)]),
  );
  const contador = new Map<string, number>();
  for (const [i, t] of turnos.entries()) {
    const ids = [t.equipoAId, t.equipoBId];
    const choque = choquePartido(
      inicios[i],
      ids.map((id) => ({ nombre: nombre(id), restricciones: restricciones.get(id) })),
    );
    if (choque) avisos.push(`${t.hora}: ${choque}`);
    for (const id of ids) contador.set(id, (contador.get(id) ?? 0) + 1);
  }
  for (const m of fijos) {
    for (const id of [m.equipo_a_id, m.equipo_b_id]) if (id) contador.set(id, (contador.get(id) ?? 0) + 1);
  }
  for (const [id, n] of contador) if (n > 1) avisos.push(`${nombre(id)} juega ${n} veces ese día`);

  if (turnos.length > 0) {
    await avisarPartidosNuevos(torneo, `Programación del ${fecha}: ${turnos.length} partidos`);
  }
  return { success: true, data: { programados: turnos.length, liberados: liberar.length, creados, avisos } };
}

const resultadoSchema = z.discriminatedUnion("tipo", [
  z.object({
    tipo: z.literal("sets"),
    sets: z.array(z.tuple([z.number().int().min(0), z.number().int().min(0)])).max(5),
    /** `en_vivo` guarda el parcial; `finalizado` cierra el partido. */
    estado: z.enum(["en_vivo", "finalizado"]),
  }),
  /** El equipo `ganador` gana porque el otro no se presentó. */
  z.object({ tipo: z.literal("wo"), ganador: z.enum(["a", "b"]) }),
  /** Vuelve el partido a "programado" (borra el marcador). */
  z.object({ tipo: z.literal("reiniciar") }),
]);

export type ResultadoInput = z.input<typeof resultadoSchema>;

/**
 * Guarda el marcador de un partido validándolo con las reglas del torneo.
 * Al finalizar un partido de la llave, el ganador pasa solo al siguiente (y
 * el perdedor de semifinal, al tercer puesto).
 */
export async function guardarResultado(
  encuentroId: string,
  input: ResultadoInput,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const parsed = resultadoSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const d = parsed.data;

  const svc = createServiceRoleClient();
  const { data } = await svc.from("encuentros").select("*").eq("id", encuentroId).maybeSingle();
  const e = (data as Encuentro | null) ?? null;
  if (!e) return { success: false, error: "Partido no encontrado" };
  const torneo = await torneoDelUsuario(e.torneo_id, acceso.membership);
  if (!torneo) return { success: false, error: "No autorizado" };
  if (!e.equipo_a_id || !e.equipo_b_id) {
    return { success: false, error: "El cruce todavía no está definido." };
  }
  // Un partido terminado no vuelve a "en vivo" por accidente: se corrige o se reinicia.
  if (d.tipo === "sets" && d.estado === "en_vivo" && (e.estado === "finalizado" || e.estado === "wo")) {
    return { success: false, error: "Este partido ya terminó: corrige el resultado o reinícialo." };
  }

  let cambios: Partial<Encuentro>;
  if (d.tipo === "reiniciar") {
    // También se olvida lo que reportó el juez: el partido vuelve a empezar. Si está en la sala FIJA
    // de una cancha sigue en pantalla, así que continúa «en vivo» y no vuelve a «programado».
    const enSalaFija = !!e.sala_marcador && /^c-[0-9a-f]{18}$/.test(e.sala_marcador);
    cambios = {
      estado: enSalaFija ? "en_vivo" : "programado",
      sets: [],
      ganador_id: null,
      resultado_juez: null,
    };
  } else if (d.tipo === "wo") {
    cambios = {
      estado: "wo",
      sets: [],
      ganador_id: d.ganador === "a" ? e.equipo_a_id : e.equipo_b_id,
    };
  } else {
    const sets = d.sets.filter(([a, b]) => a > 0 || b > 0) as [number, number][];
    const problema = validarSets(sets, leerReglas(torneo.reglas).juego, d.estado === "finalizado");
    if (problema) return { success: false, error: problema };
    const ganaA = sets.filter(([a, b]) => a > b).length > sets.filter(([a, b]) => b > a).length;
    cambios = {
      estado: d.estado,
      sets,
      ganador_id: d.estado === "finalizado" ? (ganaA ? e.equipo_a_id : e.equipo_b_id) : null,
    };
  }

  // En la llave no se puede cambiar un ganador si el siguiente partido ya empezó.
  const actualizado = { ...e, ...cambios } as Encuentro;
  // Consolación: los puntos de los cruces deciden la siembra, así que cualquier cambio cuenta.
  if (esConsolacion(e.fase) && (await consolacionBloqueada(e, actualizado))) {
    return { success: false, error: "El partido siguiente de la consolación ya empezó: corrige primero ese resultado." };
  }
  if (e.fase !== "grupos" && e.ganador_id && e.ganador_id !== actualizado.ganador_id) {
    const destino = destinoEnLlave(e.fase, e.orden).ganador;
    const todos = await encuentrosDeCategoria(e.torneo_id, e.categoria_id);
    // Donde esté hoy el ganador anterior (puede haberse movido con «Intercambiar equipos»).
    const sig =
      destino &&
      (todos.find((m) => m.fase === destino.fase && (m.equipo_a_id === e.ganador_id || m.equipo_b_id === e.ganador_id)) ??
        todos.find((m) => m.fase === destino.fase && m.orden === destino.orden));
    if (sig && sig.estado !== "programado") {
      return { success: false, error: "El partido siguiente de la llave ya empezó: corrige primero ese resultado." };
    }
  }

  // Con resultado oficial la sala del marcador ya no hace falta: el histórico queda aquí.
  const salaTerminada =
    e.sala_marcador && (cambios.estado === "finalizado" || cambios.estado === "wo")
      ? e.sala_marcador
      : null;
  if (salaTerminada) cambios.sala_marcador = null;

  const { error } = await svc.from("encuentros").update(cambios).eq("id", encuentroId);
  if (error) return { success: false, error: error.message };
  // La sala de un partido suelto se cierra (el juez ve «Resultado confirmado»). La sala FIJA de una
  // cancha NO: sigue viva para el próximo partido, con el mismo enlace de la TV y del juez.
  if (salaTerminada && !/^c-[0-9a-f]{18}$/.test(salaTerminada)) await borrarSalaMarcador(salaTerminada);
  // Reiniciar aquí reinicia también el marcador del juez (0-0), sin cerrar sus pantallas.
  if (d.tipo === "reiniciar" && e.sala_marcador) await reiniciarSalaMarcador(e.sala_marcador);

  // Si el partido de la llave quedó sin ganador, se libera su lugar en el siguiente.
  if (e.fase !== "grupos" && e.ganador_id && !actualizado.ganador_id) {
    const perdedorAntes = e.ganador_id === e.equipo_a_id ? e.equipo_b_id : e.equipo_a_id;
    const destino = destinoEnLlave(e.fase, e.orden);
    const todos = await encuentrosDeCategoria(e.torneo_id, e.categoria_id);
    for (const [quien, d] of [
      [e.ganador_id, destino.ganador],
      [perdedorAntes, destino.perdedor],
    ] as const) {
      // Se busca al equipo en la ronda siguiente (puede no estar en su casilla original).
      const sig = d && todos.find((m) => m.fase === d.fase && (m.equipo_a_id === quien || m.equipo_b_id === quien));
      if (!d || !sig) continue;
      const columna = sig.equipo_a_id === quien ? "equipo_a_id" : "equipo_b_id";
      await svc.from("encuentros").update({ [columna]: null }).eq("id", sig.id);
    }
  }

  const errAvance = esConsolacion(e.fase)
    ? await actualizarConsolacion(e.torneo_id, e.categoria_id)
    : await avanzarLlave(actualizado);
  if (errAvance) return { success: false, error: errAvance };
  // Llave anticipada: al cerrarse (o reabrirse) un grupo se llenan sus lugares.
  if (e.fase === "grupos") await completarLlaveDesdeGrupos(torneo, e.categoria_id);

  // El torneo pasa a "en curso" con el primer partido jugado.
  if (torneo.estado === "inscripciones" || torneo.estado === "programado") {
    await svc.from("torneos").update({ estado: "en_curso" }).eq("id", torneo.id);
  }

  // Las notificaciones son para el organizador: al terminar el partido avisa el JUEZ («Resultado
  // por aprobar», en torneo-avisos.ts). Aceptar o cargar el resultado aquí no vuelve a notificar.
  if (actualizado.estado === "en_vivo" && e.estado !== "en_vivo") {
    await avisarEnVivo(torneo, actualizado);
  }

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

/**
 * Casilla opcional del organizador: ¿ya se pagó el arbitraje de este partido?
 * No afecta el resultado ni sale en la página pública.
 */
export async function marcarArbitrajePagado(
  encuentroId: string,
  pagado: boolean,
  /** Lo que se cobró (COP). Con valor > 0 queda como ingreso de arbitraje del torneo. */
  valor?: number | null,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };

  const svc = createServiceRoleClient();
  const { data } = await svc
    .from("encuentros")
    .select("torneo_id")
    .eq("id", encuentroId)
    .maybeSingle();
  if (!data) return { success: false, error: "Partido no encontrado" };
  const torneo = await torneoDelUsuario((data as { torneo_id: string }).torneo_id, acceso.membership);
  if (!torneo) return { success: false, error: "No autorizado" };

  const { error } = await svc
    .from("encuentros")
    .update({ arbitraje_pagado: pagado === true })
    .eq("id", encuentroId);
  if (error) return { success: false, error: error.message };

  // El dinero del arbitraje queda como ingreso del torneo, ligado al partido.
  if (pagado && valor && Number.isInteger(valor) && valor > 0) {
    const { error: errIngreso } = await svc.from("ingresos_torneo").upsert(
      {
        tenant_id: torneo.tenant_id,
        torneo_id: torneo.id,
        encuentro_id: encuentroId,
        tipo: "arbitraje",
        descripcion: "Arbitraje del partido",
        valor,
        recibido: true,
        fecha: fechaColombia(new Date()),
      },
      { onConflict: "encuentro_id" },
    );
    if (errIngreso) return { success: false, error: errIngreso.message };
  } else if (!pagado || valor === 0) {
    await svc.from("ingresos_torneo").delete().eq("encuentro_id", encuentroId);
  }

  revalidarTorneo(torneo);
  return { success: true, data: undefined };
}

// ---------------------------------------------------------------------------
// Marcador en vivo (dc-sport-score)
// ---------------------------------------------------------------------------
/** Partido + torneo verificando acceso, con los nombres de los dos equipos. */
async function partidoDelUsuario(encuentroId: string, membership: Membership) {
  const svc = createServiceRoleClient();
  const { data } = await svc.from("encuentros").select("*").eq("id", encuentroId).maybeSingle();
  const e = (data as Encuentro | null) ?? null;
  if (!e || !e.equipo_a_id || !e.equipo_b_id) return null;
  const torneo = await torneoDelUsuario(e.torneo_id, membership);
  if (!torneo) return null;
  const { data: eqs } = await svc
    .from("equipos_torneo")
    .select("id, nombre")
    .in("id", [e.equipo_a_id, e.equipo_b_id]);
  const nombre = (id: string) =>
    ((eqs as { id: string; nombre: string }[]) ?? []).find((x) => x.id === id)?.nombre ?? "Equipo";
  return { e, torneo, nombreA: nombre(e.equipo_a_id), nombreB: nombre(e.equipo_b_id) };
}

/**
 * Prepara el marcador del partido para el juez: crea la sala en
 * dc-sport-score con los equipos y las reglas del torneo, deja el partido "en
 * vivo" y devuelve los enlaces del juez y de la pantalla.
 *
 * `opciones` (colores y voz) se eligen antes de abrirlo. Sin opciones («Ver
 * enlaces» de una sala ya abierta) la sala no se toca si sigue existiendo.
 */
export async function abrirMarcador(
  encuentroId: string,
  opciones?: Partial<OpcionesMarcador>,
): Promise<ActionResult<ReturnType<typeof enlacesMarcador>>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  if (!marcadorDisponible()) {
    return { success: false, error: "El marcador en vivo no está configurado (DC_SPORT_SCORE_URL)." };
  }
  const p = await partidoDelUsuario(encuentroId, acceso.membership);
  if (!p) return { success: false, error: "Partido no encontrado o sin equipos definidos" };
  if (p.e.estado === "finalizado" || p.e.estado === "wo") {
    return { success: false, error: "Este partido ya terminó." };
  }

  const sala = p.e.sala_marcador ?? salaDePartido(p.e.id);
  const yaExiste = !opciones && p.e.sala_marcador ? !!(await leerMarcador(sala)) : false;
  if (!yaExiste) {
    // Quién organiza y patrocina el torneo (solo los publicados con logo) sale en la franja
    // al pie de la pantalla del marcador. Si no hay, la pantalla queda como siempre.
    const patrocinadores = await patrociniosParaMarcador(p.torneo);
    const err = await crearSalaMarcador(
      sala,
      p.nombreA,
      p.nombreB,
      leerReglas(p.torneo.reglas).juego,
      limpiarOpcionesMarcador(opciones),
      patrocinadores,
    );
    if (err) return { success: false, error: err };
  }
  // Sala que ya existía (o en curso, que /setup no reconfigura): nombres completos y al día.
  if (p.e.sala_marcador) {
    await sincronizarNombresMarcador(sala, p.nombreA, p.nombreB);
    // Y sus patrocinadores: si se ocultaron o cambiaron mientras tanto, la TV se pone al día.
    await sincronizarPatrocinadoresMarcador(sala, await patrociniosParaMarcador(p.torneo));
  }

  const svc = createServiceRoleClient();
  await svc
    .from("encuentros")
    .update({ sala_marcador: sala, estado: "en_vivo" })
    .eq("id", p.e.id);
  if (p.torneo.estado === "inscripciones" || p.torneo.estado === "programado") {
    await svc.from("torneos").update({ estado: "en_curso" }).eq("id", p.torneo.id);
  }
  if (p.e.estado !== "en_vivo") await avisarEnVivo(p.torneo, p.e);

  revalidarTorneo(p.torneo);
  return { success: true, data: enlacesMarcador(sala) };
}

/**
 * Voz de prueba antes de abrir el marcador: una frase con los nombres reales
 * del partido y la voz elegida. Devuelve el MP3 en base64.
 */
export async function probarVozPartido(
  encuentroId: string,
  opciones: Partial<OpcionesMarcador>,
): Promise<ActionResult<{ audio: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const p = await partidoDelUsuario(encuentroId, acceso.membership);
  if (!p) return { success: false, error: "Partido no encontrado o sin equipos definidos" };
  const o = limpiarOpcionesMarcador(opciones);
  const r = await probarVozMarcador(o.voz, fraseDePrueba(p.nombreA, p.nombreB, o));
  return "error" in r ? { success: false, error: r.error } : { success: true, data: r };
}

/**
 * Trae lo que lleva el juez en el marcador para que el organizador lo revise.
 * No toca el resultado oficial, que se confirma (o se corrige) en el panel: solo
 * deja constancia de lo que reportó el juez cuando terminó.
 */
export async function traerMarcador(
  encuentroId: string,
  /** Al abrir el partido: de paso corrige los nombres de la sala si quedaron recortados. */
  sincronizar = false,
): Promise<ActionResult<MarcadorLeido & { enlaces: ReturnType<typeof enlacesMarcador> }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const p = await partidoDelUsuario(encuentroId, acceso.membership);
  if (!p) return { success: false, error: "Partido no encontrado" };
  if (!p.e.sala_marcador) {
    return { success: false, error: "Este partido no tiene marcador abierto." };
  }
  if (sincronizar) await sincronizarNombresMarcador(p.e.sala_marcador, p.nombreA, p.nombreB);
  const leido = await leerMarcador(p.e.sala_marcador, 5000);
  if (!leido) return { success: false, error: "No se pudo leer el marcador. ¿Está encendido?" };
  // Precedente: lo que reportó el juez queda aquí aunque luego se corrija o se borre la sala.
  // Si falla, no afecta la lectura: el organizador igual ve el resultado.
  if (leido.terminado) await guardarConstanciaJuez(p.e, leido);
  return { success: true, data: { ...leido, enlaces: enlacesMarcador(p.e.sala_marcador) } };
}


// ---------------------------------------------------------------------------
// Otros ingresos (arbitraje, patrocinios, otros)
// ---------------------------------------------------------------------------
const ingresoSchema = z.object({
  tipo: z.enum(["arbitraje", "patrocinio", "otro"]),
  descripcion: z.string().trim().max(200).nullable().optional(),
  valor: z.number().int().min(0, "El valor no puede ser negativo"),
  recibido: z.boolean().default(true),
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha inválida"),
  patrocinador_id: z.string().uuid().nullable().optional(),
});

/** Ingreso + torneo verificando acceso. */
async function ingresoDelUsuario(id: string, membership: Membership) {
  const svc = createServiceRoleClient();
  const { data } = await svc.from("ingresos_torneo").select("*").eq("id", id).maybeSingle();
  const ingreso = (data as IngresoTorneo | null) ?? null;
  if (!ingreso) return null;
  const torneo = await torneoDelUsuario(ingreso.torneo_id, membership);
  return torneo ? { ingreso, torneo } : null;
}

/** El patrocinador, solo si es de ese torneo. */
async function patrocinadorDelTorneo(torneoId: string, id: string | null | undefined): Promise<boolean> {
  if (!id) return true;
  const { data } = await createServiceRoleClient()
    .from("patrocinadores_torneo")
    .select("id")
    .eq("id", id)
    .eq("torneo_id", torneoId)
    .maybeSingle();
  return !!data;
}

/** Registra un ingreso del torneo (aparte de las inscripciones). */
export async function crearIngresoTorneo(
  torneoId: string,
  input: z.input<typeof ingresoSchema>,
): Promise<ActionResult<{ id: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  const parsed = ingresoSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const d = parsed.data;
  if (!(await patrocinadorDelTorneo(torneoId, d.patrocinador_id))) {
    return { success: false, error: "Ese patrocinador no es de este torneo" };
  }
  const { data, error } = await createServiceRoleClient()
    .from("ingresos_torneo")
    .insert({
      torneo_id: torneoId,
      tenant_id: torneo.tenant_id,
      tipo: d.tipo,
      descripcion: d.descripcion || null,
      valor: d.valor,
      recibido: d.recibido,
      fecha: d.fecha,
      patrocinador_id: d.tipo === "patrocinio" ? (d.patrocinador_id ?? null) : null,
    })
    .select("id")
    .single();
  if (error) return { success: false, error: error.message };
  revalidarTorneo(torneo);
  return { success: true, data: { id: (data as { id: string }).id } };
}

/** Edita un ingreso. Los de arbitraje de un partido se editan desde el partido. */
export async function actualizarIngresoTorneo(
  id: string,
  input: z.input<typeof ingresoSchema>,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const dueno = await ingresoDelUsuario(id, acceso.membership);
  if (!dueno) return { success: false, error: "Ingreso no encontrado" };
  const parsed = ingresoSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const d = parsed.data;
  if (!(await patrocinadorDelTorneo(dueno.torneo.id, d.patrocinador_id))) {
    return { success: false, error: "Ese patrocinador no es de este torneo" };
  }
  const { error } = await createServiceRoleClient()
    .from("ingresos_torneo")
    .update({
      // El de un partido sigue siendo arbitraje.
      tipo: dueno.ingreso.encuentro_id ? "arbitraje" : d.tipo,
      descripcion: d.descripcion || null,
      valor: d.valor,
      recibido: d.recibido,
      fecha: d.fecha,
      patrocinador_id: d.tipo === "patrocinio" ? (d.patrocinador_id ?? null) : null,
    })
    .eq("id", id);
  if (error) return { success: false, error: error.message };
  revalidarTorneo(dueno.torneo);
  return { success: true, data: undefined };
}

/** Borra un ingreso. Si era el arbitraje de un partido, el partido queda sin pagar. */
export async function eliminarIngresoTorneo(id: string): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const dueno = await ingresoDelUsuario(id, acceso.membership);
  if (!dueno) return { success: false, error: "Ingreso no encontrado" };
  const svc = createServiceRoleClient();
  const { error } = await svc.from("ingresos_torneo").delete().eq("id", id);
  if (error) return { success: false, error: error.message };
  if (dueno.ingreso.encuentro_id) {
    await svc.from("encuentros").update({ arbitraje_pagado: false }).eq("id", dueno.ingreso.encuentro_id);
  }
  revalidarTorneo(dueno.torneo);
  return { success: true, data: undefined };
}

// ---------------------------------------------------------------------------
// Patrocinadores (los habilita el superadmin por organizador)
// ---------------------------------------------------------------------------
/**
 * ¿El organizador tiene habilitados los patrocinadores? Es lo que decide el superadmin con su
 * interruptor, y vale para todos: si está inhabilitado, el panel no se muestra ni al organizador
 * ni al superadmin que mira su torneo, y no se pueden crear ni editar patrocinadores.
 */
async function patrociniosHabilitados(tenantId: string): Promise<boolean> {
  const { data } = await createServiceRoleClient()
    .from("tenants")
    .select("patrocinios_habilitado")
    .eq("id", tenantId)
    .maybeSingle();
  return !!(data as { patrocinios_habilitado?: boolean } | null)?.patrocinios_habilitado;
}

const SIN_PATROCINIOS = "Tu cuenta no tiene habilitados los patrocinadores. Pídeselo al administrador de la plataforma.";

const patrocinadorSchema = z.object({
  nombre: z.string().trim().min(1, "Escribe el nombre").max(80),
  rol: z.enum(["organiza", "gestor", "patrocinador"]),
  logo_url: z.string().trim().url("Logo inválido").nullable().optional(),
  enlace: z
    .string()
    .trim()
    .max(300)
    .nullable()
    .optional()
    .transform((v) => (v ? (/^https?:\/\//i.test(v) ? v : `https://${v}`) : null)),
  aporte: z.number().int().min(0).nullable().optional(),
  estado: z.enum(["borrador", "publicado"]),
  orden: z.number().int().min(0).max(999).default(0),
});

export async function crearPatrocinadorTorneo(
  torneoId: string,
  input: z.input<typeof patrocinadorSchema>,
): Promise<ActionResult<{ id: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  if (!(await patrociniosHabilitados(torneo.tenant_id))) {
    return { success: false, error: SIN_PATROCINIOS };
  }
  const parsed = patrocinadorSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const d = parsed.data;
  if (d.estado === "publicado" && !d.logo_url) {
    return { success: false, error: "Para publicarlo sube su logo o banner." };
  }
  const { data, error } = await createServiceRoleClient()
    .from("patrocinadores_torneo")
    .insert({ ...d, logo_url: d.logo_url ?? null, aporte: d.aporte ?? null, torneo_id: torneoId, tenant_id: torneo.tenant_id })
    .select("id")
    .single();
  if (error) return { success: false, error: error.message };
  revalidarTorneo(torneo);
  await sincronizarPatrociniosTorneo(torneo);
  return { success: true, data: { id: (data as { id: string }).id } };
}

async function patrocinadorDelUsuario(id: string, membership: Membership) {
  const { data } = await createServiceRoleClient().from("patrocinadores_torneo").select("*").eq("id", id).maybeSingle();
  const p = (data as PatrocinadorTorneo | null) ?? null;
  if (!p) return null;
  const torneo = await torneoDelUsuario(p.torneo_id, membership);
  return torneo ? { p, torneo } : null;
}

export async function actualizarPatrocinadorTorneo(
  id: string,
  input: z.input<typeof patrocinadorSchema>,
): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const dueno = await patrocinadorDelUsuario(id, acceso.membership);
  if (!dueno) return { success: false, error: "Patrocinador no encontrado" };
  if (!(await patrociniosHabilitados(dueno.torneo.tenant_id))) {
    return { success: false, error: SIN_PATROCINIOS };
  }
  const parsed = patrocinadorSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const d = parsed.data;
  if (d.estado === "publicado" && !d.logo_url) {
    return { success: false, error: "Para publicarlo sube su logo o banner." };
  }
  const { error } = await createServiceRoleClient()
    .from("patrocinadores_torneo")
    .update({ ...d, logo_url: d.logo_url ?? null, aporte: d.aporte ?? null })
    .eq("id", id);
  if (error) return { success: false, error: error.message };
  revalidarTorneo(dueno.torneo);
  await sincronizarPatrociniosTorneo(dueno.torneo);
  return { success: true, data: undefined };
}

export async function eliminarPatrocinadorTorneo(id: string): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const dueno = await patrocinadorDelUsuario(id, acceso.membership);
  if (!dueno) return { success: false, error: "Patrocinador no encontrado" };
  const { error } = await createServiceRoleClient().from("patrocinadores_torneo").delete().eq("id", id);
  if (error) return { success: false, error: error.message };
  revalidarTorneo(dueno.torneo);
  await sincronizarPatrociniosTorneo(dueno.torneo);
  return { success: true, data: undefined };
}

/** Bucket público de imágenes de la plataforma (el mismo de las rifas). */
const BUCKET_IMAGENES = "rifa-imagenes";

/**
 * Sube el logo o banner de un patrocinador a Supabase Storage y devuelve su
 * URL pública. Va al bucket de imágenes de siempre, ordenado por cuenta y
 * producto para encontrarlo fácil en Supabase:
 * `{tenant_id}/torneos/{torneo_id}/patrocinadores/{archivo}`.
 */
export async function subirLogoPatrocinador(
  torneoId: string,
  formData: FormData,
): Promise<ActionResult<{ url: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  if (!(await patrociniosHabilitados(torneo.tenant_id))) {
    return { success: false, error: SIN_PATROCINIOS };
  }
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { success: false, error: "Selecciona una imagen" };
  // Sin SVG: puede llevar scripts. PNG con transparencia sirve igual para logos.
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
    return { success: false, error: "Sube la imagen en PNG, JPG o WebP" };
  }
  if (file.size > 3 * 1024 * 1024) return { success: false, error: "La imagen no puede superar 3 MB" };

  const ext = (file.name.split(".").pop() || "png").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5) || "png";
  const path = `${torneo.tenant_id}/torneos/${torneo.id}/patrocinadores/${crypto.randomUUID().slice(0, 8)}.${ext}`;
  const buffer = Buffer.from(await file.arrayBuffer());
  const svc = createServiceRoleClient();
  const subir = () => svc.storage.from(BUCKET_IMAGENES).upload(path, buffer, { contentType: file.type, upsert: true });
  let { error } = await subir();
  // Por si el bucket aún no existe en este proyecto de Supabase: se crea y se reintenta.
  if (error && /bucket not found/i.test(error.message)) {
    const { error: errCrear } = await svc.storage.createBucket(BUCKET_IMAGENES, { public: true, fileSizeLimit: "5MB" });
    if (errCrear && !/already exists/i.test(errCrear.message)) {
      return { success: false, error: `No se pudo crear el bucket: ${errCrear.message}` };
    }
    ({ error } = await subir());
  }
  if (error) return { success: false, error: error.message };
  return { success: true, data: { url: svc.storage.from(BUCKET_IMAGENES).getPublicUrl(path).data.publicUrl } };
}

/** Superadmin: habilita o deshabilita los patrocinadores de un organizador. */
export async function setPatrociniosTenant(tenantId: string, habilitado: boolean): Promise<ActionResult> {
  if (!(await esSuperadmin())) return { success: false, error: "No autorizado" };
  if (!z.string().uuid().safeParse(tenantId).success) return { success: false, error: "Organizador inválido" };
  const { error } = await createServiceRoleClient()
    .from("tenants")
    .update({ patrocinios_habilitado: habilitado })
    .eq("id", tenantId);
  if (error) return { success: false, error: error.message };
  revalidatePath("/superadmin");
  revalidatePath("/admin/torneos");
  // Al deshabilitar (o habilitar), las pantallas de sus partidos en vivo se ajustan al momento.
  const { data: torneos } = await createServiceRoleClient().from("torneos").select("id, tenant_id, slug_publico").eq("tenant_id", tenantId);
  for (const t of (torneos as Pick<Torneo, "id" | "tenant_id" | "slug_publico">[]) ?? []) {
    revalidatePath(`/t/${t.slug_publico}`);
    await sincronizarPatrociniosTorneo(t);
  }
  return { success: true, data: undefined };
}

/**
 * Pone en las pantallas de los partidos con sala abierta de un torneo los patrocinadores que hoy
 * corresponden (o ninguno, si se ocultaron o se deshabilitaron). Las salas nuevas ya
 * nacen con la lista vigente; esto cubre las que ya estaban abiertas. Nunca falla.
 */
async function sincronizarPatrociniosTorneo(torneo: Pick<Torneo, "id" | "tenant_id">): Promise<void> {
  try {
    const { data } = await createServiceRoleClient()
      .from("encuentros")
      .select("sala_marcador")
      .eq("torneo_id", torneo.id)
      .in("estado", ["programado", "en_vivo"])
      .not("sala_marcador", "is", null);
    const salas = ((data as { sala_marcador: string }[]) ?? []).map((e) => e.sala_marcador);
    if (salas.length === 0) return;
    const lista = await patrociniosParaMarcador(torneo);
    await Promise.all(salas.map((sala) => sincronizarPatrocinadoresMarcador(sala, lista)));
  } catch {
    /* las pantallas conservan lo que tenían */
  }
}

/** El organizador oculta o vuelve a mostrar TODOS los patrocinadores de su torneo (página y TV). */
export async function setMostrarPatrocinadores(torneoId: string, mostrar: boolean): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  const { error } = await createServiceRoleClient()
    .from("torneos")
    .update({ mostrar_patrocinadores: mostrar })
    .eq("id", torneo.id);
  if (error) return { success: false, error: error.message };
  revalidarTorneo(torneo);
  await sincronizarPatrociniosTorneo(torneo);
  return { success: true, data: undefined };
}


// ---------------------------------------------------------------------------
// Canales del marcador: una sala FIJA por cancha (mismo enlace para TV y juez)
// ---------------------------------------------------------------------------
export interface CanalVista {
  id: string;
  cancha: number;
  /** Enlaces fijos de la cancha. */
  enlaces: { tv: string; juez: string };
  /** Partido cargado ahora en la sala. */
  actual: { id: string; texto: string; estado: Encuentro["estado"] } | null;
  /** El que cargaría «Siguiente partido». */
  siguiente: string | null;
  /** Partidos que se pueden cargar a mano (programados, con equipos). */
  pendientes: { id: string; texto: string }[];
  /**
   * ¿La sala del marcador tiene cargado el partido actual? `false` = el marcador se reinició y la
   * sala volvió a nacer en blanco (hay que volver a cargarla). `null` = no se pudo saber.
   */
  salaOk: boolean | null;
}

async function canalDelUsuario(canalId: string, membership: Membership) {
  const { data } = await createServiceRoleClient().from("canales_marcador").select("*").eq("id", canalId).maybeSingle();
  const canal = (data as CanalMarcador | null) ?? null;
  if (!canal) return null;
  const torneo = await torneoDelUsuario(canal.torneo_id, membership);
  return torneo ? { canal, torneo } : null;
}

/** Canales del torneo con sus enlaces y el partido que tienen cargado. */
export async function getCanalesMarcador(torneoId: string): Promise<ActionResult<CanalVista[]>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };

  const svc = createServiceRoleClient();
  const [{ data: canalesData }, { data: encData }, { data: eqData }] = await Promise.all([
    svc.from("canales_marcador").select("*").eq("torneo_id", torneo.id).order("cancha"),
    svc.from("encuentros").select("*").eq("torneo_id", torneo.id),
    svc.from("equipos_torneo").select("id, nombre").eq("torneo_id", torneo.id),
  ]);
  const encuentros = (encData as Encuentro[]) ?? [];
  const nombre = (id: string | null) => ((eqData as { id: string; nombre: string }[]) ?? []).find((e) => e.id === id)?.nombre ?? "Por definir";
  const texto = (e: Encuentro) =>
    `${e.programado_at ? `${formatFechaHoraCO(e.programado_at)} · ` : ""}${nombre(e.equipo_a_id)} vs ${nombre(e.equipo_b_id)}`;

  const lista = (canalesData as CanalMarcador[]) ?? [];
  // Estado real de cada sala en el marcador (en paralelo): detecta salas que volvieron a nacer en blanco.
  const estados = await Promise.all(lista.map((c) => leerEstadoSala(c.sala)));
  const canales = lista.map((c, i): CanalVista => {
    const enl = enlacesMarcador(c.sala);
    const actual = encuentros.find((e) => e.id === c.encuentro_id) ?? null;
    const st = estados[i];
    const salaOk =
      !actual || actual.estado !== "en_vivo" || !st
        ? st === null && actual?.estado === "en_vivo"
          ? null
          : true
        : st.canal &&
          [actual.equipo_a_id, actual.equipo_b_id].every((id) =>
            st.equipos.some((n) => n.trim().toUpperCase() === nombre(id).trim().toUpperCase()),
          );
    const sig = siguienteDeCancha(encuentros, c.cancha, c.encuentro_id);
    return {
      id: c.id,
      cancha: c.cancha,
      enlaces: { tv: enl.pantalla, juez: enl.juez },
      actual: actual ? { id: actual.id, texto: texto(actual), estado: actual.estado } : null,
      siguiente: sig ? texto(sig) : null,
      pendientes: encuentros
        .filter((e) => e.estado === "programado" && e.equipo_a_id && e.equipo_b_id && !e.sala_marcador && (e.cancha ?? 1) === c.cancha)
        .sort((x, y) => (x.programado_at ?? "9").localeCompare(y.programado_at ?? "9"))
        .map((e) => ({ id: e.id, texto: texto(e) })),
      salaOk,
    };
  });
  return { success: true, data: canales };
}

/** Crea la sala fija de una cancha y le carga el primer partido. Los enlaces ya no cambian. */
export async function prepararCanalMarcador(
  torneoId: string,
  cancha: number,
): Promise<ActionResult<{ id: string; cargado: string | null; aviso: string | null }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const torneo = await torneoDelUsuario(torneoId, acceso.membership);
  if (!torneo) return { success: false, error: "Torneo no encontrado" };
  if (!marcadorDisponible()) {
    return { success: false, error: "El marcador en vivo no está configurado (DC_SPORT_SCORE_URL)." };
  }
  if (!Number.isInteger(cancha) || cancha < 1 || cancha > Math.max(1, torneo.cantidad_canchas)) {
    return { success: false, error: `El torneo tiene ${torneo.cantidad_canchas} cancha(s).` };
  }

  const svc = createServiceRoleClient();
  const { data: previo } = await svc.from("canales_marcador").select("id").eq("torneo_id", torneo.id).eq("cancha", cancha).maybeSingle();
  if (previo) return { success: false, error: "Esa cancha ya tiene sus enlaces." };

  const { data, error } = await svc
    .from("canales_marcador")
    .insert({ tenant_id: torneo.tenant_id, torneo_id: torneo.id, cancha, sala: salaDeCanal() })
    .select("*")
    .single();
  if (error) return { success: false, error: error.message };
  const canal = data as CanalMarcador;

  const r = await cargarPartidoEnCanal(canal, { por: "owner" });
  revalidarTorneo(torneo);
  return {
    success: true,
    data: { id: canal.id, cargado: r.ok ? r.partido : null, aviso: r.ok ? null : r.error },
  };
}

/** Carga un partido en la cancha: el siguiente programado o uno elegido. El owner puede forzar. */
export async function cargarPartidoCanal(
  canalId: string,
  opciones: { encuentroId?: string; forzar?: boolean } = {},
): Promise<ActionResult<{ partido: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const dueno = await canalDelUsuario(canalId, acceso.membership);
  if (!dueno) return { success: false, error: "Cancha no encontrada" };
  const r = await cargarPartidoEnCanal(dueno.canal, { por: "owner", ...opciones });
  return r.ok ? { success: true, data: { partido: r.partido } } : { success: false, error: r.error };
}

/** Cambia el código de la sala: los enlaces anteriores dejan de funcionar. */
export async function regenerarCanalMarcador(canalId: string): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const dueno = await canalDelUsuario(canalId, acceso.membership);
  if (!dueno) return { success: false, error: "Cancha no encontrada" };
  const r = await regenerarSalaCanal(dueno.canal);
  if (!r.ok) return { success: false, error: r.error };
  revalidarTorneo(dueno.torneo);
  return { success: true, data: undefined };
}

/** Vuelve a cargar el partido actual en la sala (cuando el marcador se reinició y la sala quedó en blanco). */
export async function recargarPartidoCanal(canalId: string): Promise<ActionResult<{ partido: string }>> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const dueno = await canalDelUsuario(canalId, acceso.membership);
  if (!dueno) return { success: false, error: "Cancha no encontrada" };
  const r = await recargarPartidoActual(dueno.canal);
  return r.ok ? { success: true, data: { partido: r.partido } } : { success: false, error: r.error };
}

/** Vacía la cancha: el partido cargado vuelve a «programado» y deja de salir «en vivo». */
export async function liberarCanalMarcador(canalId: string): Promise<ActionResult> {
  const acceso = await accesoTorneos();
  if (!acceso.ok) return { success: false, error: acceso.error };
  const dueno = await canalDelUsuario(canalId, acceso.membership);
  if (!dueno) return { success: false, error: "Cancha no encontrada" };
  const r = await liberarCanal(dueno.canal);
  if (!r.ok) return { success: false, error: r.error };
  revalidatePath(`/t/${dueno.torneo.slug_publico}`);
  revalidarTorneo(dueno.torneo);
  return { success: true, data: undefined };
}
