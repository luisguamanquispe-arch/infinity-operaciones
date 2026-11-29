import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  derivarEstadoCronometroAtencion,
  ESTADO_CRON_DB_ACTIVO,
  ESTADO_CRON_DB_FINALIZADO,
  ESTADO_CRON_DB_PAUSADO_REPROGRAMACION,
  evaluarLimiteEspera5h,
  LIMITE_ESPERA_REPROGRAMACION_MIN,
  LIMITE_ESPERA_REPROGRAMACION_SEG,
  puedeIniciarNuevoCicloReprogramado,
} from "./estado";
import {
  ACCION_EVENTO_CRONOMETRO_NUEVO_CICLO,
  ACCION_EVENTO_CRONOMETRO_PAUSADO_REPROGRAMACION,
  ACCION_EVENTO_REGULARIZACION_HISTORICA,
  ACCION_EVENTO_SOLICITUD_REPROGRAMACION_5H_AUTO,
  autorizarRegularizacionHistorica,
  evaluarSolicitudesReprogramacion5h,
  generarSolicitudReprogramacion5hSiAplica,
  iniciarLecturaAtencion,
  pausarCronometroPorReprogramacionEnTx,
  regularizarCronometroReprogramadoHistorico,
  sincronizarCronometroEnProceso,
  type CronometroAtencionDbLike,
  type CronometroAtencionRowLike,
} from "./servicio";
import { verificarBearerSecretoSeguro } from "./auth-cron";
import { readFileSync } from "node:fs";
import path from "node:path";

function crearDbCompletaEnMemoria() {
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
  const solicitudes = new Map<
    string,
    {
      id: string;
      ticketId: string;
      cicloNumero: number;
      tecnicoId: string | null;
      estado: string;
      minutosTranscurridos: number;
      iniciadoEn: Date;
      generadaEn: Date;
      resueltaEn?: Date | null;
      resueltaPorUsuarioId?: string | null;
      observacion?: string | null;
    }
  >();
  const eventos: Array<{ ticketId: string; usuarioId: string; accion: string; metadata?: string }> =
    [];
  let seq = 0;

  const db: CronometroAtencionDbLike = {
    async $transaction<T>(fn: (tx: CronometroAtencionDbLike) => Promise<T>): Promise<T> {
      // Snapshot completo para simular rollback atómico real de PostgreSQL
      const rowsBackup = new Map(Array.from(rows.entries()).map(([k, v]) => [k, { ...v }]));
      const ciclosBackup = ciclos.map((c) => ({ ...c }));
      const solBackup = new Map(Array.from(solicitudes.entries()).map(([k, v]) => [k, { ...v }]));
      const evBackup = eventos.map((e) => ({ ...e }));
      try {
        return await fn(db);
      } catch (err) {
        rows.clear();
        for (const [k, v] of rowsBackup.entries()) rows.set(k, v);
        ciclos.splice(0, ciclos.length, ...ciclosBackup);
        solicitudes.clear();
        for (const [k, v] of solBackup.entries()) solicitudes.set(k, v);
        eventos.splice(0, eventos.length, ...evBackup);
        throw err;
      }
    },
    ticketCronometroAtencion: {
      async findUnique({ where }) {
        const r = rows.get(where.ticketId);
        return r ? { ...r } : null;
      },
      async create({ data }) {
        if (rows.has(data.ticketId)) {
          const err = new Error("Unique constraint failed") as Error & { code?: string };
          err.code = "P2002";
          throw err;
        }
        const row: CronometroAtencionRowLike = {
          id: `ca_${++seq}`,
          ticketId: data.ticketId,
          cicloNumero: data.cicloNumero ?? 1,
          estado: data.estado ?? ESTADO_CRON_DB_ACTIVO,
          tecnicoId: data.tecnicoId,
          iniciadoPorUsuarioId: data.iniciadoPorUsuarioId,
          iniciadoEn: data.iniciadoEn,
          finalizadoEn: null,
          finalizadoPorUsuarioId: null,
          finalizadoPorTecnicoId: null,
          duracionSegundos: null,
          pausadoEn: null,
          pausadoPorUsuarioId: null,
          pausadoMotivo: null,
          programadoEnCiclo: data.programadoEnCiclo ?? null,
          alerta5hGeneradaEn: null,
        };
        rows.set(data.ticketId, row);
        return { ...row };
      },
      async updateMany({ where, data }) {
        const cur = rows.get(where.ticketId);
        if (!cur) return { count: 0 };
        if (where.finalizadoEn === null && cur.finalizadoEn !== null) return { count: 0 };
        if (where.estado !== undefined && cur.estado !== where.estado) return { count: 0 };
        if (where.cicloNumero !== undefined && (cur.cicloNumero ?? 1) !== where.cicloNumero) {
          return { count: 0 };
        }
        if (where.alerta5hGeneradaEn === null && cur.alerta5hGeneradaEn != null) {
          return { count: 0 };
        }
        rows.set(where.ticketId, { ...cur, ...data } as CronometroAtencionRowLike);
        return { count: 1 };
      },
    },
    ticketCronometroAtencionCiclo: {
      async create({ data }) {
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
      },
    },
    solicitudReprogramacionAtencion: {
      async create({ data }) {
        const key = `${data.ticketId}::${data.cicloNumero}`;
        if (solicitudes.has(key)) {
          const err = new Error("Unique constraint failed") as Error & { code?: string };
          err.code = "P2002";
          throw err;
        }
        const rec = { id: `sol_${++seq}`, ...data };
        solicitudes.set(key, rec);
        return rec;
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const [k, s] of solicitudes.entries()) {
          if (s.ticketId === where.ticketId && s.estado === where.estado) {
            solicitudes.set(k, { ...s, ...data });
            count++;
          }
        }
        return { count };
      },
    },
    eventoTicket: {
      async create({ data }) {
        eventos.push(data);
      },
    },
  };

  return { db, rows, ciclos, solicitudes, eventos };
}

