"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { setClubTenant } from "@/actions/club";
import { cn } from "@/lib/utils";
import type { Tenant } from "@/types";

/** Activa, renueva o bloquea el Club (Lynko) de un organizador. Solo superadmin. */
export function TenantClubControls({ tenant }: { tenant: Pick<Tenant, "id" | "club_activo" | "club_vence_at"> }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [ahora] = useState(() => Date.now());
  const vence = tenant.club_vence_at ? new Date(tenant.club_vence_at) : null;
  const vencido = !!vence && vence.getTime() <= ahora;
  const vigente = tenant.club_activo && !vencido;

  function ejecutar(accion: "activar" | "bloquear") {
    if (accion === "bloquear" && !confirm("¿Bloquear el Club de este organizador ahora mismo?")) return;
    start(async () => {
      const r = await setClubTenant({ tenantId: tenant.id, accion, meses: 1 });
      if (!r.success) return void toast.error(r.error);
      toast.success(accion === "activar" ? "Club activo: +1 mes" : "Club bloqueado");
      router.refresh();
    });
  }

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      <span
        className={cn(
          "rounded-full px-2 py-0.5 text-[11px] font-semibold",
          vigente ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : "bg-muted text-muted-foreground",
        )}
      >
        Club {vigente ? "activo" : vencido ? "vencido" : "apagado"}
        {vigente && vence ? ` · hasta ${vence.toLocaleDateString("es-CO", { day: "numeric", month: "short" })}` : ""}
      </span>
      <button
        type="button"
        disabled={pending}
        onClick={() => ejecutar("activar")}
        className="rounded-full border px-2 py-0.5 text-[11px] font-semibold hover:bg-muted"
      >
        {vigente ? "+1 mes" : "Activar 1 mes"}
      </button>
      {tenant.club_activo && (
        <button
          type="button"
          disabled={pending}
          onClick={() => ejecutar("bloquear")}
          className="rounded-full border px-2 py-0.5 text-[11px] font-semibold text-red-500 hover:bg-red-500/10"
        >
          Bloquear
        </button>
      )}
    </div>
  );
}
