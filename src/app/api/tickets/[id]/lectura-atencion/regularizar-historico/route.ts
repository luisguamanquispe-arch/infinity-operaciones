import { NextResponse } from "next/server";
import { getFullSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  autorizarRegularizacionHistorica,
  regularizarCronometroReprogramadoHistorico,
} from "@/lib/cronometro-atencion/servicio";

/**
 * POST /api/tickets/[id]/lectura-atencion/regularizar-historico
 * Regularización explícita, controlada y auditable de tickets históricos que ya habían sido
 * reprogramados a una fecha futura antes del despliegue (ej. ST-1421).
 * Restringido estrictamente a SUPERVISOR o ADMIN.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getFullSession();
  const auth = autorizarRegularizacionHistorica(session);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as {
    confirmarRegularizacion?: unknown;
    motivo?: unknown;
    evidencia?: unknown;
  };

  const ticket = await prisma.ticket.findUnique({
    where: { id },
    select: {
      id: true,
      codigo: true,
      tipo: true,
      estado: true,
      programadoEn: true,
    },
  });

  if (!ticket) {
    return NextResponse.json({ error: "Ticket no encontrado" }, { status: 404 });
  }

  const res = await regularizarCronometroReprogramadoHistorico({
    ticket,
    session,
    confirmarRegularizacion: body.confirmarRegularizacion === true,
    motivo: typeof body.motivo === "string" ? body.motivo : "",
    evidencia: typeof body.evidencia === "string" ? body.evidencia : "",
  });

  if (!res.ok) {
    return NextResponse.json({ error: res.error }, { status: res.status });
  }

  return NextResponse.json({
    ok: true,
    cicloArchivado: res.cicloArchivado,
    duracionSegundos: res.duracionSegundos,
    cronometroAtencion: res.cronometro,
  });
}
