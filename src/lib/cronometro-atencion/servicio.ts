import { prisma } from "@/lib/prisma";
import { tecnicoAsignadoAlTicket } from "@/lib/ticket-tecnicos";
import { notificarSupervisorSolicitudReprogramacion5h } from "@/lib/notificaciones-revision";
import {
  calcularDuracionAtencionSegundos,
  derivarEstadoCronometroAtencion,
  ESTADO_CRON_DB_ACTIVO,
  ESTADO_CRON_DB_FINALIZADO,
  ESTADO_CRON_DB_PAUSADO_REPROGRAMACION,
  evaluarLimiteEspera5h,
  LIMITE_ESPERA_REPROGRAMACION_SEG,
  puedeIniciarNuevoCicloReprogramado,
  ticketAdmiteCronometroAtencion,
  type CronometroAtencionView,
} from "./estado";

export const ACCION_EVENTO_CRONOMETRO_PAUSADO_REPROGRAMACION =
  "CRONOMETRO_ATENCION_PAUSADO_REPROGRAMACION" as const;
export const ACCION_EVENTO_CRONOMETRO_NUEVO_CICLO =
  "LECTURA_ATENCION_NUEVO_CICLO" as const;
export const ACCION_EVENTO_SOLICITUD_REPROGRAMACION_5H_AUTO =
  "SOLICITUD_REPROGRAMACION_5H_AUTO" as const;
export const ACCION_EVENTO_REGULARIZACION_HISTORICA =
  "CRONOMETRO_ATENCION_REGULARIZADO_HISTORICO" as const;

export interface TicketAuthInput {
  id: string;
  tipo: string;
  estado: string;
  tecnicoId: string | null;
  tecnicos?: { tecnicoId: string }[];
}

export interface SessionAuthInput {
  id: string;
  rol?: string;
  tecnicoId?: string | null;
}

export type AutorizacionResultado =
  | { ok: true; tecnicoId: string }
  | { ok: false; status: 401 | 403 | 400 | 409; error: string };

const ESTADOS_TERMINALES = new Set(["CERRADO", "FINALIZADO", "CANCELADO"]);

/**
 * Valida que el usuario sea un técnico autenticado y asignado a ese ticket de soporte.
 * Impide que un usuario no autorizado inicie el cronómetro de otro técnico.
 */
export function autorizarInicioLectura(
  ticket: TicketAuthInput | null | undefined,
  session: SessionAuthInput | null | undefined
): AutorizacionResultado {
  if (!session?.id || !session.tecnicoId) {
    return {
      ok: false,
      status: 401,
      error: "Solo un técnico autenticado puede iniciar la lectura de atención",
    };
  }
  if (!ticket) {
    return { ok: false, status: 403, error: "No autorizado para este ticket" };
  }
  if (!ticketAdmiteCronometroAtencion(ticket.tipo)) {
    return {
      ok: false,
      status: 400,
      error: "El cronómetro de lectura aplica solo a tickets de soporte al cliente",
    };
  }
  if (!tecnicoAsignadoAlTicket(ticket, session.tecnicoId)) {
    return {
      ok: false,
      status: 403,
      error: "No está autorizado para iniciar el cronómetro de otro técnico",
    };
  }
  if (ESTADOS_TERMINALES.has(ticket.estado)) {
    return {
      ok: false,
      status: 409,
      error: "El ticket ya se encuentra finalizado o cerrado",
    };
  }
  return { ok: true, tecnicoId: session.tecnicoId };
}

export interface CronometroAtencionRowLike {
  id: string;
  ticketId: string;
  cicloNumero?: number;
  estado?: string;
  tecnicoId: string;
  iniciadoPorUsuarioId: string;
  iniciadoEn: Date;
  finalizadoEn: Date | null;
  finalizadoPorUsuarioId: string | null;
  finalizadoPorTecnicoId: string | null;
  duracionSegundos: number | null;
  pausadoEn?: Date | null;
  pausadoPorUsuarioId?: string | null;
  pausadoMotivo?: string | null;
  programadoEnCiclo?: Date | null;
  alerta5hGeneradaEn?: Date | null;
}

