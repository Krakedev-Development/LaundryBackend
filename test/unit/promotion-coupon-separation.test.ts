import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogService } from '../../src/catalog/catalog.service';
import { PointsService } from '../../src/points/points.service';

test('el catálogo público y administrativo excluye cupones personales', async () => {
  for (const role of ['CLIENT', 'ADMIN', 'SUPERVISOR', undefined]) {
    let where: any;
    const service = new CatalogService({
      promotion: { findMany: async (query: any) => { where = query.where; return []; } },
      customer: { findUnique: async () => ({ id: 'customer' }) },
      businessPolicy: { findFirst: async () => ({ timezone: 'America/Guayaquil' }) },
    } as never);
    assert.deepEqual(await service.listPromotions(role ? { id: 'user', role } as never : undefined), []);
    assert.equal(where.customerId, null, String(role));
  }
});

test('el canje mantiene su historial pero un cupón eliminado queda no disponible', async () => {
  const redemption = { id: 'r1', status: 'APPROVED', generatedPromotionId: null, generatedPromoCode: 'CANJE-A7EA0F3B' };
  const service = new PointsService({ rewardRedemption: { findMany: async () => [redemption] } } as never,
    { customerOf: async () => ({ id: 'customer' }) } as never, {} as never, {} as never);
  const result = await service.redemptions({ id: 'user', role: 'CLIENT' } as never);
  assert.equal(result[0].status, 'APPROVED');
  assert.equal(result[0].generatedPromoCode, redemption.generatedPromoCode);
  assert.equal((result[0] as any).couponStatus, 'UNAVAILABLE');
});

test('el cupón de puntos sigue siendo aplicable solo por su dueño desde Mis canjes', async () => {
  const coupon = { id: 'coupon', code: 'CANJE-NEW', customerId: 'owner', active: true,
    validFrom: null, validUntil: null, maxUses: 1, maxUsesPerCustomer: 1,
    firstOrderOnly: false, updatedAt: new Date(), imageMimeType: null };
  const service = new CatalogService({
    customer: { findUnique: async ({ where }: any) => ({ id: where.userId }) },
    promotion: { findUnique: async () => coupon },
    businessPolicy: { findFirst: async () => ({ timezone: 'America/Guayaquil' }) },
    order: { count: async () => 0 },
  } as never);
  const result = await service.validatePromotion({ id: 'owner', role: 'CLIENT' } as never, { code: coupon.code });
  assert.equal(result.valid, true);
  assert.equal(result.promotion.isPersonal, true);
  await assert.rejects(service.validatePromotion({ id: 'other', role: 'CLIENT' } as never, { code: coupon.code }));
});
