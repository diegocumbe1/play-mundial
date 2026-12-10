import type { ReglasTorneo } from "@/lib/torneo-reglas";
import { motivoRestriccion, tieneRestricciones, type RestriccionesEquipo } from "@/lib/torneo-restricciones";
import type { Encuentro, FaseEncuentro } from "@/types";

/**
 * Fixture y tabla de posiciones — núcleo PURO (sin I/O).
 *
 * - Grupos por siembra en serpiente y todos contra todos (método del círculo).
 * - Resultado de un partido a partir de sus sets.
 * - Tabla calculada (nunca guardada) con los puntos y el desempate de las reglas.
 * - Llaves de eliminación directa a partir de los clasificados.
 */

// ---------------------------------------------------------------------------
// Etiquetas
// ---------------------------------------------------------------------------
export const ORDEN_FASES: FaseEncuentro[] = [
  "grupos",
  "octavos",
  "cuartos",
  "semifinal",
  "tercer_puesto",
  "final",
  "consolacion",
  "consolacion_semifinal",
  "consolacion_tercer",
  "consolacion_final",
];

/** Fases del torneo consolación (llave aparte, no afecta tabla ni eliminatorias). */
export const FASES_CONSOLACION: FaseEncuentro[] = [
  "consolacion",
  "consolacion_semifinal",
  "consolacion_tercer",
  "consolacion_final",
];

export function esConsolacion(fase: FaseEncuentro | string): boolean {
  return (FASES_CONSOLACION as string[]).includes(fase);
}

/** Partido de la llave principal (ni grupos ni consolación). */
export function esLlavePrincipal(fase: FaseEncuentro | string): boolean {
  return fase !== "grupos" && !esConsolacion(fase);
}

export function labelFase(fase: FaseEncuentro): string {
  const mapa: Record<FaseEncuentro, string> = {
    grupos: "Fase de grupos",
    octavos: "Octavos de final",
    cuartos: "Cuartos de final",
    semifinal: "Semifinales",
    tercer_puesto: "Tercer puesto",
    final: "Final",
    consolacion: "Consolación · cruces",
    consolacion_semifinal: "Consolación · semifinales",
    consolacion_tercer: "Consolación · tercer puesto",
    consolacion_final: "Consolación · final",
  };
  return mapa[fase];
}

/** Primera fase de eliminación según cuántos equipos clasifican. */
export function faseEliminatoria(clasificados: number): FaseEncuentro {
  if (clasificados > 8) return "octavos";
  if (clasificados > 4) return "cuartos";
  if (clasificados > 2) return "semifinal";
  return "final";
}

/** La fase que sigue en la llave. */
export function siguienteFase(fase: FaseEncuentro): FaseEncuentro | null {
  if (fase === "octavos") return "cuartos";
  if (fase === "cuartos") return "semifinal";
  if (fase === "semifinal") return "final";
  return null;
}

// ---------------------------------------------------------------------------
// Grupos y cruces
// ---------------------------------------------------------------------------
/**
 * Reparte equipos en grupos de `porGrupo` como máximo, en serpiente
 * (A B C D D C B A…) para que los cabezas de serie queden separados.
 */
export function armarGrupos<T>(equipos: T[], porGrupo = 4): { nombre: string; equipos: T[] }[] {
  const cantidad = Math.max(1, Math.ceil(equipos.length / porGrupo));
  const grupos = Array.from({ length: cantidad }, (_, i) => ({
    nombre: String.fromCharCode(65 + i),
    equipos: [] as T[],
  }));
  equipos.forEach((e, i) => {
    const vuelta = Math.floor(i / cantidad);
    const pos = i % cantidad;
    grupos[vuelta % 2 === 0 ? pos : cantidad - 1 - pos].equipos.push(e);
  });
  return grupos;
}

/** Todos contra todos (método del círculo): una lista de jornadas con sus cruces. */
export function todosContraTodos<T>(equipos: T[]): [T, T][][] {
  const lista: (T | null)[] = [...equipos];
  if (lista.length % 2 === 1) lista.push(null); // descansa quien cae con null
  const n = lista.length;
  const jornadas: [T, T][][] = [];
  for (let r = 0; r < n - 1; r++) {
    const cruces: [T, T][] = [];
    for (let i = 0; i < n / 2; i++) {
      const a = lista[i];
      const b = lista[n - 1 - i];
      if (a != null && b != null) cruces.push([a, b]);
    }
    jornadas.push(cruces);
    // Rota todos menos el primero.
    lista.splice(1, 0, lista.pop()!);
  }
  return jornadas;
}

/**
 * Cruces de la primera ronda de eliminación: 1° de un grupo contra 2° de otro,
 * evitando que se repita un cruce de la fase de grupos.
 */
export function crucesEliminatoria<T>(
  primeros: T[],
  segundos: T[],
): [T, T][] {
  const n = primeros.length;
  return primeros.map((p, i) => [p, segundos[(n - 1 - i + n) % n]] as [T, T]);
}