export interface CronometroAtencionDbLike {
  $transaction?: <T>(fn: (tx: CronometroAtencionDbLike) => Promise<T>) => Promise<T>;
  ticketCronometroAtencion: {
    findUnique: (args: { where: { ticketId: string } }) => Promise<CronometroAtencionRowLike | null>;
    create: (args: {
      data: {
        ticketId: string;
        cicloNumero?: number;
        estado?: string;
        tecnicoId: string;
        iniciadoPorUsuarioId: string;
        iniciadoEn: Date;
        programadoEnCiclo?: Date | null;
      };
    }) => Promise<CronometroAtencionRowLike>;
    updateMany: (args: {
      where: {
        ticketId: string;
        finalizadoEn?: null;
        estado?: string;
        cicloNumero?: number;
        alerta5hGeneradaEn?: null;
      };
      data: Record<string, unknown>;
    }) => Promise<{ count: number }>;
  };
  ticketCronometroAtencionCiclo?: {
    create: (args: {
      data: {
        ticketId: string;
        cicloNumero: number;
        tecnicoId: string;
        iniciadoPorUsuarioId: string;
        iniciadoEn: Date;
        finalizadoEn: Date;
        duracionSegundos: number;
        motivoCierre: string;
        reprogramadoPorUsuarioId?: string | null;
        reprogramadoMotivo?: string | null;
        programadoEnAnterior?: Date | null;
        programadoEnNuevo?: Date | null;
      };
    }) => Promise<unknown>;
  };
  solicitudReprogramacionAtencion?: {
    create: (args: {
      data: {
        ticketId: string;
        cicloNumero: number;
        tecnicoId: string | null;
        estado: string;
        minutosTranscurridos: number;
        iniciadoEn: Date;
        generadaEn: Date;
        observacion?: string | null;
      };
    }) => Promise<{
      id: string;
      ticketId: string;
      cicloNumero: number;
      tecnicoId: string | null;
      estado: string;
      minutosTranscurridos: number;
      iniciadoEn: Date;
      generadaEn: Date;
    }>;
    updateMany: (args: {
      where: { ticketId: string; estado: string };
      data: {
        estado: string;
        resueltaEn: Date;
        resueltaPorUsuarioId?: string | null;
        observacion?: string | null;
      };
    }) => Promise<{ count: number }>;
  };
  eventoTicket?: {
    create: (args: {
      data: {
        ticketId: string;
        usuarioId: string;
        accion: string;
        metadata?: string;
      };
    }) => Promise<unknown>;
  };
}

function esErrorUnicidadPrisma(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "P2002";
}

export type OrigenInicioLecturaAtencion =
  | "lectura_ticket"
  | "inicio_en_proceso"
  | "manual_tecnico"
  | "recuperacion_en_proceso";

/**
 * Inicia el cronómetro de lectura y atención de forma idempotente y segura ante concurrencia.
 * - Si no existe registro: crea el ciclo #1 (protegido contra P2002).
 * - Si el registro está PAUSADO_REPROGRAMACION:
 *   - Mientras no llegue `programadoEnCiclo`, se mantiene en REPROGRAMADO (no suma tiempo ni reactiva).
 *   - Cuando llega la nueva fecha (`ahora >= programadoEnCiclo`), inicia un nuevo ciclo independiente
 *     (`cicloNumero + 1`, `iniciadoEn = ahora`, `duracionSegundos = null`), sin sumar horas previas.
 */
export async function iniciarLecturaAtencion(params: {
  ticketId: string;
  tecnicoId: string;
  usuarioId: string;
  origen?: OrigenInicioLecturaAtencion;
  programadoEn?: Date | null;
  ahora?: Date;
  db?: CronometroAtencionDbLike;
}): Promise<{
  creado: boolean;
  yaIniciado: boolean;
  nuevoCicloIniciado?: boolean;
  cronometro: CronometroAtencionView;
}> {
  const db = params.db ?? (prisma as unknown as CronometroAtencionDbLike);
  const ahora = params.ahora ?? new Date();

  const existente = await db.ticketCronometroAtencion.findUnique({
    where: { ticketId: params.ticketId },
  });

  if (existente) {
    const estaPausado =
      !existente.finalizadoEn &&
      (existente.estado === ESTADO_CRON_DB_PAUSADO_REPROGRAMACION || Boolean(existente.pausadoEn));

    if (estaPausado) {
      const fechaHabilitacion = existente.programadoEnCiclo ?? params.programadoEn ?? null;
      const esInicioAtencionEfectiva = params.origen === "inicio_en_proceso";
      if (
        !esInicioAtencionEfectiva &&
        !puedeIniciarNuevoCicloReprogramado(fechaHabilitacion, ahora.getTime())
      ) {
        return {
          creado: false,
          yaIniciado: true,
          nuevoCicloIniciado: false,
          cronometro: derivarEstadoCronometroAtencion(existente, ahora.getTime()),
        };
      }

      const cicloActual = existente.cicloNumero ?? 1;
      const nuevoCiclo = cicloActual + 1;
      const upd = await db.ticketCronometroAtencion.updateMany({
        where: {
          ticketId: params.ticketId,
          estado: ESTADO_CRON_DB_PAUSADO_REPROGRAMACION,
          cicloNumero: cicloActual,
          finalizadoEn: null,
        },
        data: {
          cicloNumero: nuevoCiclo,
          estado: ESTADO_CRON_DB_ACTIVO,
          tecnicoId: params.tecnicoId,
          iniciadoPorUsuarioId: params.usuarioId,
          iniciadoEn: ahora,
          duracionSegundos: null,
          pausadoEn: null,
          pausadoPorUsuarioId: null,
          pausadoMotivo: null,
          alerta5hGeneradaEn: null,
          programadoEnCiclo: fechaHabilitacion,
        },
      });

      const actualizado = await db.ticketCronometroAtencion.findUnique({
        where: { ticketId: params.ticketId },
      });

      if (upd.count > 0 && db.eventoTicket) {
        await db.eventoTicket.create({
          data: {
            ticketId: params.ticketId,
            usuarioId: params.usuarioId,
            accion: ACCION_EVENTO_CRONOMETRO_NUEVO_CICLO,
            metadata: JSON.stringify({
              cicloNumero: nuevoCiclo,
              tecnicoId: params.tecnicoId,
              iniciadoEn: ahora.toISOString(),
              programadoEnCiclo: fechaHabilitacion?.toISOString() ?? null,
              origen: params.origen ?? "manual_tecnico",
            }),
          },
        });
      }

      return {
        creado: upd.count > 0,
        yaIniciado: upd.count === 0,
        nuevoCicloIniciado: upd.count > 0,
        cronometro: derivarEstadoCronometroAtencion(actualizado ?? existente, ahora.getTime()),
      };
    }

    return {
      creado: false,
      yaIniciado: true,
      nuevoCicloIniciado: false,
      cronometro: derivarEstadoCronometroAtencion(existente, ahora.getTime()),
    };
  }

  try {
    const creado = await db.ticketCronometroAtencion.create({
      data: {
        ticketId: params.ticketId,
        cicloNumero: 1,
        estado: ESTADO_CRON_DB_ACTIVO,
        tecnicoId: params.tecnicoId,
        iniciadoPorUsuarioId: params.usuarioId,
        iniciadoEn: ahora,
        programadoEnCiclo: params.programadoEn ?? null,
      },
    });
    if (db.eventoTicket) {
      await db.eventoTicket.create({
        data: {
          ticketId: params.ticketId,
          usuarioId: params.usuarioId,
          accion: "LECTURA_ATENCION_INICIADA",
          metadata: JSON.stringify({
            cicloNumero: 1,
            tecnicoId: params.tecnicoId,
            iniciadoEn: ahora.toISOString(),
            origen: params.origen ?? "manual_tecnico",
          }),
        },
      });
    }
    return {
      creado: true,
      yaIniciado: false,
      nuevoCicloIniciado: false,
      cronometro: derivarEstadoCronometroAtencion(creado, ahora.getTime()),
    };
  } catch (err) {
    if (esErrorUnicidadPrisma(err)) {
      const concurrente = await db.ticketCronometroAtencion.findUnique({
        where: { ticketId: params.ticketId },
      });
      if (concurrente) {
        return {
          creado: false,
          yaIniciado: true,
          nuevoCicloIniciado: false,
          cronometro: derivarEstadoCronometroAtencion(concurrente, ahora.getTime()),
        };
      }
    }
    throw err;
  }
}

