"use client";

import { useState, useTransition } from "react";
import { CalendarClock, Download, Link2, Unplug } from "lucide-react";
import { toast } from "sonner";

import {
  conectarLynko,
  desconectarLynko,
  getConexionLynko,
  getReservasLynko,
  traerCanchasLynko,
  type ConexionLynko,
} from "@/actions/lynko";
import { Button } from "@/components/ui/button";
import { formatFechaHoraCO } from "@/lib/fecha-co";
import type { ReservaLynko } from "@/lib/lynko";

export function LynkoConexionPanel({ inicial }: { inicial: ConexionLynko }) {
  const [estado, setEstado] = useState(inicial);
  const [token, setToken] = useState("");
  const [reservas, setReservas] = useState<ReservaLynko[] | null>(null);
  const [pending, start] = useTransition();

  function conectar() {
    start(async () => {
      const r = await conectarLynko(token);
      if (!r.success) return void toast.error(r.error);
      toast.success("Conectado con Lynko");
      setToken("");
      setEstado((e) => ({ ...e, conectado: true, tokenPrefijo: token.trim().slice(0, 8) }));
    });
  }

  function desconectar() {
    if (!confirm("¿Desconectar de Lynko? Las canchas guardadas se conservan, pero no se podrán traer reservas.")) return;
    start(async () => {
      const r = await desconectarLynko();
      if (!r.success) return void toast.error(r.error);
      setEstado((e) => ({ ...e, conectado: false, tokenPrefijo: null }));
      setReservas(null);
    });
  }

  function traerCanchas() {
    start(async () => {
      const r = await traerCanchasLynko();
      if (!r.success) return void toast.error(r.error);
      toast.success(`Canchas al día: ${r.data.total} en Lynko, ${r.data.nuevas} nueva(s)`);
      const actual = await getConexionLynko();
      if (actual.success) setEstado(actual.data);
    });
  }

  function verReservas() {
    start(async () => {
      const r = await getReservasLynko();
      if (!r.success) return void toast.error(r.error);
      setReservas(r.data);
    });
  }

  if (!estado.disponible) {
    return (
      <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
        La conexión con Lynko aún no está activada en este entorno (falta <b>LYNKO_API_URL</b>).
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <section className="border-border flex flex-col gap-3 rounded-2xl border p-4">
        <p className="text-sm font-semibold">1 · Conectar con Lynko</p>
        {estado.conectado ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>
              <Link2 className="mr-1 inline size-4 text-emerald-500" />
              Conectado · token <code>{estado.tokenPrefijo}…</code>
            </span>
            <Button size="sm" variant="ghost" disabled={pending} onClick={desconectar}>
              <Unplug className="size-3.5" /> Desconectar
            </Button>
          </div>
        ) : (
          <>
            <ol className="text-muted-foreground list-decimal space-y-1 pl-5 text-xs">
              <li>En Lynko entra a Ajustes → Play Mundial y genera el token de tu sede.</li>
              <li>Cópialo (solo se muestra una vez) y pégalo aquí.</li>
            </ol>
            <div className="flex gap-2">
              <input
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="pmk_…"
                autoComplete="off"
                className="border-input bg-background h-9 min-w-0 flex-1 rounded-lg border px-3 text-sm"
              />
              <Button disabled={pending || !token.trim()} onClick={conectar}>
                Conectar
              </Button>
            </div>
          </>
        )}
      </section>

      {estado.conectado && (
        <section className="border-border flex flex-col gap-3 rounded-2xl border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold">2 · Canchas</p>
            <Button size="sm" disabled={pending} onClick={traerCanchas}>
              <Download className="size-3.5" /> Traer canchas de Lynko
            </Button>
          </div>
          {estado.canchas.length === 0 ? (
            <p className="text-muted-foreground text-xs">Aún no hay canchas. Pulsa «Traer canchas de Lynko».</p>
          ) : (
            <ul className="divide-border border-border divide-y rounded-xl border text-sm">
              {estado.canchas.map((c) => (
                <li key={c.id} className="flex items-center justify-between px-3 py-2">
                  <span>{c.nombre}</span>
                  {!c.activa && <span className="text-muted-foreground text-xs">ya no está en Lynko</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {estado.conectado && (
        <section className="border-border flex flex-col gap-3 rounded-2xl border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold">3 · Reservas de hoy y mañana</p>
            <Button size="sm" variant="outline" disabled={pending} onClick={verReservas}>
              <CalendarClock className="size-3.5" /> Traer reservas
            </Button>
          </div>
          {reservas === null ? (
            <p className="text-muted-foreground text-xs">Se leen de Lynko al momento; no se copian ni se registran aquí.</p>
          ) : reservas.length === 0 ? (
            <p className="text-muted-foreground text-xs">No hay reservas en este rango.</p>
          ) : (
            <ul className="divide-border border-border divide-y rounded-xl border text-sm">
              {reservas.map((r) => (
                <li key={r.id} className="flex flex-wrap items-baseline gap-x-3 px-3 py-2">
                  <span className="text-muted-foreground w-36 shrink-0 text-xs">{formatFechaHoraCO(r.startsAt)}</span>
                  <span className="min-w-0 flex-1">
                    {r.courtName} · {r.customer?.name ?? <i className="text-amber-500">sin cliente registrado</i>}
                  </span>
                  <span className="text-muted-foreground text-xs">{r.playable ? r.status.toLowerCase() : `${r.status.toLowerCase()} (no juega)`}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