// ---------------------------------------------------------------------------
// Resultados y tabla
// ---------------------------------------------------------------------------
export interface ResultadoPartido {
  setsA: number;
  setsB: number;
  puntosA: number;
  puntosB: number;
  ganador: "a" | "b" | null;
}

/** Sets y puntos de cada lado. Gana quien tenga más sets (solo si finalizó). */
export function resultadoPartido(
  e: Pick<Encuentro, "sets" | "estado" | "ganador_id" | "equipo_a_id">,
): ResultadoPartido {
  let setsA = 0;
  let setsB = 0;
  let puntosA = 0;
  let puntosB = 0;
  for (const [a, b] of e.sets) {
    puntosA += a;
    puntosB += b;
    if (a > b) setsA += 1;
    else if (b > a) setsB += 1;
  }
  let ganador: "a" | "b" | null = null;
  if (e.estado === "finalizado" || e.estado === "wo") {
    if (e.ganador_id) ganador = e.ganador_id === e.equipo_a_id ? "a" : "b";
    else if (setsA !== setsB) ganador = setsA > setsB ? "a" : "b";
  }
  return { setsA, setsB, puntosA, puntosB, ganador };
}

export interface FilaTabla {
  equipoId: string;
  pj: number;
  pg: number;
  pp: number;
  setsFavor: number;
  setsContra: number;
  puntosFavor: number;
  puntosContra: number;
  pts: number;
}

const cociente = (a: number, b: number) => (b === 0 ? (a > 0 ? Infinity : 0) : a / b);

/**
 * Tabla de un grupo. Puntos de tabla según las reglas (victoria / derrota /
 * W.O.) y desempate: puntos, partidos ganados, cociente de sets, cociente de
 * puntos y, entre dos empatados, quién ganó el partido entre ellos.
 */
export function calcularTabla(
  equipoIds: string[],
  encuentros: Pick<Encuentro, "equipo_a_id" | "equipo_b_id" | "sets" | "estado" | "ganador_id">[],
  tabla: ReglasTorneo["tabla"],
): FilaTabla[] {
  const filas = new Map<string, FilaTabla>(
    equipoIds.map((id) => [
      id,
      { equipoId: id, pj: 0, pg: 0, pp: 0, setsFavor: 0, setsContra: 0, puntosFavor: 0, puntosContra: 0, pts: 0 },
    ]),
  );
  const jugados = encuentros.filter(
    (e) => (e.estado === "finalizado" || e.estado === "wo") && e.equipo_a_id && e.equipo_b_id,
  );

  for (const e of jugados) {
    const a = filas.get(e.equipo_a_id!);
    const b = filas.get(e.equipo_b_id!);
    // Si uno de los dos ya no está en la tabla (equipo retirado), el otro CONSERVA
    // lo que ganó o perdió en ese partido; el retirado simplemente no aparece.
    if (!a && !b) continue;
    const r = resultadoPartido(e);
    if (a) {
      a.pj += 1;
      a.setsFavor += r.setsA;
      a.setsContra += r.setsB;
      a.puntosFavor += r.puntosA;
      a.puntosContra += r.puntosB;
    }
    if (b) {
      b.pj += 1;
      b.setsFavor += r.setsB;
      b.setsContra += r.setsA;
      b.puntosFavor += r.puntosB;
      b.puntosContra += r.puntosA;
    }
    const gana = r.ganador === "a" ? a : b;
    const pierde = r.ganador === "a" ? b : a;
    if (gana) gana.pg += 1;
    if (pierde) pierde.pp += 1;
    if (e.estado === "wo") {
      if (gana) gana.pts += tabla.victoria;
      if (pierde) pierde.pts += tabla.wo;
    } else if (tabla.modo === "sets") {
      // Cada set ganado es un punto, para los dos: 3-2 → 3 y 2.
      if (a) a.pts += r.setsA;
      if (b) b.pts += r.setsB;
    } else {
      if (gana) gana.pts += tabla.victoria;
      if (pierde) pierde.pts += tabla.derrota;
    }
  }

  // Ajustes manuales del organizador (ver `reglas.tabla.ajustes`): solo PJ y PG, nunca por debajo de 0.
  for (const [equipoId, aj] of Object.entries(tabla.ajustes ?? {})) {
    const f = filas.get(equipoId);
    if (!f) continue;
    f.pj = Math.max(0, f.pj + aj.pj);
    f.pg = Math.max(0, f.pg + aj.pg);
  }

  const ganoEntreEllos = (x: string, y: string): number => {
    const e = jugados.find(
      (m) =>
        (m.equipo_a_id === x && m.equipo_b_id === y) ||
        (m.equipo_a_id === y && m.equipo_b_id === x),
    );
    if (!e) return 0;
    const r = resultadoPartido(e);
    const ganadorId = r.ganador === "a" ? e.equipo_a_id : e.equipo_b_id;
    return ganadorId === x ? -1 : 1;
  };

  return [...filas.values()].sort(
    (x, y) =>
      y.pts - x.pts ||
      y.pg - x.pg ||
      cociente(y.setsFavor, y.setsContra) - cociente(x.setsFavor, x.setsContra) ||
      cociente(y.puntosFavor, y.puntosContra) - cociente(x.puntosFavor, x.puntosContra) ||
      ganoEntreEllos(x.equipoId, y.equipoId),
  );
}

