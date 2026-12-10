import "server-only";

import { createServiceRoleClient } from "@/lib/supabase/server";

/**
 * Acceso al módulo Club (conexión con Lynko). Lo activa el superadmin cuando el club
 * paga; se bloquea al apagarlo o al vencer el periodo pagado. Las Server Actions y la
 * página lo validan: ocultar la tarjeta no es seguridad.
 */

export interface EstadoClub {
  vigente: boolean;
  activo: boolean;
  venceAt: string | null;
  /** Por qué no hay acceso (para decírselo al organizador). */
  motivo: "apagado" | "vencido" | null;
}

export function calcularEstadoClub(
  activo: boolean,
  venceAt: string | null,
  ahora: number = Date.now(),
): EstadoClub {
  if (!activo) return { vigente: false, activo, venceAt, motivo: "apagado" };
  if (venceAt && new Date(venceAt).getTime() <= ahora) return { vigente: false, activo, venceAt, motivo: "vencido" };
  return { vigente: true, activo, venceAt, motivo: null };
}

export async function estadoClub(tenantId: string): Promise<EstadoClub> {
  const { data } = await createServiceRoleClient()
    .from("tenants")
    .select("club_activo, club_vence_at")
    .eq("id", tenantId)
    .maybeSingle();
  const t = data as { club_activo: boolean; club_vence_at: string | null } | null;
  return calcularEstadoClub(!!t?.club_activo, t?.club_vence_at ?? null);
}

export function mensajeClubBloqueado(e: EstadoClub): string {
  return e.motivo === "vencido"
    ? "La suscripción del Club venció. Renueva el pago para volver a usarlo."
    : "El módulo Club no está activo en tu cuenta. Pídele al administrador que lo active.";
}
