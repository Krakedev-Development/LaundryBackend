import { BadRequestException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';

const D = Prisma.Decimal;

export interface IncidentOrderItemSnapshot {
  id: string;
  quantity: number;
  unitPrice: Prisma.Decimal | string | number;
}

export interface IncidentOrderExtraSnapshot {
  id: string;
  price: Prisma.Decimal | string | number;
}

export interface IncidentAdjustmentCalculationInput {
  orderTotal: Prisma.Decimal | string | number;
  itemsSubtotal: Prisma.Decimal | string | number;
  extrasTotal: Prisma.Decimal | string | number;
  discount: Prisma.Decimal | string | number;
  items: IncidentOrderItemSnapshot[];
  extras: IncidentOrderExtraSnapshot[];
  itemChanges?: { orderItemId: string; newQuantity: number }[];
  removeExtraIds?: string[];
  discountAmount?: number;
}

export interface IncidentAdjustmentCalculationResult {
  itemsReduction: Prisma.Decimal;
  extrasReduction: Prisma.Decimal;
  directDiscount: Prisma.Decimal;
  effectiveReduction: Prisma.Decimal;
  newTotal: Prisma.Decimal;
  newItemsSubtotal: Prisma.Decimal;
  newExtrasTotal: Prisma.Decimal;
  newDiscount: Prisma.Decimal;
  itemUpdates: { id: string; newQuantity: number; deleteRow: boolean }[];
  removedExtraIds: string[];
}

/**
 * Calcula la reducción neta de un pedido a partir de cambios en cantidades de prendas,
 * extras removidos y/o un descuento directo por incidencia.
 */
export function computeIncidentReduction(
  input: IncidentAdjustmentCalculationInput,
): IncidentAdjustmentCalculationResult {
  let itemsReduction = new D(0);
  const itemUpdates: { id: string; newQuantity: number; deleteRow: boolean }[] = [];
  const seenItemIds = new Set<string>();

  for (const change of input.itemChanges ?? []) {
    if (seenItemIds.has(change.orderItemId)) {
      throw new BadRequestException('No repitas la misma prenda en los cambios.');
    }
    seenItemIds.add(change.orderItemId);
    const existing = input.items.find((i) => i.id === change.orderItemId);
    if (!existing) {
      throw new BadRequestException('Una prenda indicada no pertenece al pedido.');
    }
    if (change.newQuantity >= existing.quantity) {
      throw new BadRequestException(
        'Para modificar por incidencia, la nueva cantidad debe ser menor a la actual.',
      );
    }
    const deltaQty = existing.quantity - change.newQuantity;
    itemsReduction = itemsReduction.add(new D(existing.unitPrice).mul(deltaQty));
    itemUpdates.push({
      id: existing.id,
      newQuantity: change.newQuantity,
      deleteRow: change.newQuantity === 0,
    });
  }

  let extrasReduction = new D(0);
  const removedExtraIds: string[] = [];
  const seenExtraIds = new Set<string>();
  for (const extraId of input.removeExtraIds ?? []) {
    if (seenExtraIds.has(extraId)) continue;
    seenExtraIds.add(extraId);
    const existing = input.extras.find((e) => e.id === extraId);
    if (!existing) {
      throw new BadRequestException('Un extra indicado no pertenece al pedido.');
    }
    extrasReduction = extrasReduction.add(existing.price);
    removedExtraIds.push(extraId);
  }

  const directDiscount = new D(input.discountAmount ?? 0).toDecimalPlaces(2);
  if (directDiscount.lt(0)) {
    throw new BadRequestException('El descuento directo no puede ser negativo.');
  }

  const totalReduction = itemsReduction.add(extrasReduction).add(directDiscount);
  if (totalReduction.lte(0)) {
    throw new BadRequestException(
      'Debes indicar al menos un descuento o modificación que reduzca el pedido.',
    );
  }

  const currentTotal = new D(input.orderTotal);
  const effectiveReduction = Prisma.Decimal.min(currentTotal, totalReduction).toDecimalPlaces(2);
  const newTotal = currentTotal.sub(effectiveReduction).toDecimalPlaces(2);

  return {
    itemsReduction,
    extrasReduction,
    directDiscount,
    effectiveReduction,
    newTotal,
    newItemsSubtotal: Prisma.Decimal.max(new D(0), new D(input.itemsSubtotal).sub(itemsReduction)),
    newExtrasTotal: Prisma.Decimal.max(new D(0), new D(input.extrasTotal).sub(extrasReduction)),
    newDiscount: new D(input.discount).add(directDiscount),
    itemUpdates,
    removedExtraIds,
  };
}