// ---------------------------------------------------------------------------
// Simulación (solo demos)
// ---------------------------------------------------------------------------
/** Generador pseudoaleatorio con semilla: la misma demo da siempre lo mismo. */
export function rngConSemilla(semilla: string): () => number {
  let h = 2166136261;
  for (const c of semilla) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h += 0x6d2b79f5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Marcador válido de un set según las reglas (con diferencia de 2 si aplica). */
function setSimulado(objetivo: number, reglas: ReglasTorneo["juego"], rng: () => number): [number, number] {
  const perdedor = Math.floor(rng() * (objetivo - 4)) + 4;
  let ganador = objetivo;
  let p = perdedor;
  if (reglas.diferencia_dos && p >= objetivo - 1) {
    p = objetivo - 1 + Math.floor(rng() * 3); // 20-22, 21-23…
    ganador = p + 2;
  }
  const tope = topeDelSet(objetivo, reglas);
  if (tope && ganador > tope) {
    ganador = tope;
    p = tope - 1;
  }
  return rng() < 0.5 ? [ganador, p] : [p, ganador];
}

/** Sets completos de un partido simulado (respeta mejor de N y set decisivo). */
export function simularPartido(reglas: ReglasTorneo["juego"], rng: () => number): [number, number][] {
  const necesarios = Math.ceil(reglas.sets / 2);
  const sets: [number, number][] = [];
  let a = 0;
  let b = 0;
  while (a < necesarios && b < necesarios) {
    const decisivo = reglas.sets > 1 && sets.length === reglas.sets - 1;
    const s = setSimulado(decisivo ? reglas.puntos_decisivo : reglas.puntos_set, reglas, rng);
    sets.push(s);
    if (s[0] > s[1]) a += 1;
    else b += 1;
  }
  return sets;
}

/** Partido a medio jugar: sets cerrados + el set en curso sin terminar. */
export function simularEnVivo(reglas: ReglasTorneo["juego"], rng: () => number): [number, number][] {
  const sets = reglas.sets > 1 ? [setSimulado(reglas.puntos_set, reglas, rng)] : [];
  const tope = reglas.puntos_set - 3;
  sets.push([Math.floor(rng() * tope) + 2, Math.floor(rng() * tope) + 2]);
  return sets;
}

// ---------------------------------------------------------------------------
// Validación de resultados
// ---------------------------------------------------------------------------
/**
 * Puntaje máximo de un set con alargue limitado (`null` = no hay tope). Los
 * puntos extra son los mismos en todos los sets: a 21 con tope 25 son +4, así
 * que el decisivo a 15 topa en 19. El marcador del juez aplica la misma regla.
 */
function topeDelSet(objetivo: number, juego: ReglasTorneo["juego"]): number | null {
  if (!juego.diferencia_dos || !juego.tope_puntos) return null;
  return objetivo + (juego.tope_puntos - juego.puntos_set);
}

/** ¿Este set está terminado según las reglas? */
function setTerminado(
  [a, b]: [number, number],
  objetivo: number,
  juego: ReglasTorneo["juego"],
): boolean {
  const alto = Math.max(a, b);
  const bajo = Math.min(a, b);
  const tope = topeDelSet(objetivo, juego);
  if (tope && alto >= tope) return alto > bajo;
  if (alto < objetivo) return false;
  return juego.diferencia_dos ? alto - bajo >= 2 : alto > bajo;
}

/** ¿El marcador del set es posible? (no se pasó de puntos sin razón) */
function setPosible(
  [a, b]: [number, number],
  objetivo: number,
  juego: ReglasTorneo["juego"],
): boolean {
  const alto = Math.max(a, b);
  const bajo = Math.min(a, b);
  if (a < 0 || b < 0) return false;
  const tope = topeDelSet(objetivo, juego);
  if (tope && alto > tope) return false;
  if (alto <= objetivo) return true;
  // Por encima del objetivo solo se llega con alargue: ganando por exactamente 2.
  return juego.diferencia_dos && alto - bajo <= 2 && bajo >= objetivo - 1;
}

/**
 * Revisa el marcador por sets. Con `finalizar`, exige que el partido esté
 * terminado (alguien ganó los sets necesarios y no sobran sets). Sin
 * `finalizar` (en vivo), el último set puede estar en curso.
 * Devuelve el problema en palabras del organizador, o null si está bien.
 */
export function validarSets(
  sets: [number, number][],
  juego: ReglasTorneo["juego"],
  finalizar: boolean,
): string | null {
  const necesarios = Math.ceil(juego.sets / 2);
  let a = 0;
  let b = 0;
  for (const [i, s] of sets.entries()) {
    const decisivo = juego.sets > 1 && i === juego.sets - 1;
    const objetivo = decisivo ? juego.puntos_decisivo : juego.puntos_set;
    const n = i + 1;
    if (a >= necesarios || b >= necesarios) {
      return `El partido ya estaba definido antes del set ${n}.`;
    }
    if (!setPosible(s, objetivo, juego)) {
      return `El set ${n} (${s[0]}-${s[1]}) no es posible: se juega a ${objetivo}${juego.diferencia_dos ? " con diferencia de 2" : ""}.`;
    }
    const ultimo = i === sets.length - 1;
    if (!setTerminado(s, objetivo, juego)) {
      if (finalizar || !ultimo) return `El set ${n} (${s[0]}-${s[1]}) no está terminado.`;
      continue;
    }
    if (s[0] > s[1]) a += 1;
    else b += 1;
  }
  if (sets.length > juego.sets) return `El partido es a máximo ${juego.sets} sets.`;
  if (finalizar && a < necesarios && b < necesarios) {
    return `Para terminar, un equipo debe ganar ${necesarios} set${necesarios > 1 ? "s" : ""}.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Horarios
// ---------------------------------------------------------------------------
/**
 * Asigna fecha, hora y cancha a una lista de partidos según el día relativo
 * de cada uno: llena todas las canchas de una franja antes de pasar a la
 * siguiente. Nunca dos partidos en la misma cancha a la misma hora.
 */
export function asignarHorarios(
  dias: number[],
  opts: { fechaInicio: string; horaInicio: string; canchas: number; duracionMin: number },
  ocupadas: Map<number, number> = new Map(),
): { programado_at: string; cancha: number }[] {
  const canchas = Math.max(1, opts.canchas);
  return dias.map((dia) => {
    const franja = ocupadas.get(dia) ?? 0;
    ocupadas.set(dia, franja + 1);
    const d = new Date(`${opts.fechaInicio}T${opts.horaInicio}:00-05:00`);
    d.setDate(d.getDate() + dia);
    d.setMinutes(d.getMinutes() + Math.floor(franja / canchas) * opts.duracionMin);
    return { programado_at: d.toISOString(), cancha: (franja % canchas) + 1 };
  });
}

// ---------------------------------------------------------------------------
// Categoría que se muestra primero
// ---------------------------------------------------------------------------
/**
 * La que eligió el organizador; si no eligió (o ya no existe), la que tiene
 * más equipos inscritos. Empate → la primera en el orden de las categorías.
 */
export function categoriaInicial(
  categorias: { id: string }[],
  equipos: { categoria_id: string | null }[],
  elegida: string | null,
): string | null {
  if (elegida && categorias.some((c) => c.id === elegida)) return elegida;
  let mejor: string | null = categorias[0]?.id ?? null;
  let max = -1;
  for (const c of categorias) {
    const n = equipos.filter((e) => e.categoria_id === c.id).length;
    if (n > max) {
      max = n;
      mejor = c.id;
    }
  }
  return mejor;
}

// ---------------------------------------------------------------------------
// Llave anticipada (estilo Mundial)
// ---------------------------------------------------------------------------
/**
 * Lugares de la llave a partir de los grupos, en el mismo orden de siembra que
 * `generarEliminatorias`: primeros de cada grupo, luego segundos… → "1A", "1B",
 * "2A"… Con `armarLlave` queda 1°A vs 4°B, 2°B vs 3°A, etc.
 */
export function sembradosDesdeGrupos(grupos: string[], clasifican: number): string[] {
  const codigos: string[] = [];
  for (let puesto = 1; puesto <= Math.max(1, clasifican); puesto++) {
    for (const g of grupos) codigos.push(`${puesto}${g}`);
  }
  return codigos;
}

/** "1A" → { puesto: 1, grupo: "A" }. */
export function leerOrigen(codigo: string): { puesto: number; grupo: string } | null {
  const m = /^(\d+)(.+)$/.exec(codigo);
  return m ? { puesto: Number(m[1]), grupo: m[2] } : null;
}

/** Ronda que alimenta a cada fase, con el nombre corto que se lee en la llave. */
const FASE_ANTERIOR: Partial<Record<FaseEncuentro, string>> = {
  cuartos: "octavos",
  semifinal: "cuartos",
  final: "semifinal",
};

/**
 * De dónde sale el equipo de un lugar de la llave todavía vacío:
 * "1° Grupo A", "Ganador cuartos 2", "Perdedor semifinal 1". `null` si no
 * viene de ningún lado (primera ronda sin origen).
 */
export function etiquetaLugar(
  e: Pick<Encuentro, "fase" | "orden" | "origen_a" | "origen_b">,
  lado: "a" | "b",
  primeraFase: FaseEncuentro | null,
): string | null {
  const origen = lado === "a" ? e.origen_a : e.origen_b;
  if (origen) {
    const o = leerOrigen(origen);
    return o ? `${o.puesto}° Grupo ${o.grupo}` : origen;
  }
  const n = e.orden * 2 + (lado === "a" ? 1 : 2);
  if (e.fase === "tercer_puesto") return `Perdedor semifinal ${lado === "a" ? 1 : 2}`;
  // Consolación: sus lugares llevan el texto en `origen_*` («Mejor perdedor»…); sin él, por definir.
  if (esConsolacion(e.fase)) return null;
  if (e.fase === "grupos" || e.fase === primeraFase) return null;
  const anterior = FASE_ANTERIOR[e.fase];
  return anterior ? `Ganador ${anterior} ${n}` : null;
}

// ---------------------------------------------------------------------------
// Programación por calendario (partidos sin fecha → próximos días de juego)
// ---------------------------------------------------------------------------
/** Fecha "YYYY-MM-DD" en hora de Colombia (UTC-5, sin horario de verano). */
export function fechaColombia(iso: string | Date): string {
  const t = typeof iso === "string" ? new Date(iso).getTime() : iso.getTime();
  return new Date(t - 5 * 3600_000).toISOString().slice(0, 10);
}

/** Suma días a una fecha "YYYY-MM-DD". */
function sumarDias(fecha: string, dias: number): string {
  const d = new Date(`${fecha}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

type PartidoProgramable = Pick<
  Encuentro,
  "id" | "equipo_a_id" | "equipo_b_id" | "grupo" | "ronda" | "orden"
>;
type PartidoOcupado = Pick<Encuentro, "equipo_a_id" | "equipo_b_id" | "programado_at" | "cancha">;

/**
 * Reparte los partidos pendientes (sin fecha) en los próximos días de juego.
 *
 * - Cada día tiene `partidos_por_dia` turnos desde `hora_inicio`, uno tras otro
 *   según la duración, llenando primero todas las canchas de cada turno.
 * - Respeta las restricciones de horario de cada equipo (días, horas, fechas
 *   bloqueadas): si un partido no cabe en ningún turno, queda sin fecha.
 * - Respeta lo ya programado: no usa un turno ocupado. Un equipo juega 1 partido por
 *   día (2 si solo puede un día de los de juego, en horas distintas) y nunca a la misma
 *   hora en dos canchas.
 * - Alterna grupos (A, B, A, B…) y da prioridad a los equipos que llevan menos
 *   partidos (jugados + programados), para que todos avancen parejo.
 *
 * `cargas`: partidos que ya tiene cada equipo. No se modifica.
 */
export function proponerProgramacion(p: {
  pendientes: PartidoProgramable[];
  ocupados: PartidoOcupado[];
  cargas: Map<string, number>;
  /** Primer día posible, "YYYY-MM-DD". */
  desde: string;
  /** Cuántos días de juego llenar. */
  diasDeJuego: number;
  /** Partidos por día (todas las canchas juntas). Sin valor = el del calendario del torneo. */
  porDia?: number;
  /** Último día posible, "YYYY-MM-DD" (p. ej. fin de semana). Sin valor = solo manda `diasDeJuego`. */
  hasta?: string;
  calendario: ReglasTorneo["calendario"];
  canchas: number;
  /** Canchas (1…canchas) en las que se puede programar; por defecto, todas. */
  canchasUsar?: number[];
  duracionMin: number;
  /**
   * Cuándo puede jugar cada equipo (días, horas, fechas bloqueadas). Un partido
   * solo va en un turno que les sirva a sus dos equipos.
   */
  restricciones?: Map<string, RestriccionesEquipo>;
}): { id: string; programado_at: string; cancha: number }[] {
  const todas = Array.from({ length: Math.max(1, p.canchas) }, (_, i) => i + 1);
  const lista = p.canchasUsar && p.canchasUsar.length > 0 ? [...new Set(p.canchasUsar)].sort((a, b) => a - b) : todas;
  const canchas = lista.length;
  const porDia = Math.max(1, p.porDia ?? p.calendario.partidos_por_dia);
  // Equipos que solo pueden UN día de los que se juegan: ese día se les programan 2 partidos
  // (en horas distintas) para que su semana valga la pena; los demás juegan 1 por día.
  const soloUnDia = new Set<string>();
  for (const [id, r] of p.restricciones ?? []) {
    if (r.dias.length === 0 || r.dias.length >= 7) continue;
    const base = p.calendario.dias_juego.length > 0 ? p.calendario.dias_juego : [0, 1, 2, 3, 4, 5, 6];
    if (base.filter((d) => r.dias.includes(d)).length === 1) soloUnDia.add(id);
  }
  const cupo = (id: string) => (soloUnDia.has(id) ? 2 : 1);
  const dias = new Set(p.calendario.dias_juego);
  const carga = new Map(p.cargas);
  const restantes = [...p.pendientes].sort((x, y) => x.ronda - y.ronda || x.orden - y.orden);

  const turnoOcupado = new Set(
    p.ocupados.filter((o) => o.programado_at).map((o) => `${new Date(o.programado_at!).getTime()}|${o.cancha ?? 1}`),
  );
  const equiposDelDia = new Map<string, Map<string, number>>();
  /** Horas (ms) en que cada equipo ya juega: nunca dos partidos a la misma hora, ni en canchas distintas. */
  const horasEquipo = new Map<string, Set<number>>();
  for (const o of p.ocupados) {
    if (!o.programado_at) continue;
    const f = fechaColombia(o.programado_at);
    const cuenta = equiposDelDia.get(f) ?? new Map<string, number>();
    for (const id of [o.equipo_a_id, o.equipo_b_id]) {
      if (!id) continue;
      cuenta.set(id, (cuenta.get(id) ?? 0) + 1);
      const h = horasEquipo.get(id) ?? new Set<number>();
      h.add(new Date(o.programado_at).getTime());
      horasEquipo.set(id, h);
    }
    equiposDelDia.set(f, cuenta);
  }

  const asignados: { id: string; programado_at: string; cancha: number }[] = [];
  let fecha = p.desde;
  let llenados = 0;
  // Tope de seguridad: un año de calendario.
  for (let vuelta = 0; vuelta < 366 && llenados < p.diasDeJuego && restantes.length > 0; vuelta++, fecha = sumarDias(fecha, 1)) {
    if (p.hasta && fecha > p.hasta) break;
    const diaSemana = new Date(`${fecha}T12:00:00Z`).getUTCDay();
    if (dias.size > 0 && !dias.has(diaSemana)) continue;
    llenados++;

    const ocupadosHoy = equiposDelDia.get(fecha) ?? new Map<string, number>();
    equiposDelDia.set(fecha, ocupadosHoy);
    let ultimoGrupo: string | null = null;

    for (let k = 0; k < porDia && restantes.length > 0; k++) {
      const inicio = new Date(`${fecha}T${p.calendario.hora_inicio}:00-05:00`);
      inicio.setMinutes(inicio.getMinutes() + Math.floor(k / canchas) * p.duracionMin);
      const cancha = lista[k % canchas];
      if (turnoOcupado.has(`${inicio.getTime()}|${cancha}`)) continue;

      const sinJugarHoy = restantes.filter(
        (m) =>
          (ocupadosHoy.get(m.equipo_a_id!) ?? 0) < cupo(m.equipo_a_id!) &&
          (ocupadosHoy.get(m.equipo_b_id!) ?? 0) < cupo(m.equipo_b_id!),
      );
      if (sinJugarHoy.length === 0) break;
      // Solo los partidos cuyos dos equipos pueden jugar en este turno; si ninguno
      // puede, se prueba el turno siguiente (más tarde puede servirle a alguien).
      const libres = sinJugarHoy.filter(
        (m) =>
          !horasEquipo.get(m.equipo_a_id!)?.has(inicio.getTime()) &&
          !horasEquipo.get(m.equipo_b_id!)?.has(inicio.getTime()) &&
          !motivoRestriccion(p.restricciones?.get(m.equipo_a_id!), inicio) &&
          !motivoRestriccion(p.restricciones?.get(m.equipo_b_id!), inicio),
      );
      if (libres.length === 0) continue;
      const peso = (m: PartidoProgramable) =>
        (carga.get(m.equipo_a_id!) ?? 0) + (carga.get(m.equipo_b_id!) ?? 0);
      // Primero los partidos con equipos restringidos: tienen menos turnos posibles
      // y los demás caben en cualquiera.
      const rigidez = (m: PartidoProgramable) =>
        Number(tieneRestricciones(p.restricciones?.get(m.equipo_a_id!))) +
        Number(tieneRestricciones(p.restricciones?.get(m.equipo_b_id!)));
      // Equipo de un solo día que ya jugó hoy y necesita su segundo partido: va primero.
      const urgente = (m: PartidoProgramable) =>
        Number([m.equipo_a_id!, m.equipo_b_id!].some((id) => soloUnDia.has(id) && (ocupadosHoy.get(id) ?? 0) === 1));
      const diaUnico = (m: PartidoProgramable) =>
        Number([m.equipo_a_id!, m.equipo_b_id!].some((id) => soloUnDia.has(id)));
      libres.sort(
        (x, y) =>
          urgente(y) - urgente(x) ||
          diaUnico(y) - diaUnico(x) ||
          rigidez(y) - rigidez(x) ||
          Number(x.grupo === ultimoGrupo && ultimoGrupo !== null) -
            Number(y.grupo === ultimoGrupo && ultimoGrupo !== null) ||
          peso(x) - peso(y) ||
          x.ronda - y.ronda ||
          x.orden - y.orden,
      );
      const elegido = libres[0];
      restantes.splice(restantes.indexOf(elegido), 1);
      for (const id of [elegido.equipo_a_id!, elegido.equipo_b_id!]) {
        ocupadosHoy.set(id, (ocupadosHoy.get(id) ?? 0) + 1);
        const h = horasEquipo.get(id) ?? new Set<number>();
        h.add(inicio.getTime());
        horasEquipo.set(id, h);
        carga.set(id, (carga.get(id) ?? 0) + 1);
      }
      turnoOcupado.add(`${inicio.getTime()}|${cancha}`);
      ultimoGrupo = elegido.grupo;
      asignados.push({ id: elegido.id, programado_at: inicio.toISOString(), cancha });
    }
  }
  return asignados;
}

// ---------------------------------------------------------------------------
// Llaves de eliminación
// ---------------------------------------------------------------------------
/** Orden clásico de siembra: 1 y 2 solo se cruzan en la final. [1,8,4,5,2,7,3,6] */
export function ordenSiembra(tamano: number): number[] {
  let orden = [1];
  while (orden.length < tamano) {
    const n = orden.length * 2;
    orden = orden.flatMap((s) => [s, n + 1 - s]);
  }
  return orden;
}

export interface PartidoLlave<T> {
  fase: FaseEncuentro;
  orden: number;
  a: T | null;
  b: T | null;
}

/**
 * Llave completa a partir de los sembrados (el 1° es el mejor). Si no son
 * potencia de 2, los mejores pasan directo (rival `null` en la primera ronda).
 * Incluye las rondas siguientes vacías, el tercer puesto y la final.
 */
export function armarLlave<T>(sembrados: T[]): PartidoLlave<T>[] {
  if (sembrados.length < 2) return [];
  let tamano = 2;
  while (tamano < sembrados.length) tamano *= 2;
  const orden = ordenSiembra(tamano);
  const partidos: PartidoLlave<T>[] = [];
  let fase: FaseEncuentro | null = faseEliminatoria(tamano);
  let cruces = tamano / 2;
  let primera = true;
  while (fase) {
    for (let i = 0; i < cruces; i++) {
      partidos.push({
        fase,
        orden: i,
        a: primera ? (sembrados[orden[i * 2] - 1] ?? null) : null,
        b: primera ? (sembrados[orden[i * 2 + 1] - 1] ?? null) : null,
      });
    }
    if (fase === "semifinal") partidos.push({ fase: "tercer_puesto", orden: 0, a: null, b: null });
    primera = false;
    cruces /= 2;
    fase = siguienteFase(fase);
  }
  return partidos;
}

/**
 * A dónde avanza el ganador (y, desde semifinal, el perdedor) de un partido
 * de la llave: fase, orden y lado.
 */
export function destinoEnLlave(
  fase: FaseEncuentro,
  orden: number,
): { ganador: { fase: FaseEncuentro; orden: number; lado: "a" | "b" } | null; perdedor: { fase: FaseEncuentro; orden: number; lado: "a" | "b" } | null } {
  const sig = siguienteFase(fase);
  const lado = orden % 2 === 0 ? "a" : "b";
  return {
    ganador: sig ? { fase: sig, orden: Math.floor(orden / 2), lado } : null,
    perdedor: fase === "semifinal" ? { fase: "tercer_puesto", orden: 0, lado } : null,
  };
}

// ---------------------------------------------------------------------------
// Torneo consolación (llave aparte con la zona naranja de la tabla)
// ---------------------------------------------------------------------------
/** Ordinal en palabras para las etiquetas de la llave de consolación. */
const ORDINAL = ["Mejor", "Segundo mejor", "Tercer mejor", "Cuarto mejor"];

/**
 * Cruces de la primera ronda de consolación entre DOS grupos. Cada lista trae los equipos de la
 * zona en orden de tabla (p. ej. 5°, 6°, 7°). Nunca se cruzan dos del mismo grupo y el mejor de
 * cada grupo no enfrenta al peor del otro si hay alternativa:
 * - 3 por grupo: 5A-6B, 5B-7A, 6A-7B.
 * - 2 por grupo: 5A-6B, 5B-6A.
 * - 1 por grupo: 5A-5B.
 */
export function crucesConsolacion<T>(grupoA: T[], grupoB: T[]): [T, T][] {
  const k = Math.min(grupoA.length, grupoB.length);
  const intercalados: T[] = [];
  for (let i = 0; i < k; i++) intercalados.push(grupoA[i], grupoB[i]);
  const cruces: [T, T][] = [];
  for (let i = 0; i < k; i++) {
    // Con k impar, i y i+k caen en grupos distintos; con k par se corre uno para no repetir grupo.
    const j = k % 2 === 1 ? i + k : i + k + (i % 2 === 0 ? 1 : -1);
    cruces.push([intercalados[i], intercalados[j]]);
  }
  return cruces;
}

/** Cuántos equipos juegan la ronda siguiente a los cruces: la potencia de 2 que alcanza (o 1). */
export function cupoSiguienteConsolacion(cruces: number): number {
  if (cruces <= 1) return 1;
  let p = 2;
  while (p < cruces) p *= 2;
  return p;
}

/** Partidos vacíos que siguen a los cruces, con el texto de cada lugar. */
export function rondasConsolacion(cruces: number): { fase: FaseEncuentro; orden: number; origen_a: string; origen_b: string }[] {
  const cupo = cupoSiguienteConsolacion(cruces);
  // Lugar n (1 = el mejor) de la siembra: primero los ganadores, luego los mejores perdedores.
  const lugar = (n: number) =>
    n <= cruces ? `${ORDINAL[n - 1] ?? `${n}.º mejor`} ganador` : `${ORDINAL[n - cruces - 1] ?? `${n - cruces}.º mejor`} perdedor`;
  if (cupo === 4) {
    return [
      { fase: "consolacion_semifinal", orden: 0, origen_a: lugar(1), origen_b: lugar(4) },
      { fase: "consolacion_semifinal", orden: 1, origen_a: lugar(2), origen_b: lugar(3) },
      { fase: "consolacion_tercer", orden: 0, origen_a: "Perdedor semifinal 1", origen_b: "Perdedor semifinal 2" },
      { fase: "consolacion_final", orden: 0, origen_a: "Ganador semifinal 1", origen_b: "Ganador semifinal 2" },
    ];
  }
  if (cupo === 2) {
    return [{ fase: "consolacion_final", orden: 0, origen_a: lugar(1), origen_b: lugar(2) }];
  }
  return [];
}

/**
 * Siembra para la ronda siguiente, cuando TODOS los cruces terminaron: ganadores ordenados por los
 * puntos que hicieron en su partido (luego sets), y después los mejores perdedores por el mismo
 * criterio, hasta llenar el cupo. `null` si falta algún cruce.
 */
export function sembrarConsolacion(
  cruces: Pick<Encuentro, "orden" | "equipo_a_id" | "equipo_b_id" | "sets" | "estado" | "ganador_id">[],
): string[] | null {
  if (cruces.length === 0) return null;
  if (cruces.some((m) => (m.estado !== "finalizado" && m.estado !== "wo") || !m.equipo_a_id || !m.equipo_b_id)) {
    return null;
  }
  type Lado = { id: string; puntos: number; sets: number; orden: number };
  const ganadores: Lado[] = [];
  const perdedores: Lado[] = [];
  for (const m of [...cruces].sort((x, y) => x.orden - y.orden)) {
    const r = resultadoPartido(m);
    const a: Lado = { id: m.equipo_a_id!, puntos: r.puntosA, sets: r.setsA, orden: m.orden };
    const b: Lado = { id: m.equipo_b_id!, puntos: r.puntosB, sets: r.setsB, orden: m.orden };
    const ganaA = r.ganador === "a";
    ganadores.push(ganaA ? a : b);
    perdedores.push(ganaA ? b : a);
  }
  const mejor = (x: Lado, y: Lado) => y.puntos - x.puntos || y.sets - x.sets || x.orden - y.orden;
  ganadores.sort(mejor);
  perdedores.sort(mejor);
  const cupo = cupoSiguienteConsolacion(cruces.length);
  if (cupo < 2) return [];
  return [...ganadores, ...perdedores].slice(0, cupo).map((l) => l.id);
}

/**
 * Quién va en cada partido de consolación según los resultados que hay:
 * - Con 3 o 4 cruces: semifinales desde la siembra (ganadores y mejor perdedor).
 * - Con 2 cruces: final directa desde la siembra.
 * - Si hay semifinales: final con sus ganadores y tercer puesto (si existe) con sus perdedores.
 *   Si los cruces no alimentan las semifinales (p. ej. un solo cruce suelto), las semifinales
 *   conservan los equipos que puso el organizador.
 * Lugar sin definir = `null`.
 */
export function equiposConsolacion(
  todos: Pick<Encuentro, "fase" | "orden" | "equipo_a_id" | "equipo_b_id" | "sets" | "estado" | "ganador_id">[],
): { fase: FaseEncuentro; orden: number; a: string | null; b: string | null }[] {
  const cruces = todos.filter((m) => m.fase === "consolacion");
  const semis = todos.filter((m) => m.fase === "consolacion_semifinal").sort((x, y) => x.orden - y.orden);
  const siembra = sembrarConsolacion(cruces);
  const cupo = cupoSiguienteConsolacion(cruces.length);
  const s = (n: number) => siembra?.[n - 1] ?? null;
  const salida: { fase: FaseEncuentro; orden: number; a: string | null; b: string | null }[] = [];
  const terminado = (m?: (typeof semis)[number]) => !!m && (m.estado === "finalizado" || m.estado === "wo");
  const ganador = (m?: (typeof semis)[number]) => (terminado(m) ? m!.ganador_id : null);
  const perdedor = (m?: (typeof semis)[number]) =>
    terminado(m) && m!.ganador_id ? (m!.ganador_id === m!.equipo_a_id ? m!.equipo_b_id : m!.equipo_a_id) : null;
  if (cupo === 4) {
    salida.push({ fase: "consolacion_semifinal", orden: 0, a: s(1), b: s(4) });
    salida.push({ fase: "consolacion_semifinal", orden: 1, a: s(2), b: s(3) });
  } else if (cupo === 2) {
    salida.push({ fase: "consolacion_final", orden: 0, a: s(1), b: s(2) });
    return salida;
  }
  if (semis.length >= 2) {
    if (todos.some((m) => m.fase === "consolacion_tercer")) {
      salida.push({ fase: "consolacion_tercer", orden: 0, a: perdedor(semis[0]), b: perdedor(semis[1]) });
    }
    salida.push({ fase: "consolacion_final", orden: 0, a: ganador(semis[0]), b: ganador(semis[1]) });
  }
  return salida;
}
