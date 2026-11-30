-- Libras de cada pedido por peso cubiertas por el peso incluido de la membresía.
ALTER TABLE "Order" ADD COLUMN "includedWeightLb" DECIMAL(10,2);
