-- Base de las políticas existentes; conserva la acumulación histórica por dólar.
ALTER TABLE "BusinessPolicy"
ADD COLUMN "pointsCurrencyAmount" DECIMAL(12,2) NOT NULL DEFAULT 1;
ALTER TABLE "BusinessPolicy"
ADD CONSTRAINT "BusinessPolicy_pointsCurrencyAmount_positive"
CHECK ("pointsCurrencyAmount" > 0);
