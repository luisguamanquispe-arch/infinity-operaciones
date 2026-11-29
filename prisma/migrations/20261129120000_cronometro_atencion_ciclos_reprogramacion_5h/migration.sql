-- Additive migration: ciclos del cronómetro de atención, pausa por reprogramación
-- y solicitudes automáticas de reprogramación al cumplirse 300 minutos (5h).
-- 100% compatible con tickets y cronómetros existentes (sin borrado ni alteración de datos previos).

ALTER TABLE "TicketCronometroAtencion"
  ADD COLUMN IF NOT EXISTS "cicloNumero" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "estado" TEXT NOT NULL DEFAULT 'ACTIVO',
  ADD COLUMN IF NOT EXISTS "pausadoEn" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "pausadoPorUsuarioId" TEXT,
  ADD COLUMN IF NOT EXISTS "pausadoMotivo" TEXT,
  ADD COLUMN IF NOT EXISTS "programadoEnCiclo" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "alerta5hGeneradaEn" TIMESTAMP(3);

-- Clasificar cronómetros históricos ya finalizados sin alterar fechas ni duraciones (idempotente).
UPDATE "TicketCronometroAtencion"
SET "estado" = 'FINALIZADO'
WHERE "finalizadoEn" IS NOT NULL
  AND "estado" = 'ACTIVO';

CREATE INDEX IF NOT EXISTS "TicketCronometroAtencion_estado_idx"
  ON "TicketCronometroAtencion"("estado");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'TicketCronometroAtencion_pausadoPorUsuarioId_fkey'
  ) THEN
    ALTER TABLE "TicketCronometroAtencion"
      ADD CONSTRAINT "TicketCronometroAtencion_pausadoPorUsuarioId_fkey"
      FOREIGN KEY ("pausadoPorUsuarioId") REFERENCES "Usuario"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "TicketCronometroAtencionCiclo" (
  "id" TEXT NOT NULL,
  "ticketId" TEXT NOT NULL,
  "cicloNumero" INTEGER NOT NULL,
  "tecnicoId" TEXT NOT NULL,
  "iniciadoPorUsuarioId" TEXT NOT NULL,
  "iniciadoEn" TIMESTAMP(3) NOT NULL,
  "finalizadoEn" TIMESTAMP(3) NOT NULL,
  "duracionSegundos" INTEGER NOT NULL,
  "motivoCierre" TEXT NOT NULL,
  "reprogramadoPorUsuarioId" TEXT,
  "reprogramadoMotivo" TEXT,
  "programadoEnAnterior" TIMESTAMP(3),
  "programadoEnNuevo" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "TicketCronometroAtencionCiclo_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "TicketCronometroAtencionCiclo_ticketId_cicloNumero_idx"
  ON "TicketCronometroAtencionCiclo"("ticketId", "cicloNumero");

CREATE INDEX IF NOT EXISTS "TicketCronometroAtencionCiclo_ticketId_createdAt_idx"
  ON "TicketCronometroAtencionCiclo"("ticketId", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'TicketCronometroAtencionCiclo_ticketId_fkey'
  ) THEN
    ALTER TABLE "TicketCronometroAtencionCiclo"
      ADD CONSTRAINT "TicketCronometroAtencionCiclo_ticketId_fkey"
      FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "SolicitudReprogramacionAtencion" (
  "id" TEXT NOT NULL,
  "ticketId" TEXT NOT NULL,
  "cicloNumero" INTEGER NOT NULL,
  "tecnicoId" TEXT,
  "estado" TEXT NOT NULL DEFAULT 'PENDIENTE',
  "minutosTranscurridos" INTEGER NOT NULL,
  "iniciadoEn" TIMESTAMP(3) NOT NULL,
  "generadaEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resueltaEn" TIMESTAMP(3),
  "resueltaPorUsuarioId" TEXT,
  "observacion" TEXT,

  CONSTRAINT "SolicitudReprogramacionAtencion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "SolicitudReprogramacionAtencion_ticketId_cicloNumero_key"
  ON "SolicitudReprogramacionAtencion"("ticketId", "cicloNumero");

CREATE INDEX IF NOT EXISTS "SolicitudReprogramacionAtencion_estado_generadaEn_idx"
  ON "SolicitudReprogramacionAtencion"("estado", "generadaEn");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'SolicitudReprogramacionAtencion_ticketId_fkey'
  ) THEN
    ALTER TABLE "SolicitudReprogramacionAtencion"
      ADD CONSTRAINT "SolicitudReprogramacionAtencion_ticketId_fkey"
      FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'SolicitudReprogramacionAtencion_resueltaPorUsuarioId_fkey'
  ) THEN
    ALTER TABLE "SolicitudReprogramacionAtencion"
      ADD CONSTRAINT "SolicitudReprogramacionAtencion_resueltaPorUsuarioId_fkey"
      FOREIGN KEY ("resueltaPorUsuarioId") REFERENCES "Usuario"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
