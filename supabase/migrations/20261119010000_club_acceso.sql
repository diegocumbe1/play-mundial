-- =============================================================================
-- Club — acceso por suscripción mensual que activa el superadmin
-- =============================================================================
-- El módulo «Club» (conexión con Lynko, canchas y reservas) NO viene por defecto: lo
-- activa el superadmin cuando el club paga, y se bloquea solo si el pago vence.
--   club_activo    = interruptor manual (apagarlo bloquea al instante)
--   club_vence_at  = fin del periodo pagado (null = sin vencimiento)
-- Acceso vigente = club_activo AND (club_vence_at IS NULL OR club_vence_at > now()).
-- Va aparte de rifas/torneos: no toca el ledger de cobros. Idempotente.
-- =============================================================================

alter table public.tenants
  add column if not exists club_activo boolean not null default false,
  add column if not exists club_vence_at timestamptz;
