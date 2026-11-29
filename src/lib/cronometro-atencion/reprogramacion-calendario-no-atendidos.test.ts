import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  derivarEstadoCronometroAtencion,
  ESTADO_CRON_DB_ACTIVO,
  ESTADO_CRON_DB_PAUSADO_REPROGRAMACION,
  ticketAdmiteCronometroAtencion,
} from "./estado";
import {
  ACCION_EVENTO_CRONOMETRO_PAUSADO_REPROGRAMACION,
  iniciarLecturaAtencion,
  pausarCronometroPorReprogramacionEnTx,
  type CronometroAtencionDbLike,
  type CronometroAtencionRowLike,
} from "./servicio";

function crearDbTransaccional() {
  const tickets = new Map<
    string,
    { id: string; tipo: string; estado: string; programadoEn: Date | null }
  >();
  const rows = new Map<string, CronometroAtencionRowLike>();
  const ciclos: Array<{
    ticketId: string;
    cicloNumero: number;
    duracionSegundos: number;
    motivoCierre: string;
    reprogramadoPorUsuarioId?: string | null;
    reprogramadoMotivo?: string | null;
    programadoEnAnterior?: Date | null;
    programadoEnNuevo?: Date | null;
  }> = [];
  const eventos: Array<{ ticketId: string; accion: string; metadata?: string }> = [];

  const db: CronometroAtencionDbLike = {
    ticketCronometroAtencion: {
      findUnique: async ({ where }) => rows.get(where.ticketId) ?? null,
      create: async ({ data }) => {
        const row: CronometroAtencionRowLike = {
          id: `cron_${data.ticketId}`,
          ticketId: data.ticketId,
          cicloNumero: data.cicloNumero ?? 1,
          estado: data.estado ?? ESTADO_CRON_DB_ACTIVO,
          tecnicoId: data.tecnicoId,
          iniciadoPorUsuarioId: data.iniciadoPorUsuarioId,
          iniciadoEn: data.iniciadoEn,
          finalizadoEn: null,
          duracionSegundos: null,
          pausadoEn: null,
          pausadoPorUsuarioId: null,
          pausadoMotivo: null,
          programadoEnCiclo: data.programadoEnCiclo ?? null,
          alerta5hGeneradaEn: null,
        };
        rows.set(data.ticketId, row);
        return row;
      },
      updateMany: async ({ where, data }) => {
        const cur = rows.get(where.ticketId);
        if (!cur) return { count: 0 };
        if (where.finalizadoEn === null && cur.finalizadoEn !== null) return { count: 0 };
        if (where.estado && cur.estado !== where.estado) return { count: 0 };
        if (where.cicloNumero !== undefined && (cur.cicloNumero ?? 1) !== where.cicloNumero) {
          return { count: 0 };
        }
        rows.set(where.ticketId, { ...cur, ...data } as CronometroAtencionRowLike);
        return { count: 1 };
      },
    },
    ticketCronometroAtencionCiclo: {
      create: async ({ data }) => {
        ciclos.push({
          ticketId: data.ticketId,
          cicloNumero: data.cicloNumero,
          duracionSegundos: data.duracionSegundos,
          motivoCierre: data.motivoCierre,
          reprogramadoPorUsuarioId: data.reprogramadoPorUsuarioId,
          reprogramadoMotivo: data.reprogramadoMotivo,
          programadoEnAnterior: data.programadoEnAnterior,
          programadoEnNuevo: data.programadoEnNuevo,
        });
        return { id: `ciclo_${ciclos.length}` };
      },
    },
    eventoTicket: {
      create: async ({ data }) => {
        eventos.push({ ticketId: data.ticketId, accion: data.accion, metadata: data.metadata });
        return { id: `ev_${eventos.length}` };
      },
    },
    $transaction: async (fn) => {
      const snapTickets = new Map(Array.from(tickets.entries()).map(([k, v]) => [k, { ...v }]));
      const snapRows = new Map(Array.from(rows.entries()).map(([k, v]) => [k, { ...v }]));
      const snapCiclosLen = ciclos.length;
      const snapEventosLen = eventos.length;
      try {
        return await fn(db);
      } catch (err) {
        tickets.clear();
        snapTickets.forEach((v, k) => tickets.set(k, v));
        rows.clear();
        snapRows.forEach((v, k) => rows.set(k, v));
        ciclos.length = snapCiclosLen;
        eventos.length = snapEventosLen;
        throw err;
      }
    },
  };

  return { tickets, rows, ciclos, eventos, db };
}

