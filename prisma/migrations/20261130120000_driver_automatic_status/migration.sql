-- Estado automático del chofer: motivo y momento del último cambio.
ALTER TABLE "Driver" ADD COLUMN "statusReason" TEXT;
ALTER TABLE "Driver" ADD COLUMN "statusChangedAt" TIMESTAMP(3);