describe("Reloj de atención — Reprogramación, ciclos independientes y regla de 5 horas", () => {
  it("1) Ticket leído y no atendido: reloj activo", async () => {
    const { db, rows } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T08:00:00Z");
    const res = await iniciarLecturaAtencion({
      ticketId: "tk_1",
      tecnicoId: "tec_sergio",
      usuarioId: "usr_sergio",
      ahora: t0,
      db,
    });
    assert.equal(res.creado, true);
    assert.equal(res.cronometro.estado, "EN_ATENCION");
    assert.equal(res.cronometro.cicloNumero, 1);

    const vista30m = derivarEstadoCronometroAtencion(
      rows.get("tk_1"),
      t0.getTime() + 30 * 60 * 1000
    );
    assert.equal(vista30m.estado, "EN_ATENCION");
    assert.equal(vista30m.duracionSegundos, 1800);
  });

  it("2) Ticket reprogramado: reloj detenido, registra fecha/usuario/motivo y archiva ciclo anterior", async () => {
    const { db, rows, ciclos, eventos } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T00:18:21Z");
    const tReprog = new Date("2026-11-29T01:18:21Z"); // 1 hora después
    const citaAnterior = new Date("2026-11-28T19:00:00Z");
    const citaNueva = new Date("2026-11-30T15:00:00Z");

    await iniciarLecturaAtencion({
      ticketId: "tk_1421",
      tecnicoId: "tec_sergio",
      usuarioId: "usr_sergio",
      programadoEn: citaAnterior,
      ahora: t0,
      db,
    });

    const pausa = await pausarCronometroPorReprogramacionEnTx(db, {
      ticketId: "tk_1421",
      usuarioId: "usr_sup",
      motivo: "Cliente solicitó cambio para lunes 10:00",
      programadoEnAnterior: citaAnterior,
      programadoEnNuevo: citaNueva,
      ahora: tReprog,
    });

    assert.equal(pausa.pausado, true);
    assert.equal(pausa.cicloArchivado, 1);
    assert.equal(pausa.duracionSegundos, 3600);

    const row = rows.get("tk_1421")!;
    assert.equal(row.estado, ESTADO_CRON_DB_PAUSADO_REPROGRAMACION);
    assert.equal(row.pausadoEn?.toISOString(), tReprog.toISOString());
    assert.equal(row.pausadoPorUsuarioId, "usr_sup");
    assert.equal(row.pausadoMotivo, "Cliente solicitó cambio para lunes 10:00");

    assert.equal(ciclos.length, 1);
    assert.equal(ciclos[0].cicloNumero, 1);
    assert.equal(ciclos[0].duracionSegundos, 3600);
    assert.equal(ciclos[0].motivoCierre, "REPROGRAMACION");

    assert.ok(
      eventos.some((e) => e.accion === ACCION_EVENTO_CRONOMETRO_PAUSADO_REPROGRAMACION),
      "Debe registrar evento de auditoría de pausa por reprogramación"
    );
  });

  it("3) Ticket reprogramado durante varias horas (16h+): no acumula tiempo", async () => {
    const { db, rows } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T00:18:21Z");
    const tReprog = new Date("2026-11-29T00:48:21Z"); // 30 min después
    const citaNueva = new Date("2026-11-30T15:00:00Z");

    await iniciarLecturaAtencion({
      ticketId: "tk_1421",
      tecnicoId: "tec_sergio",
      usuarioId: "usr_sergio",
      ahora: t0,
      db,
    });

    await pausarCronometroPorReprogramacionEnTx(db, {
      ticketId: "tk_1421",
      usuarioId: "usr_sup",
      motivo: "Reprogramado a nueva fecha",
      programadoEnAnterior: t0,
      programadoEnNuevo: citaNueva,
      ahora: tReprog,
    });

    // 16 horas después sigue congelado exactamente en 1800s (30 min)
    const vista16h = derivarEstadoCronometroAtencion(
      rows.get("tk_1421"),
      tReprog.getTime() + 16 * 3600 * 1000
    );
    assert.equal(vista16h.estado, "REPROGRAMADO");
    assert.equal(vista16h.duracionSegundos, 1800);

    // No dispara solicitud de 5h mientras está reprogramado
    const eval5h = evaluarLimiteEspera5h({
      tipo: "CAMBIO_DOMICILIO",
      estadoTicket: "LEIDO",
      ordenIniciada: false,
      ordenFinalizada: false,
      cronometro: rows.get("tk_1421"),
      ahoraMs: tReprog.getTime() + 16 * 3600 * 1000,
    });
    assert.equal(eval5h.aplica, false);
  });

  it("4) Nueva fecha de atención: inicia nuevo ciclo independiente sin sumar horas del ciclo anterior", async () => {
    const { db, rows, ciclos, eventos } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T08:00:00Z");
    const tReprog = new Date("2026-11-29T10:00:00Z"); // 2 horas en ciclo 1
    const citaNueva = new Date("2026-11-30T15:00:00Z");

    await iniciarLecturaAtencion({
      ticketId: "tk_ciclo",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    await pausarCronometroPorReprogramacionEnTx(db, {
      ticketId: "tk_ciclo",
      usuarioId: "usr_sup",
      motivo: "Reprogramación solicitada",
      programadoEnAnterior: t0,
      programadoEnNuevo: citaNueva,
      ahora: tReprog,
    });

    // Antes de la nueva fecha: NO reactiva el cronómetro
    const antesDeCita = await iniciarLecturaAtencion({
      ticketId: "tk_ciclo",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      programadoEn: citaNueva,
      ahora: new Date("2026-11-30T14:00:00Z"),
      db,
    });
    assert.equal(antesDeCita.nuevoCicloIniciado, false);
    assert.equal(antesDeCita.cronometro.estado, "REPROGRAMADO");
    assert.equal(antesDeCita.cronometro.cicloNumero, 1);

    // Al llegar la nueva fecha: inicia ciclo #2 desde 00:00:00
    const tNuevoInicio = new Date("2026-11-30T15:05:00Z");
    const enNuevaFecha = await iniciarLecturaAtencion({
      ticketId: "tk_ciclo",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      programadoEn: citaNueva,
      ahora: tNuevoInicio,
      db,
    });
    assert.equal(enNuevaFecha.nuevoCicloIniciado, true);
    assert.equal(enNuevaFecha.cronometro.estado, "EN_ATENCION");
    assert.equal(enNuevaFecha.cronometro.cicloNumero, 2);
    assert.equal(enNuevaFecha.cronometro.duracionSegundos, 0);

    // 10 min después del inicio del ciclo 2: muestra 600s (NO 2h10m)
    const vista10m = derivarEstadoCronometroAtencion(
      rows.get("tk_ciclo"),
      tNuevoInicio.getTime() + 10 * 60 * 1000
    );
    assert.equal(vista10m.duracionSegundos, 600);
    assert.equal(ciclos.length, 1);
    assert.equal(ciclos[0].duracionSegundos, 7200);
    assert.ok(eventos.some((e) => e.accion === ACCION_EVENTO_CRONOMETRO_NUEVO_CICLO));
  });

  it("5) Cumplimiento de 5 horas (300 min): genera solicitud automática, auditoría y notificación al supervisor", async () => {
    const { db, rows, solicitudes, eventos } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T08:00:00Z");
    const t5h = new Date(t0.getTime() + LIMITE_ESPERA_REPROGRAMACION_SEG * 1000);
    const notificaciones: Array<{ codigo: string; tecnicoNombre: string; minutosTranscurridos: number }> = [];

    await iniciarLecturaAtencion({
      ticketId: "tk_5h",
      tecnicoId: "tec_sergio",
      usuarioId: "usr_sergio",
      ahora: t0,
      db,
    });

    const res = await generarSolicitudReprogramacion5hSiAplica({
      ticket: {
        id: "tk_5h",
        codigo: "ST-1421",
        tipo: "CAMBIO_DOMICILIO",
        estado: "LEIDO",
        tecnicoId: "tec_sergio",
        tecnicoNombre: "SERGIO",
        ordenIniciada: false,
        ordenFinalizada: false,
        cronometro: rows.get("tk_5h") ?? null,
      },
      actorUsuarioId: "usr_sup",
      ahora: t5h,
      db,
      notificar: async (p) => {
        notificaciones.push(p);
        return { ok: true as const };
      },
    });

    assert.equal(res.creada, true);
    assert.equal(res.minutosTranscurridos, LIMITE_ESPERA_REPROGRAMACION_MIN);
    assert.equal(solicitudes.size, 1);
    assert.equal(notificaciones.length, 1);
    assert.equal(notificaciones[0].codigo, "ST-1421");
    assert.equal(notificaciones[0].tecnicoNombre, "SERGIO");
    assert.equal(notificaciones[0].minutosTranscurridos, 300);
    assert.ok(
      eventos.some((e) => e.accion === ACCION_EVENTO_SOLICITUD_REPROGRAMACION_5H_AUTO),
      "Debe registrar evento SOLICITUD_REPROGRAMACION_5H_AUTO"
    );
  });

  it("6) Solicitud automática: no se duplica para el mismo ciclo", async () => {
    const { db, rows, solicitudes, eventos } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T08:00:00Z");
    const t5h = new Date(t0.getTime() + 310 * 60 * 1000);
    let notifCount = 0;

    await iniciarLecturaAtencion({
      ticketId: "tk_dup",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    const ticketInput = () => ({
      id: "tk_dup",
      codigo: "ST-2001",
      tipo: "SOPORTE",
      estado: "LEIDO",
      tecnicoId: "tec_1",
      tecnicoNombre: "Carlos",
      ordenIniciada: false,
      ordenFinalizada: false,
      cronometro: rows.get("tk_dup") ?? null,
    });

    const r1 = await generarSolicitudReprogramacion5hSiAplica({
      ticket: ticketInput(),
      actorUsuarioId: "usr_sup",
      ahora: t5h,
      db,
      notificar: async () => {
        notifCount++;
        return { ok: true as const };
      },
    });
    const r2 = await generarSolicitudReprogramacion5hSiAplica({
      ticket: ticketInput(),
      actorUsuarioId: "usr_sup",
      ahora: new Date(t5h.getTime() + 60_000),
      db,
      notificar: async () => {
        notifCount++;
        return { ok: true as const };
      },
    });

    assert.equal(r1.creada, true);
    assert.equal(r2.creada, false);
    assert.equal(r2.yaExistia, true);
    assert.equal(solicitudes.size, 1);
    assert.equal(notifCount, 1);
    assert.equal(
      eventos.filter((e) => e.accion === ACCION_EVENTO_SOLICITUD_REPROGRAMACION_5H_AUTO).length,
      1
    );
  });

  it("7) Ticket atendido antes de las 5 horas (EN_PROCESO / orden iniciada): no genera solicitud", async () => {
    const { db, rows, solicitudes } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T08:00:00Z");

    await iniciarLecturaAtencion({
      ticketId: "tk_atendido",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    // A las 4h59m aún no cumple 300 min
    const rAntes = await generarSolicitudReprogramacion5hSiAplica({
      ticket: {
        id: "tk_atendido",
        codigo: "ST-2002",
        tipo: "SOPORTE",
        estado: "LEIDO",
        tecnicoId: "tec_1",
        tecnicoNombre: "Carlos",
        ordenIniciada: false,
        ordenFinalizada: false,
        cronometro: rows.get("tk_atendido") ?? null,
      },
      actorUsuarioId: "usr_sup",
      ahora: new Date(t0.getTime() + 299 * 60 * 1000),
      db,
      notificar: async () => ({ ok: true as const }),
    });
    assert.equal(rAntes.creada, false);

    // Ya pasó a EN_PROCESO / orden iniciada: aunque pasen 6 horas, NO genera solicitud de reprogramación por falta de atención
    const rEnProceso = await generarSolicitudReprogramacion5hSiAplica({
      ticket: {
        id: "tk_atendido",
        codigo: "ST-2002",
        tipo: "SOPORTE",
        estado: "EN_PROCESO",
        tecnicoId: "tec_1",
        tecnicoNombre: "Carlos",
        ordenIniciada: true,
        ordenFinalizada: false,
        cronometro: rows.get("tk_atendido") ?? null,
      },
      actorUsuarioId: "usr_sup",
      ahora: new Date(t0.getTime() + 360 * 60 * 1000),
      db,
      notificar: async () => ({ ok: true as const }),
    });
    assert.equal(rEnProceso.creada, false);
    assert.equal(solicitudes.size, 0);
  });

  it("8) Ticket reprogramado: no muestra ATENCIÓN PROLONGADA (alerta = NORMAL)", async () => {
    const { db, rows } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T00:18:21Z");
    // Incluso si se reprogramó después de 3 horas (cuando estaba en alerta CRITICA)
    const tReprog = new Date(t0.getTime() + 3 * 3600 * 1000);

    await iniciarLecturaAtencion({
      ticketId: "tk_prolong",
      tecnicoId: "tec_sergio",
      usuarioId: "usr_sergio",
      ahora: t0,
      db,
    });

    const antesDeReprog = derivarEstadoCronometroAtencion(rows.get("tk_prolong"), tReprog.getTime());
    assert.equal(antesDeReprog.alerta, "CRITICA");

    await pausarCronometroPorReprogramacionEnTx(db, {
      ticketId: "tk_prolong",
      usuarioId: "usr_sup",
      motivo: "Reprogramado para mañana",
      programadoEnAnterior: t0,
      programadoEnNuevo: new Date("2026-11-30T15:00:00Z"),
      ahora: tReprog,
    });

    const despuesDeReprog = derivarEstadoCronometroAtencion(
      rows.get("tk_prolong"),
      tReprog.getTime() + 13 * 3600 * 1000
    );
    assert.equal(despuesDeReprog.estado, "REPROGRAMADO");
    assert.equal(despuesDeReprog.alerta, "NORMAL");
  });

  it("9) Alertas de informes técnicos (15, 30, 60 min) y reloj de informes permanecen intactos", () => {
    const motorCode = readFileSync(
      path.join(process.cwd(), "src", "lib", "recordatorios", "motor.ts"),
      "utf8"
    );
    const reglasCode = readFileSync(
      path.join(process.cwd(), "src", "lib", "recordatorios", "reglas.ts"),
      "utf8"
    );
    assert.equal(/SOLICITUD_REPROGRAMACION_5H_AUTO/.test(motorCode), false);
    assert.equal(/PAUSADO_REPROGRAMACION/.test(reglasCode), false);
  });

  it("10) Cambios concurrentes de estado: no generan solicitudes duplicadas", async () => {
    const { db, rows, solicitudes } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T08:00:00Z");
    const t5h = new Date(t0.getTime() + 305 * 60 * 1000);
    let notifCount = 0;

    await iniciarLecturaAtencion({
      ticketId: "tk_race",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    const snapshot = rows.get("tk_race")!;

    // Dos evaluaciones simultáneas con el mismo snapshot previo
    const [a, b] = await Promise.all([
      generarSolicitudReprogramacion5hSiAplica({
        ticket: {
          id: "tk_race",
          codigo: "ST-RACE-1",
          tipo: "SOPORTE",
          estado: "LEIDO",
          tecnicoId: "tec_1",
          tecnicoNombre: "Sergio",
          ordenIniciada: false,
          ordenFinalizada: false,
          cronometro: { ...snapshot },
        },
        actorUsuarioId: "usr_sup",
        ahora: t5h,
        db,
        notificar: async () => {
          notifCount++;
          return { ok: true as const };
        },
      }),
      generarSolicitudReprogramacion5hSiAplica({
        ticket: {
          id: "tk_race",
          codigo: "ST-RACE-1",
          tipo: "SOPORTE",
          estado: "LEIDO",
          tecnicoId: "tec_1",
          tecnicoNombre: "Sergio",
          ordenIniciada: false,
          ordenFinalizada: false,
          cronometro: { ...snapshot },
        },
        actorUsuarioId: "usr_sup",
        ahora: t5h,
        db,
        notificar: async () => {
          notifCount++;
          return { ok: true as const };
        },
      }),
    ]);

    assert.equal([a.creada, b.creada].filter(Boolean).length, 1);
    assert.equal(solicitudes.size, 1);
    assert.equal(notifCount, 1);

    // Reprogramación concurrente mientras otra evaluación intenta generar solicitud con snapshot antiguo
    await iniciarLecturaAtencion({
      ticketId: "tk_race_2",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });
    const snap2 = rows.get("tk_race_2")!;
    await pausarCronometroPorReprogramacionEnTx(db, {
      ticketId: "tk_race_2",
      usuarioId: "usr_sup",
      motivo: "Reprogramación concurrente",
      programadoEnAnterior: t0,
      programadoEnNuevo: new Date("2026-11-30T15:00:00Z"),
      ahora: t5h,
    });
    const postReprog = await generarSolicitudReprogramacion5hSiAplica({
      ticket: {
        id: "tk_race_2",
        codigo: "ST-RACE-2",
        tipo: "SOPORTE",
        estado: "LEIDO",
        tecnicoId: "tec_1",
        tecnicoNombre: "Sergio",
        ordenIniciada: false,
        ordenFinalizada: false,
        cronometro: { ...snap2 }, // snapshot obsoleto antes de la pausa
      },
      actorUsuarioId: "usr_sup",
      ahora: t5h,
      db,
      notificar: async () => ({ ok: true as const }),
    });
    assert.equal(postReprog.creada, false);
  });
});

describe("Reloj de atención — Correcciones post-auditoría (12 pruebas adicionales)", () => {
  it("A1) Cronómetros históricos finalizados quedan clasificados como FINALIZADO en migración y estado", () => {
    const migrationSql = readFileSync(
      path.join(
        process.cwd(),
        "prisma",
        "migrations",
        "20261129120000_cronometro_atencion_ciclos_reprogramacion_5h",
        "migration.sql"
      ),
      "utf8"
    );
    assert.match(
      migrationSql,
      /UPDATE\s+"TicketCronometroAtencion"\s+SET\s+"estado"\s*=\s*'FINALIZADO'\s+WHERE\s+"finalizadoEn"\s+IS\s+NOT\s+NULL\s+AND\s+"estado"\s*=\s*'ACTIVO'/i
    );

    const vista = derivarEstadoCronometroAtencion({
      iniciadoEn: new Date("2026-11-20T10:00:00Z"),
      finalizadoEn: new Date("2026-11-20T11:30:00Z"),
      duracionSegundos: 5400,
      estado: ESTADO_CRON_DB_FINALIZADO,
    });
    assert.equal(vista.estado, "INFORME_REGISTRADO");
    assert.equal(vista.alerta, "NORMAL");
    assert.equal(vista.duracionSegundos, 5400);
  });

  it("A2) Rollback completo si falla la creación de la solicitud (permite reintento limpio)", async () => {
    const { db, rows, solicitudes, eventos } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T08:00:00Z");
    const t5h = new Date(t0.getTime() + 305 * 60 * 1000);

    await iniciarLecturaAtencion({
      ticketId: "tk_rb",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    const origCreate = db.solicitudReprogramacionAtencion!.create;
    let fallarUnaVez = true;
    db.solicitudReprogramacionAtencion!.create = async (args) => {
      if (fallarUnaVez) {
        fallarUnaVez = false;
        throw new Error("Simulated transient DB failure");
      }
      return origCreate(args);
    };

    let notifCount = 0;
    const baseInput = () => ({
      ticket: {
        id: "tk_rb",
        codigo: "ST-RB-1",
        tipo: "SOPORTE",
        estado: "LEIDO",
        tecnicoId: "tec_1",
        tecnicoNombre: "Sergio",
        ordenIniciada: false,
        ordenFinalizada: false,
        cronometro: rows.get("tk_rb") ?? null,
      },
      actorUsuarioId: "usr_sup",
      ahora: t5h,
      db,
      notificar: async () => {
        notifCount++;
        return { ok: true as const };
      },
    });

    await assert.rejects(() => generarSolicitudReprogramacion5hSiAplica(baseInput()), /Simulated/);
    // Rollback completo verificado
    assert.equal(rows.get("tk_rb")?.alerta5hGeneradaEn, null);
    assert.equal(solicitudes.size, 0);
    assert.equal(eventos.filter((e) => e.accion === ACCION_EVENTO_SOLICITUD_REPROGRAMACION_5H_AUTO).length, 0);
    assert.equal(notifCount, 0);

    // Reintento exitoso tras el rollback
    const reintento = await generarSolicitudReprogramacion5hSiAplica(baseInput());
    assert.equal(reintento.creada, true);
    assert.equal(solicitudes.size, 1);
    assert.equal(notifCount, 1);
  });

  it("A3) Notificación al supervisor se ejecuta estrictamente después del commit de la transacción", async () => {
    const { db, rows } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T08:00:00Z");
    const t5h = new Date(t0.getTime() + 305 * 60 * 1000);
    const ordenEventos: string[] = [];

    await iniciarLecturaAtencion({
      ticketId: "tk_order",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    const origTx = db.$transaction!;
    db.$transaction = async <T>(fn: (tx: CronometroAtencionDbLike) => Promise<T>): Promise<T> => {
      ordenEventos.push("tx_begin");
      const res = await origTx(fn);
      ordenEventos.push("tx_commit");
      return res;
    };

    await generarSolicitudReprogramacion5hSiAplica({
      ticket: {
        id: "tk_order",
        codigo: "ST-ORD-1",
        tipo: "SOPORTE",
        estado: "LEIDO",
        tecnicoId: "tec_1",
        tecnicoNombre: "Sergio",
        ordenIniciada: false,
        ordenFinalizada: false,
        cronometro: rows.get("tk_order") ?? null,
      },
      actorUsuarioId: "usr_sup",
      ahora: t5h,
      db,
      notificar: async () => {
        ordenEventos.push("notify_supervisor");
        return { ok: true as const };
      },
    });

    assert.deepEqual(ordenEventos, ["tx_begin", "tx_commit", "notify_supervisor"]);
  });

  it("A4) Evaluación automática conectada en GitHub Actions sin alterar recordatorios 15/30/60", () => {
    const workflow = readFileSync(
      path.join(process.cwd(), ".github", "workflows", "keepalive.yml"),
      "utf8"
    );
    assert.match(workflow, /\/api\/recordatorios\/cron/);
    assert.match(workflow, /\/api\/tickets\/atencion-5h\/evaluar/);
    assert.match(workflow, /Authorization: Bearer \$\{secret\}/);
  });

  it("A5) GET del dashboard no ejecuta escrituras ni evaluación automática", () => {
    const dashboardRoute = readFileSync(
      path.join(process.cwd(), "src", "app", "api", "supervisor", "dashboard", "route.ts"),
      "utf8"
    );
    assert.equal(/evaluarSolicitudesReprogramacion5h/.test(dashboardRoute), false);
    assert.match(dashboardRoute, /puedeIniciarNuevoCicloReprogramado/);
  });

  it("A6) Inicio efectivo de trabajo antes de la hora programada transiciona a nuevo ciclo (no queda congelado)", async () => {
    const { db, rows } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T08:00:00Z");
    const tReprog = new Date("2026-11-29T09:00:00Z");
    const citaFutura = new Date("2026-11-30T15:00:00Z");

    await iniciarLecturaAtencion({
      ticketId: "tk_early",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });
    await pausarCronometroPorReprogramacionEnTx(db, {
      ticketId: "tk_early",
      usuarioId: "usr_sup",
      motivo: "Reprogramado a las 15:00",
      programadoEnAnterior: t0,
      programadoEnNuevo: citaFutura,
      ahora: tReprog,
    });

    // Técnico inicia trabajo 15 minutos antes de la cita programada (origen = inicio_en_proceso)
    const tTemprano = new Date("2026-11-30T14:45:00Z");
    const sync = await sincronizarCronometroEnProceso({
      ticket: {
        id: "tk_early",
        tipo: "SOPORTE",
        estadoAnterior: "LEIDO",
        programadoEn: citaFutura,
      },
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: tTemprano,
      db,
    });

    assert.equal(sync.ejecutado, true);
    assert.equal(sync.cronometro?.estado, "EN_ATENCION");
    assert.equal(sync.cronometro?.cicloNumero, 2);
    assert.equal(sync.cronometro?.duracionSegundos, 0);
    assert.equal(rows.get("tk_early")?.estado, ESTADO_CRON_DB_ACTIVO);
  });

  it("A7) Botón Iniciar nuevo ciclo deshabilitado antes de la cita y habilitado al llegar la fecha", () => {
    const cita = new Date("2026-11-30T15:00:00Z");
    assert.equal(puedeIniciarNuevoCicloReprogramado(cita, new Date("2026-11-30T14:59:59Z").getTime()), false);
    assert.equal(puedeIniciarNuevoCicloReprogramado(cita, new Date("2026-11-30T15:00:00Z").getTime()), true);
    assert.equal(puedeIniciarNuevoCicloReprogramado(cita, new Date("2026-11-30T15:10:00Z").getTime()), true);

    const cellCode = readFileSync(
      path.join(process.cwd(), "src", "components", "TiempoAtencionCell.tsx"),
      "utf8"
    );
    assert.match(cellCode, /Iniciar nuevo ciclo/);
    assert.match(cellCode, /puedeIniciarNuevoCicloReprogramado/);
  });

  it("A8) Motivo de reprogramación obligatorio en edición de ticket (UI y API PATCH)", () => {
    const patchRoute = readFileSync(
      path.join(process.cwd(), "src", "app", "api", "tickets", "[id]", "route.ts"),
      "utf8"
    );
    const editarPage = readFileSync(
      path.join(process.cwd(), "src", "app", "supervisor", "tickets", "[id]", "editar", "page.tsx"),
      "utf8"
    );
    assert.match(patchRoute, /Debe ingresar el motivo de reprogramación al cambiar la fecha programada\./);
    assert.match(editarPage, /Motivo de reprogramación \*/);
    assert.match(editarPage, /motivoReprogramacion/);
  });

  it("A9) Regularización histórica de ST-1421 con autorización pausa reloj, conserva fecha/historial y bloquea 5h", async () => {
    const { db, rows, ciclos, eventos } = crearDbCompletaEnMemoria();
    const inicioHistorico = new Date("2026-11-29T00:18:21Z");
    const fechaProgramadaST1421 = new Date("2026-11-30T15:00:00Z");
    const ahoraReg = new Date("2026-11-29T16:35:00Z");

    await iniciarLecturaAtencion({
      ticketId: "tk_st1421",
      tecnicoId: "tec_sergio",
      usuarioId: "usr_sergio",
      ahora: inicioHistorico,
      db,
    });

    const reg = await regularizarCronometroReprogramadoHistorico({
      ticket: {
        id: "tk_st1421",
        codigo: "ST-1421",
        tipo: "CAMBIO_DOMICILIO",
        estado: "LEIDO",
        programadoEn: fechaProgramadaST1421,
      },
      session: { id: "usr_sup_1", rol: "SUPERVISOR", nombre: "Ana Supervisor" },
      confirmarRegularizacion: true,
      motivo: "Ticket ST-1421 ya reprogramado al 2026-11-30 antes del despliegue",
      evidencia: "Evento CONFIRMACION_VISITA_INVALIDADA del 2026-11-29T14:11:05Z",
      ahora: ahoraReg,
      db,
    });

    assert.equal(reg.ok, true);
    if (reg.ok) {
      assert.equal(reg.cicloArchivado, 1);
      assert.equal(reg.cronometro.estado, "REPROGRAMADO");
      assert.equal(reg.cronometro.alerta, "NORMAL");
      assert.equal(reg.cronometro.programadoEnCiclo, fechaProgramadaST1421.toISOString());
    }
    assert.equal(ciclos.length, 1);
    assert.ok(eventos.some((e) => e.accion === ACCION_EVENTO_REGULARIZACION_HISTORICA));

    // Confirmar que ya NO genera solicitud automática de 5 horas
    const eval5h = await generarSolicitudReprogramacion5hSiAplica({
      ticket: {
        id: "tk_st1421",
        codigo: "ST-1421",
        tipo: "CAMBIO_DOMICILIO",
        estado: "LEIDO",
        tecnicoId: "tec_sergio",
        tecnicoNombre: "SERGIO",
        ordenIniciada: false,
        ordenFinalizada: false,
        cronometro: rows.get("tk_st1421") ?? null,
      },
      actorUsuarioId: "usr_sup_1",
      ahora: new Date(ahoraReg.getTime() + 6 * 3600 * 1000),
      db,
      notificar: async () => ({ ok: true as const }),
    });
    assert.equal(eval5h.creada, false);
  });

  it("A10) Rechaza regularización histórica por usuarios no autorizados o sin confirmación explícita", async () => {
    const { db } = crearDbCompletaEnMemoria();
    assert.equal(autorizarRegularizacionHistorica(null).ok, false);
    const techAuth = autorizarRegularizacionHistorica({ id: "u1", rol: "TECNICO", nombre: "Sergio" });
    assert.equal(techAuth.ok, false);
    if (!techAuth.ok) assert.equal(techAuth.status, 403);

    const sinConfirm = await regularizarCronometroReprogramadoHistorico({
      ticket: {
        id: "tk_st1421",
        codigo: "ST-1421",
        tipo: "CAMBIO_DOMICILIO",
        estado: "LEIDO",
        programadoEn: new Date("2026-11-30T15:00:00Z"),
      },
      session: { id: "usr_admin", rol: "ADMIN", nombre: "Admin" },
      confirmarRegularizacion: false,
      motivo: "Motivo válido",
      evidencia: "Evidencia válida",
      ahora: new Date("2026-11-29T16:35:00Z"),
      db,
    });
    assert.equal(sinConfirm.ok, false);
    if (!sinConfirm.ok) assert.equal(sinConfirm.status, 400);
  });

  it("A11) Reintentos múltiples tras commit no duplican notificaciones ni solicitudes", async () => {
    const { db, rows, solicitudes } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T08:00:00Z");
    const t5h = new Date(t0.getTime() + 315 * 60 * 1000);
    let notifCount = 0;

    await iniciarLecturaAtencion({
      ticketId: "tk_retry",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    for (let i = 0; i < 4; i++) {
      await generarSolicitudReprogramacion5hSiAplica({
        ticket: {
          id: "tk_retry",
          codigo: "ST-RET-1",
          tipo: "SOPORTE",
          estado: "LEIDO",
          tecnicoId: "tec_1",
          tecnicoNombre: "Sergio",
          ordenIniciada: false,
          ordenFinalizada: false,
          cronometro: rows.get("tk_retry") ?? null,
        },
        actorUsuarioId: "usr_sup",
        ahora: new Date(t5h.getTime() + i * 60_000),
        db,
        notificar: async () => {
          notifCount++;
          return { ok: true as const };
        },
      });
    }
    assert.equal(solicitudes.size, 1);
    assert.equal(notifCount, 1);
  });

  it("A12) Validación segura del secreto Bearer con timingSafeEqual y orden determinístico", () => {
    assert.equal(verificarBearerSecretoSeguro("Bearer secreto-super-seguro", "secreto-super-seguro"), true);
    assert.equal(verificarBearerSecretoSeguro("Bearer secreto-super-segurX", "secreto-super-seguro"), false);
    assert.equal(verificarBearerSecretoSeguro("Bearer corto", "secreto-super-seguro"), false);
    assert.equal(verificarBearerSecretoSeguro("", "secreto-super-seguro"), false);
    assert.equal(verificarBearerSecretoSeguro("Bearer x", null), false);

    const routeCode = readFileSync(
      path.join(process.cwd(), "src", "app", "api", "tickets", "atencion-5h", "evaluar", "route.ts"),
      "utf8"
    );
    assert.match(routeCode, /verificarBearerSecretoSeguro/);
    assert.match(routeCode, /SUPERVISOR.*ADMIN/);

    const authCronCode = readFileSync(
      path.join(process.cwd(), "src", "lib", "cronometro-atencion", "auth-cron.ts"),
      "utf8"
    );
    assert.match(authCronCode, /timingSafeEqual/);

    const servicioCode = readFileSync(
      path.join(process.cwd(), "src", "lib", "cronometro-atencion", "servicio.ts"),
      "utf8"
    );
    assert.match(servicioCode, /orderBy:\s*\{\s*iniciadoEn:\s*"asc"\s*\}/);
  });
});

describe("Protección de tickets con fecha programada futura (programadoEn > ahora)", () => {
  it("A) Ticket con programadoEn futuro y cronómetro ACTIVO > 5h: no genera solicitud, evento, notificación ni altera el cronómetro", async () => {
    const { db, rows, solicitudes, eventos } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-28T09:00:00Z");
    const ahora = new Date("2026-11-29T12:00:00Z"); // > 27 horas activo
    const programadoFuturo = new Date("2026-12-01T15:00:00Z");

    await iniciarLecturaAtencion({
      ticketId: "tk_futuro",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    const cronAntes = { ...rows.get("tk_futuro")! };
    let notifCount = 0;

    const res = await generarSolicitudReprogramacion5hSiAplica({
      ticket: {
        id: "tk_futuro",
        codigo: "ST-FUT-1",
        tipo: "SOPORTE",
        estado: "LEIDO",
        tecnicoId: "tec_1",
        tecnicoNombre: "Sergio",
        ordenIniciada: false,
        ordenFinalizada: false,
        programadoEn: programadoFuturo,
        cronometro: rows.get("tk_futuro") ?? null,
      },
      actorUsuarioId: "usr_sup",
      ahora,
      db,
      notificar: async () => {
        notifCount++;
        return { ok: true as const };
      },
    });

    assert.equal(res.creada, false);
    assert.equal(res.yaExistia, false);
    assert.equal(solicitudes.size, 0);
    assert.equal(
      eventos.filter((e) => e.accion === ACCION_EVENTO_SOLICITUD_REPROGRAMACION_5H_AUTO).length,
      0
    );
    assert.equal(notifCount, 0);

    const cronDespues = rows.get("tk_futuro")!;
    assert.equal(cronDespues.estado, ESTADO_CRON_DB_ACTIVO);
    assert.equal(cronDespues.alerta5hGeneradaEn, null);
    assert.equal(cronDespues.pausadoEn, null);
    assert.equal(cronDespues.finalizadoEn, null);
    assert.equal(cronDespues.iniciadoEn.getTime(), cronAntes.iniciadoEn.getTime());
  });

  it("B) Ticket con programadoEn igual a ahora: se evalúa normalmente", async () => {
    const { db, rows, solicitudes } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T06:00:00Z");
    const ahora = new Date("2026-11-29T11:30:00Z"); // 5h 30m
    let notifCount = 0;

    await iniciarLecturaAtencion({
      ticketId: "tk_igual",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    const evalDirecta = evaluarLimiteEspera5h({
      tipo: "SOPORTE",
      estadoTicket: "LEIDO",
      ordenIniciada: false,
      ordenFinalizada: false,
      programadoEn: new Date(ahora.getTime()),
      cronometro: rows.get("tk_igual"),
      ahoraMs: ahora.getTime(),
    });
    assert.equal(evalDirecta.aplica, true);

    const res = await generarSolicitudReprogramacion5hSiAplica({
      ticket: {
        id: "tk_igual",
        codigo: "ST-EQ-1",
        tipo: "SOPORTE",
        estado: "LEIDO",
        tecnicoId: "tec_1",
        tecnicoNombre: "Sergio",
        ordenIniciada: false,
        ordenFinalizada: false,
        programadoEn: new Date(ahora.getTime()),
        cronometro: rows.get("tk_igual") ?? null,
      },
      actorUsuarioId: "usr_sup",
      ahora,
      db,
      notificar: async () => {
        notifCount++;
        return { ok: true as const };
      },
    });

    assert.equal(res.creada, true);
    assert.equal(solicitudes.size, 1);
    assert.equal(notifCount, 1);
  });

  it("C) Ticket con programadoEn pasado: se evalúa normalmente", async () => {
    const { db, rows, solicitudes } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-29T05:00:00Z");
    const programadoPasado = new Date("2026-11-29T08:00:00Z");
    const ahora = new Date("2026-11-29T10:30:00Z"); // 5h 30m
    let notifCount = 0;

    await iniciarLecturaAtencion({
      ticketId: "tk_pasado",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    const evalDirecta = evaluarLimiteEspera5h({
      tipo: "SOPORTE",
      estadoTicket: "LEIDO",
      ordenIniciada: false,
      ordenFinalizada: false,
      programadoEn: programadoPasado,
      cronometro: rows.get("tk_pasado"),
      ahoraMs: ahora.getTime(),
    });
    assert.equal(evalDirecta.aplica, true);

    const res = await generarSolicitudReprogramacion5hSiAplica({
      ticket: {
        id: "tk_pasado",
        codigo: "ST-PAS-1",
        tipo: "SOPORTE",
        estado: "LEIDO",
        tecnicoId: "tec_1",
        tecnicoNombre: "Sergio",
        ordenIniciada: false,
        ordenFinalizada: false,
        programadoEn: programadoPasado,
        cronometro: rows.get("tk_pasado") ?? null,
      },
      actorUsuarioId: "usr_sup",
      ahora,
      db,
      notificar: async () => {
        notifCount++;
        return { ok: true as const };
      },
    });

    assert.equal(res.creada, true);
    assert.equal(solicitudes.size, 1);
    assert.equal(notifCount, 1);
  });

  it("D) Ticket futuro evaluado repetidamente: no genera duplicados ni modifica marcas de alerta", async () => {
    const { db, rows, solicitudes, eventos } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-28T08:00:00Z");
    const programadoFuturo = new Date("2026-12-03T16:00:00Z");
    let notifCount = 0;

    await iniciarLecturaAtencion({
      ticketId: "tk_fut_rep",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    for (let i = 0; i < 5; i++) {
      const ahora = new Date("2026-11-29T12:00:00Z").getTime() + i * 5 * 60_000;
      const res = await generarSolicitudReprogramacion5hSiAplica({
        ticket: {
          id: "tk_fut_rep",
          codigo: "ST-FUT-REP",
          tipo: "SOPORTE",
          estado: "LEIDO",
          tecnicoId: "tec_1",
          tecnicoNombre: "Sergio",
          ordenIniciada: false,
          ordenFinalizada: false,
          programadoEn: programadoFuturo,
          cronometro: rows.get("tk_fut_rep") ?? null,
        },
        actorUsuarioId: "usr_sup",
        ahora: new Date(ahora),
        db,
        notificar: async () => {
          notifCount++;
          return { ok: true as const };
        },
      });
      assert.equal(res.creada, false);
    }

    assert.equal(solicitudes.size, 0);
    assert.equal(notifCount, 0);
    assert.equal(
      eventos.filter((e) => e.accion === ACCION_EVENTO_SOLICITUD_REPROGRAMACION_5H_AUTO).length,
      0
    );
    assert.equal(rows.get("tk_fut_rep")?.alerta5hGeneradaEn, null);
    assert.equal(rows.get("tk_fut_rep")?.estado, ESTADO_CRON_DB_ACTIVO);
  });

  it("E) Ambos procesos, evaluarLimiteEspera5h y evaluarSolicitudesReprogramacion5h, respetan la exclusión", async () => {
    const { db, rows, solicitudes, eventos } = crearDbCompletaEnMemoria();
    const t0 = new Date("2026-11-28T07:00:00Z");
    const ahora = new Date("2026-11-29T13:00:00Z");
    const programadoFuturo = new Date("2026-12-02T10:00:00Z");
    const programadoPasado = new Date("2026-11-29T10:00:00Z");

    await iniciarLecturaAtencion({
      ticketId: "tk_e_fut",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });
    await iniciarLecturaAtencion({
      ticketId: "tk_e_pas",
      tecnicoId: "tec_1",
      usuarioId: "usr_1",
      ahora: t0,
      db,
    });

    // 1. evaluarLimiteEspera5h excluye futuro y admite pasado
    assert.equal(
      evaluarLimiteEspera5h({
        tipo: "SOPORTE",
        estadoTicket: "LEIDO",
        ordenIniciada: false,
        ordenFinalizada: false,
        programadoEn: programadoFuturo,
        cronometro: rows.get("tk_e_fut"),
        ahoraMs: ahora.getTime(),
      }).aplica,
      false
    );
    assert.equal(
      evaluarLimiteEspera5h({
        tipo: "SOPORTE",
        estadoTicket: "LEIDO",
        ordenIniciada: false,
        ordenFinalizada: false,
        programadoEn: programadoPasado,
        cronometro: rows.get("tk_e_pas"),
        ahoraMs: ahora.getTime(),
      }).aplica,
      true
    );

    // 2. evaluarSolicitudesReprogramacion5h aplica filtro en where (OR: null / lte ahora)
    //    y además valida en servidor (defensa en profundidad incluso si el candidato futuro llegara)
    let capturedWhere: Record<string, unknown> | null = null;
    let notifCount = 0;

    const batchRes = await evaluarSolicitudesReprogramacion5h({
      ahora,
      actorUsuarioId: "usr_sup",
      db,
      notificar: async () => {
        notifCount++;
        return { ok: true as const };
      },
      findCandidatos: async ({ where, orderBy, take }) => {
        capturedWhere = where;
        assert.deepEqual(orderBy, { iniciadoEn: "asc" });
        assert.equal(take, 50);
        // Incluso devolviendo ambos registros, el futuro no debe generar solicitud ni mutar
        return [
          {
            ...rows.get("tk_e_fut")!,
            tecnico: { usuario: { nombre: "Sergio" } },
            ticket: {
              id: "tk_e_fut",
              codigo: "ST-E-FUT",
              tipo: "SOPORTE",
              estado: "LEIDO",
              tecnicoId: "tec_1",
              programadoEn: programadoFuturo,
              orden: null,
            },
          },
          {
            ...rows.get("tk_e_pas")!,
            tecnico: { usuario: { nombre: "Sergio" } },
            ticket: {
              id: "tk_e_pas",
              codigo: "ST-E-PAS",
              tipo: "SOPORTE",
              estado: "LEIDO",
              tecnicoId: "tec_1",
              programadoEn: programadoPasado,
              orden: null,
            },
          },
        ];
      },
    });

    assert.ok(capturedWhere);
    const ticketWhere = (capturedWhere as { ticket?: { OR?: unknown[] } }).ticket;
    assert.ok(Array.isArray(ticketWhere?.OR));
    assert.deepEqual(ticketWhere?.OR, [{ programadoEn: null }, { programadoEn: { lte: ahora } }]);

    assert.equal(batchRes.evaluados, 2);
    assert.equal(batchRes.creadas, 1);
    assert.equal(solicitudes.size, 1);
    assert.equal(Array.from(solicitudes.values()).some((s) => s.ticketId === "tk_e_fut"), false);
    assert.equal(Array.from(solicitudes.values()).some((s) => s.ticketId === "tk_e_pas"), true);
    assert.equal(notifCount, 1);
    assert.equal(rows.get("tk_e_fut")?.alerta5hGeneradaEn, null);
    assert.equal(rows.get("tk_e_fut")?.estado, ESTADO_CRON_DB_ACTIVO);
    assert.equal(
      eventos.filter(
        (e) =>
          e.ticketId === "tk_e_fut" &&
          e.accion === ACCION_EVENTO_SOLICITUD_REPROGRAMACION_5H_AUTO
      ).length,
      0
    );
  });
});

describe("Hotfix autenticación cron 5h — middleware y route handler", () => {
  const middlewarePath = path.join(process.cwd(), "src", "middleware.ts");
  const routePath = path.join(
    process.cwd(),
    "src",
    "app",
    "api",
    "tickets",
    "atencion-5h",
    "evaluar",
    "route.ts"
  );

  it("1) /api/tickets/atencion-5h/evaluar está permitida por middleware sin cookie y conserva rutas públicas existentes", () => {
    const mw = readFileSync(middlewarePath, "utf8");
    const m = mw.match(/const publicPaths\s*=\s*\[([\s\S]*?)\];/);
    assert.ok(m, "publicPaths debe existir en src/middleware.ts");
    const block = m[1];
    assert.match(block, /"\/api\/tickets\/atencion-5h\/evaluar"/);
    // Rutas públicas existentes conservadas sin regresión
    for (const ruta of [
      "/login",
      "/api/health",
      "/api/backup/cron",
      "/api/recordatorios/cron",
      "/api/confirmacion-visita/public",
    ]) {
      assert.ok(block.includes(`"${ruta}"`), `Ruta pública existente ${ruta} debe conservarse`);
    }
    // No convierte otros endpoints /api/tickets en públicos
    assert.equal(block.includes('"/api/tickets"'), false);
    assert.equal(block.includes('"/api/supervisor"'), false);
  });

  it("2) Bearer válido supera la verificación timingSafeEqual y puede llegar al route handler", () => {
    assert.equal(
      verificarBearerSecretoSeguro("Bearer cron-secret-prod-123", "cron-secret-prod-123"),
      true
    );
    const route = readFileSync(routePath, "utf8");
    assert.match(route, /verificarBearerSecretoSeguro\(auth,\s*secret\)/);
  });

  it("3) Bearer inválido devuelve false en verificación y el route handler responde 401", () => {
    assert.equal(
      verificarBearerSecretoSeguro("Bearer cron-secret-prod-999", "cron-secret-prod-123"),
      false
    );
    assert.equal(
      verificarBearerSecretoSeguro("Basic cron-secret-prod-123", "cron-secret-prod-123"),
      false
    );
    const route = readFileSync(routePath, "utf8");
    assert.match(route, /status:\s*401/);
  });

  it("4) Sin Bearer y sin sesión devuelve 401 (no es ruta anónima)", () => {
    assert.equal(verificarBearerSecretoSeguro("", "cron-secret-prod-123"), false);
    assert.equal(verificarBearerSecretoSeguro(null, "cron-secret-prod-123"), false);
    const route = readFileSync(routePath, "utf8");
    assert.match(route, /if\s*\(!esCronAutorizado\)/);
    assert.match(route, /getFullSession\(\)/);
    assert.match(route, /!session\s*\|\|\s*!\["SUPERVISOR",\s*"ADMIN"\]\.includes\(session\.rol\)/);
  });

  it("5-7) Fallback de sesión autoriza SUPERVISOR y ADMIN y rechaza otros roles (TECNICO, HELP_DESK, CLIENTE)", () => {
    const rolesPermitidos = ["SUPERVISOR", "ADMIN"];
    const autorizarFallback = (rol: string | null | undefined) =>
      Boolean(rol && rolesPermitidos.includes(rol));

    assert.equal(autorizarFallback("SUPERVISOR"), true);
    assert.equal(autorizarFallback("ADMIN"), true);
    assert.equal(autorizarFallback("TECNICO"), false);
    assert.equal(autorizarFallback("HELP_DESK"), false);
    assert.equal(autorizarFallback("CLIENTE"), false);
    assert.equal(autorizarFallback(null), false);

    const route = readFileSync(routePath, "utf8");
    assert.match(route, /\["SUPERVISOR",\s*"ADMIN"\]\.includes\(session\.rol\)/);
    // Verifica que no se imprima el secreto ni el header Authorization en logs
    assert.equal(/console\.(log|error|warn)\([^)]*(secret|auth|authorization)/i.test(route), false);
  });
});