/**
 * Detiene inmediatamente el reloj de atención al reprogramar un ticket (PATCH /api/tickets/[id]
 * o resolverNovedadTicket con accion REPROGRAMAR).
 * - Congela la duración acumulada del ciclo actual y la archiva en TicketCronometroAtencionCiclo.
 * - Pasa el registro a estado PAUSADO_REPROGRAMACION (elimina ATENCIÓN PROLONGADA).
 * - Resuelve solicitudes automáticas de 5h pendientes del ticket.
 * - Registra evento de auditoría con fecha, usuario y motivo.
 */
export async function pausarCronometroPorReprogramacionEnTx(
  tx: CronometroAtencionDbLike,
  params: {
    ticketId: string;
    usuarioId: string;
    motivo?: string | null;
    programadoEnAnterior: Date | null;
    programadoEnNuevo: Date | null;
    ahora?: Date;
  }
): Promise<{
  pausado: boolean;
  cicloArchivado: number | null;
  duracionSegundos: number | null;
}> {
  const ahora = params.ahora ?? new Date();
  const motivoLimpio =
    (params.motivo ?? "").trim().slice(0, 500) || "Reprogramación de fecha de atención";

  const actual = await tx.ticketCronometroAtencion.findUnique({
    where: { ticketId: params.ticketId },
  });

  if (tx.solicitudReprogramacionAtencion) {
    await tx.solicitudReprogramacionAtencion.updateMany({
      where: { ticketId: params.ticketId, estado: "PENDIENTE" },
      data: {
        estado: "RESUELTA",
        resueltaEn: ahora,
        resueltaPorUsuarioId: params.usuarioId,
        observacion: motivoLimpio,
      },
    });
  }

  if (!actual || actual.finalizadoEn != null) {
    return { pausado: false, cicloArchivado: null, duracionSegundos: null };
  }

  const cicloActual = actual.cicloNumero ?? 1;

  // Si ya estaba pausado por una reprogramación previa, solo actualizar la nueva fecha/motivo sin acumular tiempo
  if (actual.estado === ESTADO_CRON_DB_PAUSADO_REPROGRAMACION || actual.pausadoEn) {
    await tx.ticketCronometroAtencion.updateMany({
      where: {
        ticketId: params.ticketId,
        estado: ESTADO_CRON_DB_PAUSADO_REPROGRAMACION,
        finalizadoEn: null,
      },
      data: {
        pausadoEn: ahora,
        pausadoPorUsuarioId: params.usuarioId,
        pausadoMotivo: motivoLimpio,
        programadoEnCiclo: params.programadoEnNuevo,
      },
    });
    if (tx.eventoTicket) {
      await tx.eventoTicket.create({
        data: {
          ticketId: params.ticketId,
          usuarioId: params.usuarioId,
          accion: ACCION_EVENTO_CRONOMETRO_PAUSADO_REPROGRAMACION,
          metadata: JSON.stringify({
            cicloNumero: cicloActual,
            duracionSegundos: actual.duracionSegundos ?? 0,
            pausadoEn: ahora.toISOString(),
            reprogramadoPorUsuarioId: params.usuarioId,
            motivo: motivoLimpio,
            programadoEnAnterior: params.programadoEnAnterior?.toISOString() ?? null,
            programadoEnNuevo: params.programadoEnNuevo?.toISOString() ?? null,
            actualizacionFechaSobrePausa: true,
          }),
        },
      });
    }
    return {
      pausado: true,
      cicloArchivado: null,
      duracionSegundos: actual.duracionSegundos ?? 0,
    };
  }

  const duracionSegundos = calcularDuracionAtencionSegundos(
    actual.iniciadoEn,
    ahora,
    null,
    ahora.getTime()
  );

  const upd = await tx.ticketCronometroAtencion.updateMany({
    where: {
      ticketId: params.ticketId,
      estado: ESTADO_CRON_DB_ACTIVO,
      cicloNumero: cicloActual,
      finalizadoEn: null,
    },
    data: {
      estado: ESTADO_CRON_DB_PAUSADO_REPROGRAMACION,
      duracionSegundos,
      pausadoEn: ahora,
      pausadoPorUsuarioId: params.usuarioId,
      pausadoMotivo: motivoLimpio,
      programadoEnCiclo: params.programadoEnNuevo,
    },
  });

  if (upd.count === 0) {
    return { pausado: false, cicloArchivado: null, duracionSegundos: null };
  }

  if (tx.ticketCronometroAtencionCiclo) {
    await tx.ticketCronometroAtencionCiclo.create({
      data: {
        ticketId: params.ticketId,
        cicloNumero: cicloActual,
        tecnicoId: actual.tecnicoId,
        iniciadoPorUsuarioId: actual.iniciadoPorUsuarioId,
        iniciadoEn: actual.iniciadoEn,
        finalizadoEn: ahora,
        duracionSegundos,
        motivoCierre: "REPROGRAMACION",
        reprogramadoPorUsuarioId: params.usuarioId,
        reprogramadoMotivo: motivoLimpio,
        programadoEnAnterior: params.programadoEnAnterior,
        programadoEnNuevo: params.programadoEnNuevo,
      },
    });
  }

  if (tx.eventoTicket) {
    await tx.eventoTicket.create({
      data: {
        ticketId: params.ticketId,
        usuarioId: params.usuarioId,
        accion: ACCION_EVENTO_CRONOMETRO_PAUSADO_REPROGRAMACION,
        metadata: JSON.stringify({
          cicloNumero: cicloActual,
          duracionSegundos,
          pausadoEn: ahora.toISOString(),
          reprogramadoPorUsuarioId: params.usuarioId,
          motivo: motivoLimpio,
          programadoEnAnterior: params.programadoEnAnterior?.toISOString() ?? null,
          programadoEnNuevo: params.programadoEnNuevo?.toISOString() ?? null,
        }),
      },
    });
  }

  return {
    pausado: true,
    cicloArchivado: cicloActual,
    duracionSegundos,
  };
}

