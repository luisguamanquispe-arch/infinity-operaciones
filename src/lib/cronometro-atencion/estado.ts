/**
 * Lógica pura del cronómetro de lectura y atención de tickets de soporte.
 * Compatible con cliente y servidor (sin imports de Prisma).
 */

export type EstadoCronometroAtencion =
  | "PENDIENTE_LECTURA"
  | "EN_ATENCION"
  | "REPROGRAMADO"
  | "INFORME_REGISTRADO";

export type NivelAlertaAtencion = "NORMAL" | "PROLONGADA" | "CRITICA";

/** Umbrales puramente visuales (no modifican prioridad ni SLA). */
export const UMBRAL_ATENCION_PROLONGADA_SEG = 60 * 60; // 1 hora
export const UMBRAL_ATENCION_CRITICA_SEG = 120 * 60; // 2 horas

/** Límite máximo de espera tras lectura sin atención efectiva: 5 horas (300 minutos). */
export const LIMITE_ESPERA_REPROGRAMACION_MIN = 300;
export const LIMITE_ESPERA_REPROGRAMACION_SEG = LIMITE_ESPERA_REPROGRAMACION_MIN * 60;

export const ESTADO_CRON_DB_ACTIVO = "ACTIVO" as const;
export const ESTADO_CRON_DB_PAUSADO_REPROGRAMACION = "PAUSADO_REPROGRAMACION" as const;
export const ESTADO_CRON_DB_FINALIZADO = "FINALIZADO" as const;

export interface RegistroCronometroAtencionLike {
  iniciadoEn: Date | string;
  finalizadoEn: Date | string | null;
  duracionSegundos: number | null;
  cicloNumero?: number | null;
  estado?: string | null;
  pausadoEn?: Date | string | null;
  pausadoMotivo?: string | null;
  pausadoPorNombre?: string | null;
  programadoEnCiclo?: Date | string | null;
  alerta5hGeneradaEn?: Date | string | null;
  tecnicoId?: string | null;
  iniciadoPorUsuarioId?: string | null;
  iniciadoPorNombre?: string | null;
  tecnicoNombre?: string | null;
}

export interface CronometroAtencionView {
  estado: EstadoCronometroAtencion;
  cicloNumero: number;
  iniciadoEn: string | null;
  finalizadoEn: string | null;
  duracionSegundos: number;
  alerta: NivelAlertaAtencion;
  iniciadoPorNombre: string | null;
  tecnicoNombre: string | null;
  pausadoEn: string | null;
  pausadoMotivo: string | null;
  pausadoPorNombre: string | null;
  programadoEnCiclo: string | null;
  solicitudReprogramacion5hPendiente?: boolean;
  /** True cuando el ticket ya está EN_PROCESO pero no tiene registro TicketCronometroAtencion (solo detección, sin mutar). */
  sinCronometroEnProceso?: boolean;
}

/** Aplica a tickets de soporte de cliente en el flujo técnico (no infraestructura). */
export function ticketAdmiteCronometroAtencion(tipo: string | null | undefined): boolean {
  if (!tipo) return false;
  return tipo !== "INFRAESTRUCTURA";
}

/** Detecta un ticket ya EN_PROCESO sin registro de cronómetro de atención (solo lectura). */
export function detectarEnProcesoSinCronometro(
  ticket: { estado: string; tipo?: string | null },
  registro: RegistroCronometroAtencionLike | null | undefined
): boolean {
  if (ticket.tipo !== undefined && !ticketAdmiteCronometroAtencion(ticket.tipo)) {
    return false;
  }
  return ticket.estado === "EN_PROCESO" && (!registro || !registro.iniciadoEn);
}

