import "server-only";

/**
 * Cliente de la API de Lynko (agenda de canchas). Solo lectura, autenticado con el
 * token de servicio de la sede (`pmk_…`). Contrato: Lynko
 * `docs/PLAN_CANCHAS_MARCADOR_Y_FIDELIZACION.md` §5.3. Nunca lanza: devuelve el error.
 */

const BASE = (process.env.LYNKO_API_URL ?? "").replace(/\/+$/, "");

export const lynkoDisponible = (): boolean => !!BASE;

export const PREFIJO_TOKEN_LYNKO = "pmk_";

export interface CanchaLynko {
  id: string;
  name: string;
  durationMin: number;
}

export interface ReservaLynko {
  id: string;
  version: string;
  courtId: string;
  courtName: string;
  startsAt: string;
  endsAt: string;
  status: string;
  /** ¿Puede abrir un turno de juego? (agendada, confirmada o completada). */
  playable: boolean;
  recurringBookingId: string | null;
  servedAt: string | null;
  customer: { id: string; name: string } | null;
}

export interface ResumenClienteLynko {
  customerId: string;
  name: string;
  reservations: number;
  completed: number;
  noShows: number;
  cancelled: number;
  minutesCompleted: number;
  lastServedAt: string | null;
}

type Resultado<T> = { ok: true; data: T } | { ok: false; error: string };

async function pedir<T>(token: string, ruta: string, params?: Record<string, string>): Promise<Resultado<T>> {
  if (!BASE) return { ok: false, error: "La conexión con Lynko no está configurada (LYNKO_API_URL)." };
  const url = new URL(`${BASE}/integrations/playmundial/v1/${ruta}`);
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    if (res.status === 401) return { ok: false, error: "Lynko no reconoce el token. Genera uno nuevo en Lynko → Ajustes." };
    if (!res.ok) return { ok: false, error: "Lynko respondió con un error. Intenta de nuevo en un momento." };
    return { ok: true, data: (await res.json()) as T };
  } catch {
    return { ok: false, error: "No se pudo conectar con Lynko." };
  }
}

export const listarCanchasLynko = (token: string) =>
  pedir<{ courts: CanchaLynko[] }>(token, "courts").then((r) => (r.ok ? { ok: true as const, data: r.data.courts } : r));

export const listarReservasLynko = (token: string, desde?: Date, hasta?: Date) =>
  pedir<{ occurrences: ReservaLynko[] }>(token, "occurrences", {
    ...(desde ? { from: desde.toISOString() } : {}),
    ...(hasta ? { to: hasta.toISOString() } : {}),
  }).then((r) => (r.ok ? { ok: true as const, data: r.data.occurrences } : r));

export const resumenClientesLynko = (token: string, desde: Date, hasta: Date) =>
  pedir<{ customers: ResumenClienteLynko[] }>(token, "customers/summary", {
    from: desde.toISOString(),
    to: hasta.toISOString(),
  }).then((r) => (r.ok ? { ok: true as const, data: r.data.customers } : r));
