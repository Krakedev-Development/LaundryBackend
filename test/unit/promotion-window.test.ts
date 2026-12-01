import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { promotionIsCurrent } from '../../src/catalog/promotion-window';

const TZ = 'America/Guayaquil'; // UTC-5
const local = (iso: string) => new Date(`${iso}-05:00`);
// Como la guarda la web: fechas del calendario a medianoche UTC.
const december = {
  validFrom: new Date('2026-12-01T00:00:00.000Z'),
  validUntil: new Date('2026-12-31T00:00:00.000Z'),
};

describe('vigencia de promociones', () => {
  it('el último día vale completo en la hora local', () => {
    assert.equal(promotionIsCurrent(december, local('2026-12-31T00:30:00'), TZ), true);
    assert.equal(promotionIsCurrent(december, local('2026-12-31T23:59:00'), TZ), true);
    assert.equal(promotionIsCurrent(december, local('2027-01-01T00:00:00'), TZ), false);
  });

  it('el primer día no empieza la noche anterior', () => {
    assert.equal(promotionIsCurrent(december, local('2026-11-30T20:00:00'), TZ), false);
    assert.equal(promotionIsCurrent(december, local('2026-12-01T00:00:00'), TZ), true);
  });

  it('las vigencias con hora exacta se comparan tal cual', () => {
    const coupon = {
      validFrom: new Date('2026-12-01T22:15:00.000Z'),
      validUntil: new Date('2026-12-31T22:15:00.000Z'),
    };
    assert.equal(promotionIsCurrent(coupon, new Date('2026-12-01T22:16:00.000Z'), TZ), true);
    assert.equal(promotionIsCurrent(coupon, new Date('2026-12-01T22:14:00.000Z'), TZ), false);
    assert.equal(promotionIsCurrent(coupon, new Date('2026-12-31T22:16:00.000Z'), TZ), false);
  });

  it('sin fechas siempre está vigente', () => {
    assert.equal(
      promotionIsCurrent({ validFrom: null, validUntil: null }, new Date(), TZ),
      true,
    );
  });
});
