import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getFullSession } from "@/lib/auth";

import { nombresTecnicosTicket, tecnicoAsignadoAlTicket, ticketIncludeTecnicos } from "@/lib/ticket-tecnicos";
import { whereTicketActivoEnLista, whereTicketNoAtendido } from "@/lib/ticket-antiguedad";
import { TIPO_NOVEDAD_LABELS } from "@/lib/novedad-ticket";
import { obtenerSiKpis } from "@/lib/soporte-infraestructura/stats";
import { alertaRiesgoBajaActiva } from "@/lib/motivo-tecnico/riesgo-baja";
import {
  derivarEstadoCronometroAtencion,
  puedeIniciarNuevoCicloReprogramado,
  ticketAdmiteCronometroAtencion,
} from "@/lib/cronometro-atencion/estado";
import { derivarVistaConfirmacionVisita } from "@/lib/confirmacion-visita/reglas";

export async function GET() {
  const session = await getFullSession();
  if (!session || !["SUPERVISOR", "ADMIN"].includes(session.rol)) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }

  // F4/E5: GET solo lectura — no sincronizar cierres en masa ni ejecutar escrituras.
  // La evaluación automática de 5h se ejecuta desde POST /api/tickets/atencion-5h/evaluar (cron).
  const now = new Date();
  const hoy = new Date(now);
  hoy.setHours(0, 0, 0, 0);
  const abiertosWhere = whereTicketActivoEnLista(undefined, now);
  const noAtendidosWhere = whereTicketNoAtendido(undefined, now);

  const [
    abiertos,
    cerrados,
    vencidos,
    noAtendidos,
    tecnicos,
    ticketsRecientes,
    soporteInfra,
    riesgoBajaRows,
    solicitudesReprog5hRows,
  ] = await Promise.all([
    prisma.ticket.count({
      where: abiertosWhere,
    }),
    prisma.ticket.count({
      where: { estado: "CERRADO", updatedAt: { gte: hoy } },
    }),
    prisma.ticket.count({
      where: whereTicketActivoEnLista({ slaVenceEn: { lt: now } }, now),
    }),
    prisma.ticket.count({
      where: noAtendidosWhere,
    }),
    prisma.tecnico.findMany({
      include: { usuario: true },
    }),
    prisma.ticket.findMany({
      where: abiertosWhere,
      include: {
        ...ticketIncludeTecnicos,
        eventos: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { accion: true, createdAt: true },
        },
        cronometroAtencion: {
          include: {
            iniciadoPor: { select: { nombre: true } },
            pausadoPor: { select: { nombre: true } },
            tecnico: { include: { usuario: { select: { nombre: true } } } },
          },
        },
        confirmacionVisita: true,
      },
      // Prioridad enum: ALTA < MEDIA < BAJA → asc = mayor prioridad primero.
      orderBy: [{ prioridad: "asc" }, { updatedAt: "desc" }, { id: "asc" }],
      take: 20,
    }),
    obtenerSiKpis(),
    prisma.ticket.findMany({
      where: {
        clienteRiesgoBaja: true,
        clienteRiesgoBajaResueltoEn: null,
      },
      include: {
        ...ticketIncludeTecnicos,
        cliente: { select: { nombre: true, sector: true } },
        clienteRiesgoBajaActivadoPor: { select: { nombre: true } },
      },
      orderBy: [{ prioridad: "asc" }, { createdAt: "asc" }],
      take: 30,
    }),
    prisma.solicitudReprogramacionAtencion.findMany({
      where: {
        estado: "PENDIENTE",
        ticket: { estado: { notIn: ["CERRADO", "FINALIZADO", "CANCELADO"] } },
      },
      include: {
        ticket: {
          include: {
            ...ticketIncludeTecnicos,
            cliente: { select: { nombre: true, sector: true } },
          },
        },
      },
      orderBy: { generadaEn: "desc" },
      take: 30,
    }),
  ]);

  const ordenesCerradas = await prisma.ordenServicio.findMany({
    where: {
      finalizadoEn: { gte: hoy },
      cronometro: { isNot: null },
    },
    include: { cronometro: true },
  });

  const tiempos = ordenesCerradas
    .map((o) => o.cronometro?.duracionSegundos || 0)
    .filter((t) => t > 0);

  const tiempoPromedio =
    tiempos.length > 0
      ? Math.round(tiempos.reduce((a, b) => a + b, 0) / tiempos.length / 60)
      : 0;

  const totalCerradosMes = await prisma.ticket.count({
    where: {
      estado: "CERRADO",
      updatedAt: { gte: new Date(now.getFullYear(), now.getMonth(), 1) },
    },
  });

  const primeraVisita = totalCerradosMes > 0 ? Math.round((cerrados / totalCerradosMes) * 100) : 0;

  const ticketIds = ticketsRecientes.map((t) => t.id);
  const novedadesPendientes =
    ticketIds.length > 0
      ? await prisma.novedadTicket.findMany({
          where: { ticketId: { in: ticketIds }, estado: "PENDIENTE" },
          select: { ticketId: true, tipo: true },
        })
      : [];
  const novedadPorTicket = new Map(novedadesPendientes.map((n) => [n.ticketId, n.tipo]));

  return NextResponse.json({
    serverNow: now.toISOString(),
    kpis: {
      abiertos,
      cerrados,
      vencidos,
      noAtendidos,
      tiempoPromedioMin: tiempoPromedio,
      primeraVisitaPct: primeraVisita,
      riesgoBaja: riesgoBajaRows.filter((t) =>
        alertaRiesgoBajaActiva({
          clienteRiesgoBaja: t.clienteRiesgoBaja,
          clienteRiesgoBajaResueltoEn: t.clienteRiesgoBajaResueltoEn,
        })
      ).length,
    },
    riesgoBaja: riesgoBajaRows
      .filter((t) =>
        alertaRiesgoBajaActiva({
          clienteRiesgoBaja: t.clienteRiesgoBaja,
          clienteRiesgoBajaResueltoEn: t.clienteRiesgoBajaResueltoEn,
        })
      )
      .map((t) => ({
        id: t.id,
        codigo: t.codigo,
        prioridad: t.prioridad,
        estado: t.estado,
        motivo: t.motivo,
        createdAt: t.createdAt.toISOString(),
        minutosDesdeCreacion: Math.max(
          0,
          Math.floor((now.getTime() - t.createdAt.getTime()) / 60_000)
        ),
        cliente: {
          nombre: t.cliente.nombre,
          sector: (t.cliente.sector || "").trim() || null,
        },
        tecnicosLabel: nombresTecnicosTicket(t),
        clienteRiesgoBajaMotivo: t.clienteRiesgoBajaMotivo,
        clienteRiesgoBajaActivadoEn: t.clienteRiesgoBajaActivadoEn?.toISOString() ?? null,
        activadoPorNombre: t.clienteRiesgoBajaActivadoPor?.nombre ?? null,
      })),
    soporteInfra,
    solicitudesReprogramacion5h: solicitudesReprog5hRows.map((s) => ({
      id: s.id,
      ticketId: s.ticketId,
      codigo: s.ticket.codigo,
      cicloNumero: s.cicloNumero,
      minutosTranscurridos: s.minutosTranscurridos,
      iniciadoEn: s.iniciadoEn.toISOString(),
      generadaEn: s.generadaEn.toISOString(),
      tecnicosLabel: nombresTecnicosTicket(s.ticket),
      cliente: {
        nombre: s.ticket.cliente.nombre,
        sector: (s.ticket.cliente.sector || "").trim() || null,
      },
      programadoEn: s.ticket.programadoEn?.toISOString() ?? null,
    })),
    tecnicos: tecnicos.map((t) => ({
      id: t.id,
      nombre: t.usuario.nombre,
      estado: t.estadoActual,
      lat: t.lat,
      lng: t.lng,
      telefono: t.telefono,
    })),
    tickets: ticketsRecientes.map((t) => {
      const tipoNovedad = novedadPorTicket.get(t.id);
      const motivoTexto = (t.motivo || t.descripcion || "").trim();
      const ultimoEvento = t.eventos[0] ?? null;
      const admiteAtencion = ticketAdmiteCronometroAtencion(t.tipo);
      const cronAtencion = admiteAtencion
        ? derivarEstadoCronometroAtencion(
            t.cronometroAtencion
              ? {
                  iniciadoEn: t.cronometroAtencion.iniciadoEn,
                  finalizadoEn: t.cronometroAtencion.finalizadoEn,
                  duracionSegundos: t.cronometroAtencion.duracionSegundos,
                  cicloNumero: t.cronometroAtencion.cicloNumero,
                  estado: t.cronometroAtencion.estado,
                  pausadoEn: t.cronometroAtencion.pausadoEn,
                  pausadoMotivo: t.cronometroAtencion.pausadoMotivo,
                  pausadoPorNombre: t.cronometroAtencion.pausadoPor?.nombre ?? null,
                  programadoEnCiclo: t.cronometroAtencion.programadoEnCiclo,
                  alerta5hGeneradaEn: t.cronometroAtencion.alerta5hGeneradaEn,
                  iniciadoPorNombre: t.cronometroAtencion.iniciadoPor?.nombre ?? null,
                  tecnicoNombre: t.cronometroAtencion.tecnico?.usuario?.nombre ?? null,
                }
              : null,
            now.getTime(),
            t.estado
          )
        : null;
      const puedeIniciarLectura =
        admiteAtencion &&
        Boolean(session.tecnicoId && tecnicoAsignadoAlTicket(t, session.tecnicoId)) &&
        (cronAtencion?.estado === "PENDIENTE_LECTURA" ||
          (cronAtencion?.estado === "REPROGRAMADO" &&
            puedeIniciarNuevoCicloReprogramado(cronAtencion.programadoEnCiclo, now.getTime())));
      return {
        id: t.id,
        codigo: t.codigo,
        tipo: t.tipo,
        prioridad: t.prioridad,
        estado: t.estado,
        clienteRiesgoBaja: alertaRiesgoBajaActiva({
          clienteRiesgoBaja: t.clienteRiesgoBaja,
          clienteRiesgoBajaResueltoEn: t.clienteRiesgoBajaResueltoEn,
        }),
        createdAt: t.createdAt.toISOString(),
        programadoEn: t.programadoEn?.toISOString() ?? null,
        motivo: motivoTexto || null,
        ultimaActividad: ultimoEvento
          ? {
              descripcion: ultimoEvento.accion.replace(/_/g, " "),
              fecha: ultimoEvento.createdAt.toISOString(),
            }
          : null,
        cronometroAtencion: cronAtencion,
        puedeIniciarLectura,
        confirmacionVisita: derivarVistaConfirmacionVisita(t, t.confirmacionVisita, now),
        cliente: {
          nombre: t.cliente.nombre,
          sector: (t.cliente.sector || "").trim() || null,
        },
        tecnicosLabel: nombresTecnicosTicket(t),
        novedadPendiente: Boolean(tipoNovedad),
        novedadLabel: tipoNovedad ? TIPO_NOVEDAD_LABELS[tipoNovedad] : null,
      };
    }),
  });
}