/**
 * Sincroniza el inicio del cronómetro de lectura y atención al marcar LEIDO (apertura de orden).
 * Solo actúa si el ticket admite cronómetro de atención y está en PENDIENTE o LEIDO.
 * No altera automáticamente tickets que ya estaban EN_PROCESO sin cronómetro.
 */
export async function sincronizarCronometroEnLectura(params: {
  ticket: { id: string; tipo: string; estado: string; programadoEn?: Date | null };
  tecnicoId: string;
  usuarioId: string;
  ahora?: Date;
  db?: CronometroAtencionDbLike;
}): Promise<{
  ejecutado: boolean;
  creado: boolean;
  yaIniciado: boolean;
  cronometro: CronometroAtencionView | null;
}> {
  if (!ticketAdmiteCronometroAtencion(params.ticket.tipo)) {
    return { ejecutado: false, creado: false, yaIniciado: false, cronometro: null };
  }
  if (params.ticket.estado !== "PENDIENTE" && params.ticket.estado !== "LEIDO") {
    return { ejecutado: false, creado: false, yaIniciado: false, cronometro: null };
  }
  const res = await iniciarLecturaAtencion({
    ticketId: params.ticket.id,
    tecnicoId: params.tecnicoId,
    usuarioId: params.usuarioId,
    origen: "lectura_ticket",
    programadoEn: params.ticket.programadoEn ?? null,
    ahora: params.ahora,
    db: params.db,
  });
  return {
    ejecutado: true,
    creado: res.creado,
    yaIniciado: res.yaIniciado,
    cronometro: res.cronometro,
  };
}

