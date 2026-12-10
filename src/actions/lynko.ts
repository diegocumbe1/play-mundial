"use server";

import { revalidatePath } from "next/cache";

import { getMembership } from "@/lib/auth";
import { estadoClub, mensajeClubBloqueado } from "@/lib/club";
import {
  listarCanchasLynko,
  listarReservasLynko,
  lynkoDisponible,
  PREFIJO_TOKEN_LYNKO,
  type ReservaLynko,
} from "@/lib/lynko";
import { createServiceRoleClient } from "@/lib/supabase/server";
import type { ActionResult } from "@/types";

/**
 * Conexión del club con su agenda de canchas en Lynko. Las reservas y los clientes se
 * registran SOLO en Lynko; aquí se consultan. El token nunca sale al navegador.
 */

export interface ConexionLynko {
  disponible: boolean;
  conectado: boolean;
  tokenPrefijo: string | null;
  ultimaConexion: string | null;
  canchas: { id: string; nombre: string; activa: boolean }[];
}

async function acceso(): Promise<{ ok: true; tenantId: string } | { ok: false; error: string }> {
  const membership = await getMembership();
  if (!membership) return { ok: false, error: "Sin sesión" };
  // El Club lo activa el superadmin cuando el club paga y se bloquea al vencer: se valida
  // aquí (no solo en la página) porque las Server Actions se pueden invocar directo.
  if (membership.rol !== "superadmin") {
    const club = await estadoClub(membership.tenant_id);
    if (!club.vigente) return { ok: false, error: mensajeClubBloqueado(club) };
  }
  return { ok: true, tenantId: membership.tenant_id };
}

async function tokenDe(tenantId: string): Promise<string | null> {
  const { data } = await createServiceRoleClient()
    .from("integraciones_lynko")
    .select("token")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  return (data as { token: string } | null)?.token ?? null;
}

export async function getConexionLynko(): Promise<ActionResult<ConexionLynko>> {
  const a = await acceso();
  if (!a.ok) return { success: false, error: a.error };
  const svc = createServiceRoleClient();
  const [{ data: link }, { data: canchas }] = await Promise.all([
    svc.from("integraciones_lynko").select("token_prefijo, ultima_conexion").eq("tenant_id", a.tenantId).maybeSingle(),
    svc.from("canchas_club").select("id, nombre, activa").eq("tenant_id", a.tenantId).order("nombre"),
  ]);
  const l = link as { token_prefijo: string; ultima_conexion: string | null } | null;
  return {
    success: true,
    data: {
      disponible: lynkoDisponible(),
      conectado: !!l,
      tokenPrefijo: l?.token_prefijo ?? null,
      ultimaConexion: l?.ultima_conexion ?? null,
      canchas: (canchas as ConexionLynko["canchas"]) ?? [],
    },
  };
}

/** Guarda el token solo si Lynko lo reconoce: se prueba antes de guardar. */
export async function conectarLynko(tokenCrudo: string): Promise<ActionResult> {
  const a = await acceso();
  if (!a.ok) return { success: false, error: a.error };
  const token = tokenCrudo.trim();
  if (!token.startsWith(PREFIJO_TOKEN_LYNKO) || token.length < 20 || token.length > 120) {
    return { success: false, error: "Ese no parece un token de Lynko (empieza por «pmk_»)." };
  }
  const prueba = await listarCanchasLynko(token);
  if (!prueba.ok) return { success: false, error: prueba.error };

  const { error } = await createServiceRoleClient()
    .from("integraciones_lynko")
    .upsert(
      { tenant_id: a.tenantId, token, token_prefijo: token.slice(0, 8), ultima_conexion: new Date().toISOString() },
      { onConflict: "tenant_id" },
    );
  if (error) return { success: false, error: error.message };
  revalidatePath("/admin/club");
  return { success: true, data: undefined };
}

export async function desconectarLynko(): Promise<ActionResult> {
  const a = await acceso();
  if (!a.ok) return { success: false, error: a.error };
  const { error } = await createServiceRoleClient().from("integraciones_lynko").delete().eq("tenant_id", a.tenantId);
  if (error) return { success: false, error: error.message };
  revalidatePath("/admin/club");
  return { success: true, data: undefined };
}

/** Trae las canchas de Lynko: crea las nuevas y actualiza el nombre; las que ya no están se desactivan. */
export async function traerCanchasLynko(): Promise<ActionResult<{ total: number; nuevas: number }>> {
  const a = await acceso();
  if (!a.ok) return { success: false, error: a.error };
  const token = await tokenDe(a.tenantId);
  if (!token) return { success: false, error: "Primero conecta el club con Lynko." };
  const r = await listarCanchasLynko(token);
  if (!r.ok) return { success: false, error: r.error };

  const svc = createServiceRoleClient();
  const { data: previas } = await svc.from("canchas_club").select("lynko_cancha_id").eq("tenant_id", a.tenantId);
  const conocidas = new Set(((previas as { lynko_cancha_id: string }[]) ?? []).map((p) => p.lynko_cancha_id));
  const vigentes = new Set(r.data.map((c) => c.id));

  if (r.data.length > 0) {
    const { error } = await svc.from("canchas_club").upsert(
      r.data.map((c) => ({ tenant_id: a.tenantId, lynko_cancha_id: c.id, nombre: c.name, activa: true })),
      { onConflict: "tenant_id,lynko_cancha_id" },
    );
    if (error) return { success: false, error: error.message };
  }
  const retiradas = [...conocidas].filter((id) => !vigentes.has(id));
  if (retiradas.length > 0) {
    await svc.from("canchas_club").update({ activa: false }).eq("tenant_id", a.tenantId).in("lynko_cancha_id", retiradas);
  }
  await svc.from("integraciones_lynko").update({ ultima_conexion: new Date().toISOString() }).eq("tenant_id", a.tenantId);
  revalidatePath("/admin/club");
  return { success: true, data: { total: r.data.length, nuevas: r.data.filter((c) => !conocidas.has(c.id)).length } };
}

/** Reservas de las próximas 48 h (y las últimas 6 h), tal como están hoy en Lynko. */
export async function getReservasLynko(): Promise<ActionResult<ReservaLynko[]>> {
  const a = await acceso();
  if (!a.ok) return { success: false, error: a.error };
  const token = await tokenDe(a.tenantId);
  if (!token) return { success: false, error: "Primero conecta el club con Lynko." };
  const r = await listarReservasLynko(token);
  return r.ok ? { success: true, data: r.data } : { success: false, error: r.error };
}
