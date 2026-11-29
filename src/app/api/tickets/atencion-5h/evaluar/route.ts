import { NextResponse } from "next/server";
import { getFullSession } from "@/lib/auth";
import { verificarBearerSecretoSeguro } from "@/lib/cronometro-atencion/auth-cron";
import { evaluarSolicitudesReprogramacion5h } from "@/lib/cronometro-atencion/servicio";

export const runtime = "nodejs";
export const maxDuration = 60;

function cronSecret(): string | null {
  const a = process.env.RECORDATORIO_CRON_SECRET?.trim();
  const b = process.env.BACKUP_CRON_SECRET?.trim();
  return a || b || null;
}

/**
 * POST /api/tickets/atencion-5h/evaluar
 * Evalúa tickets leídos con >= 300 min (5h) sin atención efectiva y genera
 * solicitudes automáticas de reprogramación de forma idempotente.
 * No altera alertas de informes de 15/30/60 min ni modifica fechas automáticamente.
 */
export async function POST(request: Request) {
  const secret = cronSecret();
  const auth = request.headers.get("authorization") || "";
  const esCronAutorizado = verificarBearerSecretoSeguro(auth, secret);

  let actorUsuarioId: string | undefined;
  if (!esCronAutorizado) {
    const session = await getFullSession();
    if (!session || !["SUPERVISOR", "ADMIN"].includes(session.rol)) {
      return NextResponse.json({ error: "No autorizado" }, { status: 401 });
    }
    actorUsuarioId = session.id;
  }

  try {
    const result = await evaluarSolicitudesReprogramacion5h({ actorUsuarioId });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 180) : "error";
    console.error("[atencion-5h/evaluar]", msg);
    return NextResponse.json(
      { error: "Error al evaluar solicitudes automáticas de reprogramación" },
      { status: 500 }
    );
  }
}