/**
 * Asegura que el cronómetro de atención esté iniciado al pasar el ticket a EN_PROCESO
 * (por ejemplo si el técnico pulsó Iniciar trabajo directamente). Idempotente.
 */
export async function sincronizarCronometroEnProceso(params: {
  ticket: { id: string; tipo: string; estadoAnterior: string; programadoEn?: Date | null };
  cronometroTrabajoYaIniciado?: boolean;
  tecnicoId: string;
  usuarioId: string;
  ahora?: Date;
  db?: CronometroAtencionDbLike;
}): Promise<{
  ejecutado: boolean;
  creado: boolean;
  yaIniciado: boolean;
  cronometro: CronometroAtencionView | null;
}> {
  if (!ticketAdmiteCronometroAtencion(params.ticket.tipo)) {
    return { ejecutado: false, creado: false, yaIniciado: false, cronometro: null };
  }
  const transicionAEnProceso =
    params.ticket.estadoAnterior === "PENDIENTE" ||
    params.ticket.estadoAnterior === "LEIDO" ||
    params.cronometroTrabajoYaIniciado === false;
  if (!transicionAEnProceso) {
    return { ejecutado: false, creado: false, yaIniciado: false, cronometro: null };
  }
  const res = await iniciarLecturaAtencion({
    ticketId: params.ticket.id,
    tecnicoId: params.tecnicoId,
    usuarioId: params.usuarioId,
    origen: "inicio_en_proceso",
    programadoEn: params.ticket.programadoEn ?? null,
    ahora: params.ahora,
    db: params.db,
  });
  return {
    ejecutado: true,
    creado: res.creado,
    yaIniciado: res.yaIniciado,
    cronometro: res.cronometro,
  };
}

/**
 * Detiene el cronómetro de lectura y atención DENTRO de la transacción de guardado del informe.
 * Si el guardado del informe falla antes o dentro de la transacción, el cronómetro permanece activo.
 */
export async function detenerCronometroAtencionEnTx(
  tx: CronometroAtencionDbLike,
  params: {
    ticketId: string;
    usuarioId: string;
    tecnicoId: string;
    ahora?: Date;
  }
): Promise<{ detenido: boolean; duracionSegundos: number | null }> {
  const ahora = params.ahora ?? new Date();
  const actual = await tx.ticketCronometroAtencion.findUnique({
    where: { ticketId: params.ticketId },
  });

  if (tx.solicitudReprogramacionAtencion) {
    await tx.solicitudReprogramacionAtencion.updateMany({
      where: { ticketId: params.ticketId, estado: "PENDIENTE" },
      data: {
        estado: "RESUELTA",
        resueltaEn: ahora,
        resueltaPorUsuarioId: params.usuarioId,
        observacion: "Atención finalizada con informe técnico",
      },
    });
  }

  if (!actual || actual.finalizadoEn != null) {
    return {
      detenido: false,
      duracionSegundos: actual?.duracionSegundos ?? null,
    };
  }

  const duracionSegundos =
    actual.estado === ESTADO_CRON_DB_PAUSADO_REPROGRAMACION &&
    typeof actual.duracionSegundos === "number"
      ? actual.duracionSegundos
      : calcularDuracionAtencionSegundos(actual.iniciadoEn, ahora, null, ahora.getTime());

  const upd = await tx.ticketCronometroAtencion.updateMany({
    where: { ticketId: params.ticketId, finalizadoEn: null },
    data: {
      estado: ESTADO_CRON_DB_FINALIZADO,
      finalizadoEn: ahora,
      duracionSegundos,
      finalizadoPorUsuarioId: params.usuarioId,
      finalizadoPorTecnicoId: params.tecnicoId,
    },
  });

  if (upd.count > 0 && tx.ticketCronometroAtencionCiclo) {
    await tx.ticketCronometroAtencionCiclo.create({
      data: {
        ticketId: params.ticketId,
        cicloNumero: actual.cicloNumero ?? 1,
        tecnicoId: actual.tecnicoId,
        iniciadoPorUsuarioId: actual.iniciadoPorUsuarioId,
        iniciadoEn: actual.iniciadoEn,
        finalizadoEn: ahora,
        duracionSegundos,
        motivoCierre: "INFORME_REGISTRADO",
      },
    });
  }

  return {
    detenido: upd.count > 0,
    duracionSegundos,
  };
}

export interface TicketEvaluacion5hInput {
  id: string;
  codigo: string;
  tipo: string;
  estado: string;
  tecnicoId: string | null;
  tecnicoNombre: string;
  ordenIniciada: boolean;
  ordenFinalizada: boolean;
  programadoEn?: Date | string | null;
  cronometro: CronometroAtencionRowLike | null;
}

/**
 * Genera de forma idempotente (protegida por índice único [ticketId, cicloNumero] + P2002)
 * una SolicitudReprogramacionAtencion cuando se cumplen 300 minutos (5h) sin atención efectiva.
 * - NO cambia `programadoEn`.
 * - NO cierra el ticket.
 * - Excluye tickets con `programadoEn > ahora` sin modificar su cronómetro ni emitir alertas.
 * - Registra evento de auditoría `SOLICITUD_REPROGRAMACION_5H_AUTO` y notifica al supervisor.
 */
