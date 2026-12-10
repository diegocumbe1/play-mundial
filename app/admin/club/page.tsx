import Link from "next/link";
import { Building2 } from "lucide-react";

import { getConexionLynko } from "@/actions/lynko";
import { LynkoConexionPanel } from "@/components/club/lynko-conexion-panel";
import { buttonVariants } from "@/components/ui/button";

export const dynamic = "force-dynamic";

export default async function ClubPage() {
  const res = await getConexionLynko();
  if (!res.success) {
    return (
      <div className="mx-auto w-full max-w-md p-8 text-center">
        <Building2 className="text-muted-foreground mx-auto mb-3 size-8" />
        <p className="text-muted-foreground text-sm">{res.error}</p>
        <Link href="/admin" className={`${buttonVariants({ variant: "outline", size: "sm" })} mt-4`}>
          Volver al panel
        </Link>
      </div>
    );
  }
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-4">
      <div>
        <h1 className="text-lg font-semibold">Club · canchas y reservas</h1>
        <p className="text-muted-foreground text-sm">
          Los clientes y las reservas se registran solo en Lynko. Aquí conectas tu cuenta para traer las canchas y ver
          quién juega, sin escribir nada dos veces.
        </p>
      </div>
      <LynkoConexionPanel inicial={res.data} />
    </div>
  );
}
