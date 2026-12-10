-- =============================================================================
-- Club + Lynko — conexión con la agenda de canchas
-- =============================================================================
-- Un club (tenant) conecta su sede de Lynko con un token de servicio (`pmk_…`) que
-- genera el dueño en Lynko. Play Mundial CONSULTA a Lynko (pull): las reservas y los
-- clientes se registran solo allá. Aquí solo se espejan las canchas.
--
-- `integraciones_lynko.token` es un secreto: RLS activa y SIN políticas, así que solo
-- lo lee el servicio (service role). Nunca se devuelve al navegador.
-- `canchas_club.lynko_cancha_id` = id del servicio-cancha en Lynko (BarberService.id).
-- Idempotente / re-ejecutable.
-- =============================================================================

create table if not exists public.integraciones_lynko (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null unique references public.tenants (id) on delete cascade,
  token            text not null,
  token_prefijo    text not null,
  ultima_conexion  timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

drop trigger if exists integraciones_lynko_set_updated_at on public.integraciones_lynko;
create trigger integraciones_lynko_set_updated_at
  before update on public.integraciones_lynko
  for each row execute function public.set_updated_at();

alter table public.integraciones_lynko enable row level security;

create table if not exists public.canchas_club (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references public.tenants (id) on delete cascade,
  lynko_cancha_id  text not null,
  nombre           text not null,
  activa           boolean not null default true,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (tenant_id, lynko_cancha_id)
);

create index if not exists canchas_club_tenant_idx on public.canchas_club (tenant_id);

drop trigger if exists canchas_club_set_updated_at on public.canchas_club;
create trigger canchas_club_set_updated_at
  before update on public.canchas_club
  for each row execute function public.set_updated_at();

alter table public.canchas_club enable row level security;
