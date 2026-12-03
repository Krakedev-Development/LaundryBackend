-- Cifrado en reposo y retencion de los documentos de verificacion.
-- Las filas existentes quedan marcadas como no cifradas; `pnpm db:kyc:encrypt` las cifra.
ALTER TABLE "KycDocument" ALTER COLUMN "data" DROP NOT NULL,
ADD COLUMN     "encrypted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "purgedAt" TIMESTAMP(3);