/**
 * Simula el contrato transaccional aplicado en PATCH /api/supervisor/calendario
 * y PATCH /api/supervisor/no-atendidos.
 */
async function ejecutarReprogramacionTx(params: {
  ticketId: string;
  programadoEnNuevo?: Date | null;
  motivoReprogramacion?: string;
  soloTecnico?: boolean;
  usuarioId: string;
  ahora: Date;
  forzarErrorDespuesDeUpdate?: boolean;
  state: ReturnType<typeof crearDbTransaccional>;
}): Promise<{ status: number; error?: string }> {
  const { tickets, db } = params.state;
  const prev = tickets.get(params.ticketId);
  if (!prev) return { status: 404, error: "Ticket no encontrado" };

  if (params.soloTecnico) {
    return { status: 200 };
  }

  try {
    await db.$transaction!(async (tx) => {
      const nuevaFecha =
        params.programadoEnNuevo !== undefined ? params.programadoEnNuevo : prev.programadoEn;
      const cambioFecha =
        params.programadoEnNuevo !== undefined &&
        (prev.programadoEn?.getTime() ?? null) !== (nuevaFecha?.getTime() ?? null);
      const motivo = (params.motivoReprogramacion ?? "").trim();

      if (cambioFecha && ticketAdmiteCronometroAtencion(prev.tipo) && !motivo) {
        throw Object.assign(
          new Error("Debe ingresar el motivo de reprogramación al cambiar la fecha programada."),
          { status: 400 }
        );
      }

      tickets.set(params.ticketId, { ...prev, programadoEn: nuevaFecha });

      if (params.forzarErrorDespuesDeUpdate) {
        throw new Error("Error simulado dentro de transacción");
      }

      if (cambioFecha && ticketAdmiteCronometroAtencion(prev.tipo)) {
        await pausarCronometroPorReprogramacionEnTx(tx, {
          ticketId: params.ticketId,
          usuarioId: params.usuarioId,
          motivo,
          programadoEnAnterior: prev.programadoEn,
          programadoEnNuevo: nuevaFecha,
          ahora: params.ahora,
        });
      }
    });
    return { status: 200 };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status === 400) {
      return { status: 400, error: (err as Error).message };
    }
    throw err;
  }
}

