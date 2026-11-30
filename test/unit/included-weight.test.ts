import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Prisma } from '../../src/generated/prisma/client';
import { coverWeight, planIncludedLb } from '../../src/customers/included-weight';

const D = (v: number | string) => new Prisma.Decimal(v);

describe('peso incluido de la membresía', () => {
  it('convierte el peso del plan a libras, hacia abajo', () => {
    assert.equal(planIncludedLb({ includedWeight: 10, weightUnit: 'KG' }).toString(), '22.04');
    assert.equal(planIncludedLb({ includedWeight: 12, weightUnit: 'LB' }).toString(), '12');
  });

  it('sin peso o con cero el plan no incluye nada', () => {
    assert.equal(planIncludedLb({ includedWeight: null, weightUnit: 'KG' }).toString(), '0');
    assert.equal(planIncludedLb({ includedWeight: 0, weightUnit: 'LB' }).toString(), '0');
  });

  it('cubre lo disponible sin pasar del peso del pedido', () => {
    assert.equal(coverWeight(D(10), D(12)).toString(), '10');
    assert.equal(coverWeight(D(10), D(2)).toString(), '2');
    assert.equal(coverWeight(D(10), D(0)).toString(), '0');
    assert.equal(coverWeight(D(10), D(-3)).toString(), '0');
  });
});
