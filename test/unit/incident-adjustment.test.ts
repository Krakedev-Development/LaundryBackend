import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { computeIncidentReduction } from '../../src/incidents/incident-adjustment.util';

describe('computeIncidentReduction', () => {
  it('descuenta reducción parcial de prendas, extras removidos y descuento directo', () => {
    const res = computeIncidentReduction({
      orderTotal: '25.00',
      itemsSubtotal: '20.00',
      extrasTotal: '5.00',
      discount: '0.00',
      items: [
        { id: 'item-1', quantity: 3, unitPrice: '4.00' },
        { id: 'item-2', quantity: 2, unitPrice: '4.00' },
      ],
      extras: [{ id: 'extra-1', price: '5.00' }],
      itemChanges: [{ orderItemId: 'item-1', newQuantity: 1 }],
      removeExtraIds: ['extra-1'],
      discountAmount: 2,
    });

    assert.equal(res.itemsReduction.toString(), '8');
    assert.equal(res.extrasReduction.toString(), '5');
    assert.equal(res.directDiscount.toString(), '2');
    assert.equal(res.effectiveReduction.toString(), '15');
    assert.equal(res.newTotal.toString(), '10');
    assert.equal(res.newItemsSubtotal.toString(), '12');
    assert.equal(res.newExtrasTotal.toString(), '0');
    assert.equal(res.newDiscount.toString(), '2');
    assert.deepEqual(res.itemUpdates, [
      { id: 'item-1', newQuantity: 1, deleteRow: false },
    ]);
    assert.deepEqual(res.removedExtraIds, ['extra-1']);
  });

  it('marca deleteRow cuando la nueva cantidad es 0 y topa el descuento al total del pedido', () => {
    const res = computeIncidentReduction({
      orderTotal: '10.00',
      itemsSubtotal: '10.00',
      extrasTotal: '0.00',
      discount: '0.00',
      items: [{ id: 'item-1', quantity: 2, unitPrice: '5.00' }],
      extras: [],
      itemChanges: [{ orderItemId: 'item-1', newQuantity: 0 }],
      discountAmount: 5,
    });

    assert.equal(res.effectiveReduction.toString(), '10');
    assert.equal(res.newTotal.toString(), '0');
    assert.deepEqual(res.itemUpdates, [
      { id: 'item-1', newQuantity: 0, deleteRow: true },
    ]);
  });

  it('rechaza modificaciones sin reducción o con cantidad igual/mayor a la actual', () => {
    assert.throws(
      () =>
        computeIncidentReduction({
          orderTotal: '10.00',
          itemsSubtotal: '10.00',
          extrasTotal: '0.00',
          discount: '0.00',
          items: [{ id: 'item-1', quantity: 2, unitPrice: '5.00' }],
          extras: [],
        }),
      BadRequestException,
    );

    assert.throws(
      () =>
        computeIncidentReduction({
          orderTotal: '10.00',
          itemsSubtotal: '10.00',
          extrasTotal: '0.00',
          discount: '0.00',
          items: [{ id: 'item-1', quantity: 2, unitPrice: '5.00' }],
          extras: [],
          itemChanges: [{ orderItemId: 'item-1', newQuantity: 2 }],
        }),
      BadRequestException,
    );
  });
});