describe("Hotfix pausa automática del cronómetro en Calendario y No atendidos", () => {
  it("1) Reprogramar sin motivo responde HTTP 400 y no modifica ticket ni cronómetro", async () => {
    const state = crearDbTransaccional();
    const t0 = new Date("2026-11-28T14:00:00Z");
    const citaAnterior = new Date("2026-11-28T19:00:00Z");
    const citaNueva = new Date("2026-11-30T15:00:00Z");

    state.tickets.set("tk_1", {
      id: "tk_1",
      tipo: "SOPORTE",
      estado: "LEIDO",
      programadoEn: citaAnterior,
    });
    await iniciarLecturaAtencion({
      ticketId: "tk_1",
      tecnicoId: "tec_1",
      usuarioId: "usr_tec",
      ahora: t0,
      db: state.db,
    });

    const res = await ejecutarReprogramacionTx({
      ticketId: "tk_1",
      programadoEnNuevo: citaNueva,
      motivoReprogramacion: "   ",
      usuarioId: "usr_sup",
      ahora: new Date("2026-11-29T14:00:00Z"),
      state,
    });

    assert.equal(res.status, 400);
    assert.equal(state.tickets.get("tk_1")?.programadoEn?.toISOString(), citaAnterior.toISOString());
    assert.equal(state.rows.get("tk_1")?.estado, ESTADO_CRON_DB_ACTIVO);
    assert.equal(state.ciclos.length, 0);
  });

  it("2) Reprogramar con motivo pausa el cronómetro, archiva el ciclo y registra fechas anterior y nueva", async () => {
    const state = crearDbTransaccional();
    const t0 = new Date("2026-11-28T14:00:00Z");
    const tReprog = new Date("2026-11-28T15:30:00Z");
    const citaAnterior = new Date("2026-11-28T19:00:00Z");
    const citaNueva = new Date("2026-11-30T15:00:00Z");

    state.tickets.set("tk_2", {
      id: "tk_2",
      tipo: "CAMBIO_DOMICILIO",
      estado: "LEIDO",
      programadoEn: citaAnterior,
    });
    await iniciarLecturaAtencion({
      ticketId: "tk_2",
      tecnicoId: "tec_1",
      usuarioId: "usr_tec",
      ahora: t0,
      db: state.db,
    });

    const res = await ejecutarReprogramacionTx({
      ticketId: "tk_2",
      programadoEnNuevo: citaNueva,
      motivoReprogramacion: "Cliente solicitó visita el lunes",
      usuarioId: "usr_sup",
      ahora: tReprog,
      state,
    });

    assert.equal(res.status, 200);
    assert.equal(state.tickets.get("tk_2")?.programadoEn?.toISOString(), citaNueva.toISOString());
    const cron = state.rows.get("tk_2")!;
    assert.equal(cron.estado, ESTADO_CRON_DB_PAUSADO_REPROGRAMACION);
    assert.equal(cron.pausadoPorUsuarioId, "usr_sup");
    assert.equal(cron.pausadoMotivo, "Cliente solicitó visita el lunes");
    assert.equal(cron.programadoEnCiclo?.toISOString(), citaNueva.toISOString());
    assert.equal(cron.duracionSegundos, 90 * 60);

    assert.equal(state.ciclos.length, 1);
    assert.equal(state.ciclos[0].cicloNumero, 1);
    assert.equal(state.ciclos[0].programadoEnAnterior?.toISOString(), citaAnterior.toISOString());
    assert.equal(state.ciclos[0].programadoEnNuevo?.toISOString(), citaNueva.toISOString());
    assert.equal(state.ciclos[0].reprogramadoPorUsuarioId, "usr_sup");
    assert.equal(state.ciclos[0].reprogramadoMotivo, "Cliente solicitó visita el lunes");

    // Verificación visual: estado REPROGRAMADO (detenido) y alerta NORMAL (sin Atención prolongada)
    const vista = derivarEstadoCronometroAtencion(
      cron,
      new Date("2026-11-29T18:00:00Z").getTime(),
      "LEIDO"
    );
    assert.equal(vista.estado, "REPROGRAMADO");
    assert.equal(vista.alerta, "NORMAL");
    assert.equal(vista.duracionSegundos, 90 * 60);
  });

  it("3) Cambiar únicamente técnico o mantener la misma fecha no exige motivo ni pausa el cronómetro", async () => {
    const state = crearDbTransaccional();
    const t0 = new Date("2026-11-28T14:00:00Z");
    const cita = new Date("2026-11-28T19:00:00Z");

    state.tickets.set("tk_3", {
      id: "tk_3",
      tipo: "SOPORTE",
      estado: "LEIDO",
      programadoEn: cita,
    });
    await iniciarLecturaAtencion({
      ticketId: "tk_3",
      tecnicoId: "tec_1",
      usuarioId: "usr_tec",
      ahora: t0,
      db: state.db,
    });

    const resSoloTec = await ejecutarReprogramacionTx({
      ticketId: "tk_3",
      soloTecnico: true,
      usuarioId: "usr_sup",
      ahora: new Date("2026-11-28T15:00:00Z"),
      state,
    });
    assert.equal(resSoloTec.status, 200);
    assert.equal(state.rows.get("tk_3")?.estado, ESTADO_CRON_DB_ACTIVO);

    const resMismaFecha = await ejecutarReprogramacionTx({
      ticketId: "tk_3",
      programadoEnNuevo: new Date(cita.getTime()),
      usuarioId: "usr_sup",
      ahora: new Date("2026-11-28T15:05:00Z"),
      state,
    });
    assert.equal(resMismaFecha.status, 200);
    assert.equal(state.rows.get("tk_3")?.estado, ESTADO_CRON_DB_ACTIVO);
    assert.equal(state.ciclos.length, 0);
  });

  it("4) Ticket sin cronómetro y ticket INFRAESTRUCTURA no producen errores", async () => {
    const state = crearDbTransaccional();
    const citaAnterior = new Date("2026-11-28T19:00:00Z");
    const citaNueva = new Date("2026-11-30T15:00:00Z");

    state.tickets.set("tk_sin_cron", {
      id: "tk_sin_cron",
      tipo: "SOPORTE",
      estado: "PENDIENTE",
      programadoEn: citaAnterior,
    });
    const res1 = await ejecutarReprogramacionTx({
      ticketId: "tk_sin_cron",
      programadoEnNuevo: citaNueva,
      motivoReprogramacion: "Reagendado antes de lectura",
      usuarioId: "usr_sup",
      ahora: new Date("2026-11-28T16:00:00Z"),
      state,
    });
    assert.equal(res1.status, 200);
    assert.equal(state.ciclos.length, 0);

    state.tickets.set("tk_infra", {
      id: "tk_infra",
      tipo: "INFRAESTRUCTURA",
      estado: "PENDIENTE",
      programadoEn: citaAnterior,
    });
    const res2 = await ejecutarReprogramacionTx({
      ticketId: "tk_infra",
      programadoEnNuevo: citaNueva,
      usuarioId: "usr_sup",
      ahora: new Date("2026-11-28T16:00:00Z"),
      state,
    });
    assert.equal(res2.status, 200);
  });

  it("5) Error durante la transacción revierte todo sin cambios parciales", async () => {
    const state = crearDbTransaccional();
    const t0 = new Date("2026-11-28T14:00:00Z");
    const citaAnterior = new Date("2026-11-28T19:00:00Z");
    const citaNueva = new Date("2026-11-30T15:00:00Z");

    state.tickets.set("tk_err", {
      id: "tk_err",
      tipo: "SOPORTE",
      estado: "LEIDO",
      programadoEn: citaAnterior,
    });
    await iniciarLecturaAtencion({
      ticketId: "tk_err",
      tecnicoId: "tec_1",
      usuarioId: "usr_tec",
      ahora: t0,
      db: state.db,
    });

    await assert.rejects(
      () =>
        ejecutarReprogramacionTx({
          ticketId: "tk_err",
          programadoEnNuevo: citaNueva,
          motivoReprogramacion: "Cambio con fallo simulado",
          usuarioId: "usr_sup",
          ahora: new Date("2026-11-28T15:00:00Z"),
          forzarErrorDespuesDeUpdate: true,
          state,
        }),
      /Error simulado/
    );

    assert.equal(state.tickets.get("tk_err")?.programadoEn?.toISOString(), citaAnterior.toISOString());
    assert.equal(state.rows.get("tk_err")?.estado, ESTADO_CRON_DB_ACTIVO);
    assert.equal(state.ciclos.length, 0);
  });

  it("6) Repetir una reprogramación sobre un cronómetro ya pausado no duplica ciclos ni eventos de pausa", async () => {
    const state = crearDbTransaccional();
    const t0 = new Date("2026-11-28T14:00:00Z");
    const cita1 = new Date("2026-11-28T19:00:00Z");
    const cita2 = new Date("2026-11-30T15:00:00Z");
    const cita3 = new Date("2026-12-01T15:00:00Z");

    state.tickets.set("tk_dup", {
      id: "tk_dup",
      tipo: "SOPORTE",
      estado: "LEIDO",
      programadoEn: cita1,
    });
    await iniciarLecturaAtencion({
      ticketId: "tk_dup",
      tecnicoId: "tec_1",
      usuarioId: "usr_tec",
      ahora: t0,
      db: state.db,
    });

    const r1 = await ejecutarReprogramacionTx({
      ticketId: "tk_dup",
      programadoEnNuevo: cita2,
      motivoReprogramacion: "Primera reprogramación",
      usuarioId: "usr_sup",
      ahora: new Date("2026-11-28T15:00:00Z"),
      state,
    });
    assert.equal(r1.status, 200);

    const r2 = await ejecutarReprogramacionTx({
      ticketId: "tk_dup",
      programadoEnNuevo: cita3,
      motivoReprogramacion: "Segunda reprogramación",
      usuarioId: "usr_sup",
      ahora: new Date("2026-11-28T16:00:00Z"),
      state,
    });
    assert.equal(r2.status, 200);

    // No duplica ciclos archivados; actualiza programadoEnCiclo y registra auditoría yaPausado: true
    assert.equal(state.ciclos.length, 1);
    const evsPausa = state.eventos.filter(
      (e) => e.accion === ACCION_EVENTO_CRONOMETRO_PAUSADO_REPROGRAMACION
    );
    assert.equal(evsPausa.length, 2);
    assert.match(evsPausa[1].metadata ?? "", /"actualizacionFechaSobrePausa":true/);
    assert.equal(state.rows.get("tk_dup")?.programadoEnCiclo?.toISOString(), cita3.toISOString());

    // Repetir la misma fecha exacta no genera nuevos ciclos ni eventos
    const r3 = await ejecutarReprogramacionTx({
      ticketId: "tk_dup",
      programadoEnNuevo: new Date(cita3.getTime()),
      motivoReprogramacion: "Repetición misma fecha",
      usuarioId: "usr_sup",
      ahora: new Date("2026-11-28T16:05:00Z"),
      state,
    });
    assert.equal(r3.status, 200);
    assert.equal(state.ciclos.length, 1);
    assert.equal(
      state.eventos.filter((e) => e.accion === ACCION_EVENTO_CRONOMETRO_PAUSADO_REPROGRAMACION)
        .length,
      2
    );
  });

  it("7) Contrato real de endpoints y UIs: Calendario y No atendidos exigen motivo y reutilizan pausarCronometroPorReprogramacionEnTx", () => {
    const calRoute = readFileSync(
      path.join(process.cwd(), "src", "app", "api", "supervisor", "calendario", "route.ts"),
      "utf8"
    );
    const noAtRoute = readFileSync(
      path.join(process.cwd(), "src", "app", "api", "supervisor", "no-atendidos", "route.ts"),
      "utf8"
    );
    const calUi = readFileSync(
      path.join(process.cwd(), "src", "components", "calendario", "CalendarioSoporte.tsx"),
      "utf8"
    );
    const noAtUi = readFileSync(
      path.join(process.cwd(), "src", "app", "supervisor", "no-atendidos", "page.tsx"),
      "utf8"
    );
    const cellUi = readFileSync(
      path.join(process.cwd(), "src", "components", "TiempoAtencionCell.tsx"),
      "utf8"
    );

    for (const routeSrc of [calRoute, noAtRoute]) {
      assert.match(routeSrc, /pausarCronometroPorReprogramacionEnTx/);
      assert.match(routeSrc, /motivoReprogramacion/);
      assert.match(routeSrc, /ticketAdmiteCronometroAtencion/);
      assert.match(routeSrc, /400/);
    }
    assert.match(calUi, /motivoReprogramacion/);
    assert.match(noAtUi, /motivoReprogramacion/);
    assert.match(cellUi, /estado === "REPROGRAMADO"/);
    assert.match(cellUi, /\(detenido\)/);
  });
});
