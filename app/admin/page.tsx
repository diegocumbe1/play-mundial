import Link from "next/link";
import { ArrowRight, Ban, Building2, Medal, Settings, Ticket, Trophy, Users } from "lucide-react";

import { cuentaAprobada, esSuperadmin, getMembership, getUser } from "@/lib/auth";
import { estadoClub } from "@/lib/club";
import { getProductosHabilitados } from "@/lib/productos";
import { LogoutButton } from "@/components/admin/logout-button";

export const dynamic = "force-dynamic";

export default async function AdminHubPage() {
  const [user, membership, superadmin, aprobada] = await Promise.all([
    getUser(),
    getMembership(),
    esSuperadmin(),
    cuentaAprobada(),
  ]);

  // Cada organizador ve solo sus verticales habilitadas. El superadmin ve todo:
  // administra la plataforma aunque su propio tenant no las tenga activadas.
  const productos = membership ? await getProductosHabilitados(membership.tenant_id) : [];
  const ve = (producto: "rifas" | "torneos") =>
    superadmin || productos.includes(producto);
  // El Club (Lynko) es de pago mensual: la tarjeta solo aparece con el periodo vigente.
  const veClub = !!membership && (superadmin || (await estadoClub(membership.tenant_id)).vigente);

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-8">
      <header className="mb-6 flex items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Panel</h1>
          <p className="text-muted-foreground text-sm">
            {user?.email}
            {superadmin ? " · superadmin" : membership ? " · organizador" : ""}
          </p>
        </div>
        <LogoutButton />
      </header>

      {/* Cuenta registrada que aún no pasa la revisión. Puede preparar todo; lo
          único bloqueado es publicar. */}
      {membership && !aprobada && (
        <div className="mb-6 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4">
          <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">
            Tu cuenta está en revisión
          </p>
          <p className="text-muted-foreground mt-1 text-sm">
            Puedes crear tu rifa, subir las fotos y dejarla lista. Para publicarla y
            empezar a vender necesitamos aprobar la cuenta primero — normalmente es
            cosa de horas.
          </p>
        </div>
      )}

      {!membership && (
        <div className="border-amber-500/40 bg-amber-500/10 mb-6 rounded-xl border p-4 text-sm">
          <p className="font-semibold text-amber-700 dark:text-amber-400">Tu usuario no tiene rol asignado</p>
          <p className="text-muted-foreground mt-1">
            Aún no está vinculado a ningún organizador. Si eres el superadmin, corre el
            seed: <code className="bg-muted rounded px-1">npm run seed:superadmin -- {user?.email} &quot;password&quot;</code>.
            Si eres organizador, pide al administrador que te dé acceso.
          </p>
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        {/* Rifas */}
        {membership && ve("rifas") && (
          <Modulo
            href="/admin/rifas"
            icon={<Ticket className="size-5" />}
            titulo="Rifas"
            texto="Crea y administra tus rifas: números, pagos, sorteo y enlace público."
          />
        )}

        {/* Torneos deportivos */}
        {membership && ve("torneos") && (
          <Modulo
            href="/admin/torneos"
            icon={<Medal className="size-5" />}
            titulo="Torneos deportivos"
            texto="Crea y administra campeonatos, equipos, inscripciones, fixture, resultados y rentabilidad."
          />
        )}

        {/* Club: canchas y reservas traídas de Lynko */}
        {veClub && (
          <Modulo
            href="/admin/club"
            icon={<Building2 className="size-5" />}
            titulo="Club · canchas y reservas"
            texto="Conecta tu agenda de Lynko para traer canchas y reservas sin registrarlas dos veces."
          />
        )}

        {/* Superadmin */}
        {superadmin && (
          <>
            <Modulo
              href="/superadmin"
              icon={<Users className="size-5" />}
              titulo="Organizadores y cobros"
              texto="Crea organizadores, confirma pagos y administra la plataforma."
            />
            <Modulo
              href="/superadmin/settings"
              icon={<Settings className="size-5" />}
              titulo="Precios y planes"
              texto="Edita los precios de las rifas y las reglas de la capa gratuita."
            />
          </>
        )}

        {/* Polla Mundial: módulo archivado. Solo lo ve el superadmin — a un
            organizador de rifas no le dice nada y ensucia su panel. */}
        {superadmin && (
          <ModuloInhabilitado
            icon={<Trophy className="size-5" />}
            titulo="Polla Mundial 2026"
            texto="El Mundial terminó. Este módulo quedó archivado; los datos siguen guardados."
          />
        )}
      </div>
    </div>
  );
}

function Modulo({
  href,
  icon,
  titulo,
  texto,
}: {
  href: string;
  icon: React.ReactNode;
  titulo: string;
  texto: string;
}) {
  return (
    <Link
      href={href}
      className="tap-card border-border hover:border-primary/60 hover:bg-muted/40 group flex flex-col gap-2 rounded-2xl border p-5 transition-colors"
    >
      <div className="bg-primary/10 text-primary inline-flex size-10 items-center justify-center rounded-xl">
        {icon}
      </div>
      <div className="flex items-center gap-1 font-semibold">
        {titulo}
        <ArrowRight className="size-4 opacity-0 transition-opacity group-hover:opacity-100" />
      </div>
      <p className="text-muted-foreground text-sm">{texto}</p>
    </Link>
  );
}

/** Módulo archivado. Solo se renderiza para el superadmin (ver arriba). */
function ModuloInhabilitado({
  icon,
  titulo,
  texto,
}: {
  icon: React.ReactNode;
  titulo: string;
  texto: string;
}) {
  return (
    <div className="border-border bg-muted/20 relative flex flex-col gap-2 rounded-2xl border border-dashed p-5 opacity-70">
      <span className="text-muted-foreground bg-muted absolute right-3 top-3 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold">
        <Ban className="size-3" /> Inhabilitado
      </span>
      <div className="bg-muted text-muted-foreground inline-flex size-10 items-center justify-center rounded-xl">
        {icon}
      </div>
      <p className="font-semibold">{titulo}</p>
      <p className="text-muted-foreground text-sm">{texto}</p>
      <Link
        href="/admin/mundial"
        className="text-muted-foreground hover:text-foreground mt-1 text-xs underline"
      >
        Abrir de todos modos
      </Link>
    </div>
  );
}
