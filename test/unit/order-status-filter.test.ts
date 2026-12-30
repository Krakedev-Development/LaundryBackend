import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { parseStatusFilter } from '../../src/orders/order-status-filter';

describe('parseStatusFilter', () => {
  it('con un solo estado devuelve el valor tal cual', () => {
    assert.equal(parseStatusFilter('INCIDENT'), 'INCIDENT');
  });
  it('con varios estados usa in sin duplicados', () => {
    assert.deepEqual(parseStatusFilter('INCIDENT,AT_FACILITY,INCIDENT'), {
      in: ['INCIDENT', 'AT_FACILITY'],
    });
  });
  it('rechaza estados desconocidos', () => {
    assert.throws(() => parseStatusFilter('NOPE'), BadRequestException);
    assert.throws(() => parseStatusFilter('INCIDENT,NOPE'), BadRequestException);
    assert.throws(() => parseStatusFilter('INCIDENT,'), BadRequestException);
  });
  it('rechaza mas de 20 valores', () => {
    assert.throws(() => parseStatusFilter(Array(21).fill('INCIDENT').join(',')), BadRequestException);
  });
});
