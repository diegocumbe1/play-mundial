-- Torneo consolación: la zona naranja de la tabla juega su propia llave (cruces,
-- semifinales y final) sin afectar posiciones ni eliminatorias. Solo amplía las
-- fases permitidas; no toca datos. Idempotente.
alter table public.encuentros drop constraint if exists encuentros_fase_check;
alter table public.encuentros add constraint encuentros_fase_check check (fase in (
  'grupos', 'octavos', 'cuartos', 'semifinal', 'tercer_puesto', 'final',
  'consolacion', 'consolacion_semifinal', 'consolacion_final'
));