export async function generarSolicitudReprogramacion5hSiAplica(params: {
  ticket: TicketEvaluacion5hInput;
  actorUsuarioId: string;
  ahora?: Date;
  db?: CronometroAtencionDbLike;
  notificar?: typeof notificarSupervisorSolicitudReprogramacion5h;
}): Promise<{
  creada: boolean;
  yaExistia: boolean;
  minutosTranscurridos: number;
  cicloNumero: number;
}> {
  const ahora = params.ahora ?? new Date();
  const db = params.db ?? (prisma as unknown as CronometroAtencionDbLike);
  const notificar = params.notificar ?? notificarSupervisorSolicitudReprogramacion5h;

  const evalRes = evaluarLimiteEspera5h({
    tipo: params.ticket.tipo,
    estadoTicket: params.ticket.estado,
    ordenIniciada: params.ticket.ordenIniciada,
    ordenFinalizada: params.ticket.ordenFinalizada,
    programadoEn: params.ticket.programadoEn ?? null,
    cronometro: params.ticket.cronometro,
    ahoraMs: ahora.getTime(),
  });

  if (!evalRes.aplica || !params.ticket.cronometro) {
    return {
      creada: false,
      yaExistia: false,
      minutosTranscurridos: evalRes.minutosTranscurridos,
      cicloNumero: evalRes.cicloNumero,
    };
  }

  if (params.ticket.cronometro.alerta5hGeneradaEn) {
    return {
      creada: false,
      yaExistia: true,
      minutosTranscurridos: evalRes.minutosTranscurridos,
      cicloNumero: evalRes.cicloNumero,
    };
  }

  // Ejecuta bloqueo optimista + creación de solicitud + evento de auditoría en UNA sola transacción atómica.
  // Si falla cualquiera de los pasos, se revierte todo (alerta5hGeneradaEn vuelve a null) para permitir reintento.
  const runInTx = async (tx: CronometroAtencionDbLike) => {
    const freshCron = await tx.ticketCronometroAtencion.findUnique({
      where: { ticketId: params.ticket.id },
    });
    if (
      !freshCron ||
      freshCron.finalizadoEn != null ||
      freshCron.pausadoEn != null ||
      freshCron.estado === ESTADO_CRON_DB_PAUSADO_REPROGRAMACION ||
      freshCron.estado === ESTADO_CRON_DB_FINALIZADO ||
      freshCron.alerta5hGeneradaEn != null ||
      (freshCron.cicloNumero ?? 1) !== evalRes.cicloNumero
    ) {
      return {
        creada: false as const,
        yaExistia: Boolean(freshCron?.alerta5hGeneradaEn),
      };
    }

    const lockCron = await tx.ticketCronometroAtencion.updateMany({
      where: {
        ticketId: params.ticket.id,
        estado: ESTADO_CRON_DB_ACTIVO,
        cicloNumero: evalRes.cicloNumero,
        finalizadoEn: null,
        alerta5hGeneradaEn: null,
      },
      data: { alerta5hGeneradaEn: ahora },
    });

    if (lockCron.count === 0) {
      return { creada: false as const, yaExistia: true as const };
    }

    if (tx.solicitudReprogramacionAtencion) {
      await tx.solicitudReprogramacionAtencion.create({
        data: {
          ticketId: params.ticket.id,
          cicloNumero: evalRes.cicloNumero,
          tecnicoId: freshCron.tecnicoId ?? params.ticket.tecnicoId,
          estado: "PENDIENTE",
          minutosTranscurridos: evalRes.minutosTranscurridos,
          iniciadoEn: freshCron.iniciadoEn,
          generadaEn: ahora,
          observacion: `Superó el límite máximo de espera (${LIMITE_ESPERA_REPROGRAMACION_SEG / 60} min) sin atención efectiva.`,
        },
      });
    }

    if (tx.eventoTicket) {
      await tx.eventoTicket.create({
        data: {
          ticketId: params.ticket.id,
          usuarioId: params.actorUsuarioId,
          accion: ACCION_EVENTO_SOLICITUD_REPROGRAMACION_5H_AUTO,
          metadata: JSON.stringify({
            cicloNumero: evalRes.cicloNumero,
            tecnicoId: freshCron.tecnicoId ?? params.ticket.tecnicoId,
            tecnicoNombre: params.ticket.tecnicoNombre,
            minutosTranscurridos: evalRes.minutosTranscurridos,
            iniciadoEn: freshCron.iniciadoEn.toISOString(),
            generadaEn: ahora.toISOString(),
          }),
        },
      });
    }

    return { creada: true as const, yaExistia: false as const };
  };

  let txRes: { creada: boolean; yaExistia: boolean };
  try {
    txRes = db.$transaction ? await db.$transaction(runInTx) : await runInTx(db);
  } catch (err) {
    if (esErrorUnicidadPrisma(err)) {
      return {
        creada: false,
        yaExistia: true,
        minutosTranscurridos: evalRes.minutosTranscurridos,
        cicloNumero: evalRes.cicloNumero,
      };
    }
    throw err;
  }

  // Notificación al supervisor ÚNICAMENTE después de confirmar el commit exitoso
  if (txRes.creada) {
    await notificar({
      codigo: params.ticket.codigo,
      tecnicoNombre: params.ticket.tecnicoNombre,
      minutosTranscurridos: evalRes.minutosTranscurridos,
      cicloNumero: evalRes.cicloNumero,
    });
  }

  return {
    creada: txRes.creada,
    yaExistia: txRes.yaExistia,
    minutosTranscurridos: evalRes.minutosTranscurridos,
    cicloNumero: evalRes.cicloNumero,
  };
}

