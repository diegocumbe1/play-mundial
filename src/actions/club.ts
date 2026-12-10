"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { esSuperadmin } from "@/lib/auth";
import { createServiceRoleClient } from "@/lib/supabase/server";
import type { ActionResult } from "@/types";

const schema = z.object({
  tenantId: z.string().uuid(),
  accion: z.enum(["activar", "bloquear"]),
  /** Meses que se suman al periodo pagado al activar (por defecto 1). */
  meses: z.number().int().min(1).max(12).default(1),
});

/**
 * Activa (o renueva) o bloquea el módulo Club de un organizador. Solo superadmin.
 * Activar suma `meses` al fin del periodo: desde hoy si ya venció, o desde el
 * vencimiento actual si todavía está vigente (renovar antes no pierde días).
 */
export async function setClubTenant(input: z.input<typeof schema>): Promise<ActionResult<{ venceAt: string | null }>> {
  if (!(await esSuperadmin())) return { success: false, error: "Solo el superadmin administra el Club" };
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };
  const { tenantId, accion, meses } = parsed.data;

  const svc = createServiceRoleClient();
  if (accion === "bloquear") {
    const { error } = await svc.from("tenants").update({ club_activo: false }).eq("id", tenantId);
    if (error) return { success: false, error: error.message };
    revalidatePath("/superadmin");
    revalidatePath("/admin");
    return { success: true, data: { venceAt: null } };
  }

  const { data } = await svc.from("tenants").select("club_vence_at").eq("id", tenantId).maybeSingle();
  const actual = (data as { club_vence_at: string | null } | null)?.club_vence_at;
  const base = actual && new Date(actual).getTime() > Date.now() ? new Date(actual) : new Date();
  base.setMonth(base.getMonth() + meses);
  const venceAt = base.toISOString();

  const { error } = await svc.from("tenants").update({ club_activo: true, club_vence_at: venceAt }).eq("id", tenantId);
  if (error) return { success: false, error: error.message };
  revalidatePath("/superadmin");
  revalidatePath("/admin");
  return { success: true, data: { venceAt } };
}