export function toIsoOrNull(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function calcularDuracionAtencionSegundos(
  iniciadoEn: Date | string | null | undefined,
  finalizadoEn: Date | string | null | undefined,
  duracionGuardada?: number | null,
  ahoraMs: number = Date.now()
): number {
  if (!iniciadoEn) return 0;
  if (finalizadoEn != null && typeof duracionGuardada === "number" && duracionGuardada >= 0) {
    return Math.floor(duracionGuardada);
  }
  const iniMs = (iniciadoEn instanceof Date ? iniciadoEn : new Date(iniciadoEn)).getTime();
  if (Number.isNaN(iniMs)) return 0;
  const finMs = finalizadoEn
    ? (finalizadoEn instanceof Date ? finalizadoEn : new Date(finalizadoEn)).getTime()
    : ahoraMs;
  if (Number.isNaN(finMs)) return 0;
  return Math.max(0, Math.floor((finMs - iniMs) / 1000));
}

export function nivelAlertaAtencion(
  estado: EstadoCronometroAtencion,
  duracionSegundos: number
): NivelAlertaAtencion {
  if (estado !== "EN_ATENCION") return "NORMAL";
  if (duracionSegundos >= UMBRAL_ATENCION_CRITICA_SEG) return "CRITICA";
  if (duracionSegundos >= UMBRAL_ATENCION_PROLONGADA_SEG) return "PROLONGADA";
  return "NORMAL";
}

export function puedeIniciarNuevoCicloReprogramado(
  programadoEnCiclo: Date | string | null | undefined,
  ahoraMs: number = Date.now()
): boolean {
  if (!programadoEnCiclo) return true;
  const targetMs = (
    programadoEnCiclo instanceof Date ? programadoEnCiclo : new Date(programadoEnCiclo)
  ).getTime();
  if (Number.isNaN(targetMs)) return true;
  return ahoraMs >= targetMs;
}

/**
 * Evalúa si un ticket leído y sin atención efectiva cumplió el límite máximo de 5 horas (300 min).
 * Nunca aplica a tickets reprogramados, con fecha programada futura (`programadoEn > ahora`),
 * cerrados, finalizados o ya en atención efectiva (EN_PROCESO / orden iniciada).
 */
export function evaluarLimiteEspera5h(params: {
  tipo: string | null | undefined;
  estadoTicket: string;
  ordenIniciada: boolean;
  ordenFinalizada: boolean;
  programadoEn?: Date | string | null;
  cronometro: RegistroCronometroAtencionLike | null | undefined;
  ahoraMs?: number;
}): {
  aplica: boolean;
  minutosTranscurridos: number;
  duracionSegundos: number;
  cicloNumero: number;
} {
  const ahoraMs = params.ahoraMs ?? Date.now();
  const c = params.cronometro;
  const cicloNumero = c?.cicloNumero ?? 1;

  if (!ticketAdmiteCronometroAtencion(params.tipo)) {
    return { aplica: false, minutosTranscurridos: 0, duracionSegundos: 0, cicloNumero };
  }
  if (!c || !c.iniciadoEn) {
    return { aplica: false, minutosTranscurridos: 0, duracionSegundos: 0, cicloNumero };
  }
  if (
    c.finalizadoEn != null ||
    c.pausadoEn != null ||
    c.estado === ESTADO_CRON_DB_PAUSADO_REPROGRAMACION ||
    c.estado === ESTADO_CRON_DB_FINALIZADO
  ) {
    return { aplica: false, minutosTranscurridos: 0, duracionSegundos: 0, cicloNumero };
  }
  if (
    params.ordenIniciada ||
    params.ordenFinalizada ||
    params.estadoTicket === "EN_PROCESO" ||
    params.estadoTicket === "FINALIZADO" ||
    params.estadoTicket === "CERRADO" ||
    params.estadoTicket === "CANCELADO"
  ) {
    return { aplica: false, minutosTranscurridos: 0, duracionSegundos: 0, cicloNumero };
  }
  if (params.programadoEn != null) {
    const progMs = (
      params.programadoEn instanceof Date
        ? params.programadoEn
        : new Date(params.programadoEn)
    ).getTime();
    if (!Number.isNaN(progMs) && progMs > ahoraMs) {
      return { aplica: false, minutosTranscurridos: 0, duracionSegundos: 0, cicloNumero };
    }
  }

  const duracionSegundos = calcularDuracionAtencionSegundos(c.iniciadoEn, null, null, ahoraMs);
  const minutosTranscurridos = Math.floor(duracionSegundos / 60);
  return {
    aplica: duracionSegundos >= LIMITE_ESPERA_REPROGRAMACION_SEG,
    minutosTranscurridos,
    duracionSegundos,
    cicloNumero,
  };
}

export function derivarEstadoCronometroAtencion(
  registro: RegistroCronometroAtencionLike | null | undefined,
  ahoraMs: number = Date.now(),
  ticketEstado?: string | null
): CronometroAtencionView {
  if (!registro || !registro.iniciadoEn) {
    return {
      estado: "PENDIENTE_LECTURA",
      cicloNumero: 1,
      iniciadoEn: null,
      finalizadoEn: null,
      duracionSegundos: 0,
      alerta: "NORMAL",
      iniciadoPorNombre: null,
      tecnicoNombre: null,
      pausadoEn: null,
      pausadoMotivo: null,
      pausadoPorNombre: null,
      programadoEnCiclo: null,
      solicitudReprogramacion5hPendiente: false,
      sinCronometroEnProceso: ticketEstado === "EN_PROCESO",
    };
  }

  const cicloNumero = registro.cicloNumero ?? 1;

  if (registro.finalizadoEn || registro.estado === ESTADO_CRON_DB_FINALIZADO) {
    const duracionSegundos = calcularDuracionAtencionSegundos(
      registro.iniciadoEn,
      registro.finalizadoEn ?? registro.pausadoEn,
      registro.duracionSegundos,
      ahoraMs
    );
    return {
      estado: "INFORME_REGISTRADO",
      cicloNumero,
      iniciadoEn: toIsoOrNull(registro.iniciadoEn),
      finalizadoEn: toIsoOrNull(registro.finalizadoEn),
      duracionSegundos,
      alerta: "NORMAL",
      iniciadoPorNombre: registro.iniciadoPorNombre ?? null,
      tecnicoNombre: registro.tecnicoNombre ?? null,
      pausadoEn: toIsoOrNull(registro.pausadoEn),
      pausadoMotivo: registro.pausadoMotivo ?? null,
      pausadoPorNombre: registro.pausadoPorNombre ?? null,
      programadoEnCiclo: toIsoOrNull(registro.programadoEnCiclo),
      solicitudReprogramacion5hPendiente: false,
      sinCronometroEnProceso: false,
    };
  }

  if (registro.estado === ESTADO_CRON_DB_PAUSADO_REPROGRAMACION || registro.pausadoEn) {
    const duracionCongelada =
      typeof registro.duracionSegundos === "number" && registro.duracionSegundos >= 0
        ? Math.floor(registro.duracionSegundos)
        : calcularDuracionAtencionSegundos(
            registro.iniciadoEn,
            registro.pausadoEn,
            null,
            ahoraMs
          );
    return {
      estado: "REPROGRAMADO",
      cicloNumero,
      iniciadoEn: toIsoOrNull(registro.iniciadoEn),
      finalizadoEn: null,
      duracionSegundos: duracionCongelada,
      alerta: "NORMAL",
      iniciadoPorNombre: registro.iniciadoPorNombre ?? null,
      tecnicoNombre: registro.tecnicoNombre ?? null,
      pausadoEn: toIsoOrNull(registro.pausadoEn),
      pausadoMotivo: registro.pausadoMotivo ?? null,
      pausadoPorNombre: registro.pausadoPorNombre ?? null,
      programadoEnCiclo: toIsoOrNull(registro.programadoEnCiclo),
      solicitudReprogramacion5hPendiente: false,
      sinCronometroEnProceso: false,
    };
  }

  const duracionSegundos = calcularDuracionAtencionSegundos(
    registro.iniciadoEn,
    null,
    null,
    ahoraMs
  );

  return {
    estado: "EN_ATENCION",
    cicloNumero,
    iniciadoEn: toIsoOrNull(registro.iniciadoEn),
    finalizadoEn: null,
    duracionSegundos,
    alerta: nivelAlertaAtencion("EN_ATENCION", duracionSegundos),
    iniciadoPorNombre: registro.iniciadoPorNombre ?? null,
    tecnicoNombre: registro.tecnicoNombre ?? null,
    pausadoEn: null,
    pausadoMotivo: null,
    pausadoPorNombre: null,
    programadoEnCiclo: toIsoOrNull(registro.programadoEnCiclo),
    solicitudReprogramacion5hPendiente: Boolean(registro.alerta5hGeneradaEn),
    sinCronometroEnProceso: false,
  };
}

/** Formato HH:MM:SS (siempre con 2 dígitos por componente; soporta >= 100h). */
export function formatHHMMSS(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export const ESTADO_CRONOMETRO_ATENCION_LABELS: Record<EstadoCronometroAtencion, string> = {
  PENDIENTE_LECTURA: "Pendiente de lectura",
  EN_ATENCION: "En atención",
  REPROGRAMADO: "Reprogramado",
  INFORME_REGISTRADO: "Informe registrado",
};