export type CandidatoEvaluacion5hRow = CronometroAtencionRowLike & {
  tecnico?: { usuario?: { nombre?: string | null } | null } | null;
  ticket: {
    id: string;
    codigo: string;
    tipo: string;
    estado: string;
    tecnicoId: string | null;
    programadoEn: Date | null;
    orden?: { iniciadoEn: Date | null; finalizadoEn: Date | null } | null;
  };
};

/**
 * Escanea tickets leídos con cronómetro ACTIVO >= 300 minutos sin atención efectiva
 * y genera solicitudes automáticas de reprogramación de forma idempotente.
 * Excluye por consulta y validación en servidor todo ticket con `programadoEn > ahora`.
 */
export async function evaluarSolicitudesReprogramacion5h(params?: {
  ahora?: Date;
  actorUsuarioId?: string;
  db?: CronometroAtencionDbLike;
  notificar?: typeof notificarSupervisorSolicitudReprogramacion5h;
  findCandidatos?: (args: {
    where: Record<string, unknown>;
    orderBy: { iniciadoEn: "asc" };
    take: number;
  }) => Promise<CandidatoEvaluacion5hRow[]>;
}): Promise<{ evaluados: number; creadas: number }> {
  const ahora = params?.ahora ?? new Date();
  const corte = new Date(ahora.getTime() - LIMITE_ESPERA_REPROGRAMACION_SEG * 1000);

  const where = {
    estado: ESTADO_CRON_DB_ACTIVO,
    finalizadoEn: null,
    pausadoEn: null,
    alerta5hGeneradaEn: null,
    iniciadoEn: { lte: corte },
    ticket: {
      estado: { in: ["PENDIENTE", "LEIDO"] as ("PENDIENTE" | "LEIDO")[] },
      tipo: { not: "INFRAESTRUCTURA" as const },
      OR: [{ programadoEn: null }, { programadoEn: { lte: ahora } }],
    },
  };

  const candidatos: CandidatoEvaluacion5hRow[] = params?.findCandidatos
    ? await params.findCandidatos({
        where,
        orderBy: { iniciadoEn: "asc" },
        take: 50,
      })
    : ((await prisma.ticketCronometroAtencion.findMany({
        where,
        include: {
          tecnico: { include: { usuario: { select: { nombre: true } } } },
          ticket: {
            select: {
              id: true,
              codigo: true,
              tipo: true,
              estado: true,
              tecnicoId: true,
              programadoEn: true,
              orden: { select: { iniciadoEn: true, finalizadoEn: true } },
            },
          },
        },
        orderBy: { iniciadoEn: "asc" },
        take: 50,
      })) as unknown as CandidatoEvaluacion5hRow[]);

  let creadas = 0;
  for (const row of candidatos) {
    const res = await generarSolicitudReprogramacion5hSiAplica({
      ticket: {
        id: row.ticket.id,
        codigo: row.ticket.codigo,
        tipo: row.ticket.tipo,
        estado: row.ticket.estado,
        tecnicoId: row.ticket.tecnicoId,
        tecnicoNombre: row.tecnico?.usuario?.nombre ?? "Sin técnico",
        ordenIniciada: Boolean(row.ticket.orden?.iniciadoEn),
        ordenFinalizada: Boolean(row.ticket.orden?.finalizadoEn),
        programadoEn: row.ticket.programadoEn ?? null,
        cronometro: row,
      },
      actorUsuarioId: params?.actorUsuarioId ?? row.iniciadoPorUsuarioId,
      ahora,
      db: params?.db,
      notificar: params?.notificar,
    });
    if (res.creada) creadas++;
  }

  return { evaluados: candidatos.length, creadas };
}

/**
 * Valida permisos para la regularización histórica de un cronómetro activo en un ticket
 * que ya había sido reprogramado a fecha futura antes del despliegue (ej. ST-1421).
 * Restringido estrictamente a SUPERVISOR o ADMIN.
 */
export function autorizarRegularizacionHistorica(
  session: { id?: string | null; rol?: string | null; nombre?: string | null } | null | undefined
): { ok: true; usuarioId: string; usuarioNombre: string } | { ok: false; status: 401 | 403; error: string } {
  if (!session?.id) {
    return { ok: false, status: 401, error: "No autorizado" };
  }
  if (!session.rol || !["SUPERVISOR", "ADMIN"].includes(session.rol)) {
    return {
      ok: false,
      status: 403,
      error: "Solo SUPERVISOR o ADMIN puede regularizar un cronómetro histórico reprogramado.",
    };
  }
  return {
    ok: true,
    usuarioId: session.id,
    usuarioNombre: (session.nombre || session.rol).trim(),
  };
}

/**
 * Mecanismo explícito, controlado y auditable para regularizar tickets históricos ya reprogramados
 * a una fecha futura antes del despliegue (como ST-1421).
 * - Exige confirmación explícita y motivo + evidencia.
 * - NO altera la fecha programada ni el historial previo ni borra eventos.
 * - Pausa el cronómetro anterior para evitar falsas alertas de 5h y ATENCIÓN PROLONGADA.
 */
export async function regularizarCronometroReprogramadoHistorico(params: {
  ticket: {
    id: string;
    codigo: string;
    tipo: string;
    estado: string;
    programadoEn: Date | null;
  };
  session: { id?: string | null; rol?: string | null; nombre?: string | null } | null | undefined;
  confirmarRegularizacion: boolean;
  motivo: string;
  evidencia: string;
  ahora?: Date;
  db?: CronometroAtencionDbLike;
}): Promise<
  | { ok: true; cicloArchivado: number | null; duracionSegundos: number | null; cronometro: CronometroAtencionView }
  | { ok: false; status: 400 | 401 | 403 | 409; error: string }
> {
  const auth = autorizarRegularizacionHistorica(params.session);
  if (!auth.ok) return auth;

  if (!params.confirmarRegularizacion) {
    return {
      ok: false,
      status: 400,
      error: "Se requiere confirmación explícita (confirmarRegularizacion=true) para regularizar.",
    };
  }

  const motivo = params.motivo.trim();
  const evidencia = params.evidencia.trim();
  if (motivo.length < 5) {
    return {
      ok: false,
      status: 400,
      error: "Debe indicar un motivo explícito de regularización histórica (mín. 5 caracteres).",
    };
  }
  if (evidencia.length < 5) {
    return {
      ok: false,
      status: 400,
      error: "Debe registrar evidencia de la reprogramación histórica previa.",
    };
  }

  if (!ticketAdmiteCronometroAtencion(params.ticket.tipo)) {
    return {
      ok: false,
      status: 400,
      error: "El tipo de ticket no utiliza cronómetro de atención.",
    };
  }
  if (ESTADOS_TERMINALES.has(params.ticket.estado)) {
    return {
      ok: false,
      status: 409,
      error: "No se puede regularizar un ticket cerrado, finalizado o cancelado.",
    };
  }

  const ahora = params.ahora ?? new Date();
  if (!params.ticket.programadoEn || params.ticket.programadoEn.getTime() <= ahora.getTime()) {
    return {
      ok: false,
      status: 400,
      error:
        "La regularización histórica solo aplica a tickets con una fecha programada futura vigente.",
    };
  }

  const db = params.db ?? (prisma as unknown as CronometroAtencionDbLike);

  const runTx = async (tx: CronometroAtencionDbLike) => {
    const actual = await tx.ticketCronometroAtencion.findUnique({
      where: { ticketId: params.ticket.id },
    });
    if (!actual || actual.finalizadoEn != null) {
      return {
        ok: false as const,
        status: 409 as const,
        error: "El ticket no tiene un cronómetro de atención activo para regularizar.",
      };
    }
    if (actual.estado === ESTADO_CRON_DB_PAUSADO_REPROGRAMACION || actual.pausadoEn) {
      return {
        ok: false as const,
        status: 409 as const,
        error: "El cronómetro ya se encuentra pausado por reprogramación.",
      };
    }

    const pausa = await pausarCronometroPorReprogramacionEnTx(tx, {
      ticketId: params.ticket.id,
      usuarioId: auth.usuarioId,
      motivo: `[Regularización histórica] ${motivo}`,
      programadoEnAnterior: params.ticket.programadoEn,
      programadoEnNuevo: params.ticket.programadoEn,
      ahora,
    });

    if (tx.eventoTicket) {
      await tx.eventoTicket.create({
        data: {
          ticketId: params.ticket.id,
          usuarioId: auth.usuarioId,
          accion: ACCION_EVENTO_REGULARIZACION_HISTORICA,
          metadata: JSON.stringify({
            codigo: params.ticket.codigo,
            usuarioId: auth.usuarioId,
            usuarioNombre: auth.usuarioNombre,
            fecha: ahora.toISOString(),
            motivo,
            evidencia,
            programadoEnConservado: params.ticket.programadoEn?.toISOString() ?? null,
            cicloArchivado: pausa.cicloArchivado,
            duracionSegundos: pausa.duracionSegundos,
          }),
        },
      });
    }

    const actualizado = await tx.ticketCronometroAtencion.findUnique({
      where: { ticketId: params.ticket.id },
    });

    return {
      ok: true as const,
      cicloArchivado: pausa.cicloArchivado,
      duracionSegundos: pausa.duracionSegundos,
      cronometro: derivarEstadoCronometroAtencion(actualizado ?? actual, ahora.getTime()),
    };
  };

  return db.$transaction ? db.$transaction(runTx) : runTx(db);
}
