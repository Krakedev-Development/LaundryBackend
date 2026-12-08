import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bearer, bootApp, createUser, login, type TestApp } from '../helpers';
import { api, buildWorld, type World } from '../world';

let t: TestApp;
let w: World;

const as = (token: string) => bearer(token);

before(async () => {
  t = await bootApp();
  w = await buildWorld(t);
});
after(() => t.close());

describe('puntos y promociones reales', () => {
  it('filtra promociones para clientes y valida cupones por vigencia, monto, límite y primera orden', async () => {
    const promo = (
      await t.http
        .post(`${api}/catalog/promotions`)
        .set(as(w.admin))
        .send({
          name: 'Bienvenida',
          code: 'BIENVENIDO2',
          discountType: 'PERCENTAGE',
          discountValue: 15,
          minOrderAmount: 10,
          maxUses: 5,
          maxUsesPerCustomer: 1,
          firstOrderOnly: true,
        })
        .expect(201)
    ).body;
    assert.equal(promo.firstOrderOnly, true);

    await t.http
      .post(`${api}/catalog/promotions`)
      .set(as(w.admin))
      .send({
        code: 'VENCIDA',
        discountType: 'FIXED',
        discountValue: 3,
        validFrom: '2020-01-01T00:00:00.000Z',
        validUntil: '2020-01-02T00:00:00.000Z',
      })
      .expect(201);

    const c = await w.newClient('promo.client@test.local');
    const cList = (
      await t.http.get(`${api}/catalog/promotions`).set(as(c.token)).expect(200)
    ).body;
    assert.ok(cList.some((p: { code: string }) => p.code === 'BIENVENIDO2'));
    assert.ok(!cList.some((p: { code: string }) => p.code === 'VENCIDA'));

    const adminList = (
      await t.http.get(`${api}/catalog/promotions`).set(as(w.admin)).expect(200)
    ).body;
    assert.ok(adminList.some((p: { code: string }) => p.code === 'VENCIDA'));

    // Monto mínimo no alcanzado -> 422.
    await t.http
      .post(`${api}/catalog/promotions/validate`)
      .set(as(c.token))
      .send({ code: 'BIENVENIDO2', subtotal: 5 })
      .expect(422);

    // Monto válido -> 201 con descuento estimado.
    const valid = (
      await t.http
        .post(`${api}/catalog/promotions/validate`)
        .set(as(c.token))
        .send({ code: 'bienvenido2', subtotal: 20 })
        .expect(201)
    ).body;
    assert.equal(valid.valid, true);
    assert.equal(valid.estimatedDiscount, 3);

    // Usar la promoción en primera orden -> funciona.
    await t.http
      .post(`${api}/orders`)
      .set(as(c.token))
      .send({
        facilityId: w.facilityId,
        mode: 'HOME_HOME',
        pickupAddressId: c.addressId,
        pickupSlotId: await w.slot('DRIVER_PICKUP'),
        items: [{ garmentId: w.garmentId, serviceId: w.serviceId, quantity: 3 }],
        promotionCode: 'BIENVENIDO2',
      })
      .expect(201);

    // Ya no aplica en segunda orden.
    await t.http
      .post(`${api}/catalog/promotions/validate`)
      .set(as(c.token))
      .send({ code: 'BIENVENIDO2', subtotal: 20 })
      .expect(422);
    await t.http
      .post(`${api}/orders`)
      .set(as(c.token))
      .send({
        facilityId: w.facilityId,
        mode: 'HOME_HOME',
        pickupAddressId: c.addressId,
        pickupSlotId: await w.slot('DRIVER_PICKUP'),
        items: [{ garmentId: w.garmentId, serviceId: w.serviceId, quantity: 3 }],
        promotionCode: 'BIENVENIDO2',
      })
      .expect(422);
  });

  it('ajuste manual de puntos, consulta en directorio/me y generación de crédito o cupón al aprobar canje', async () => {
    const c = await w.newClient('rewards.real@test.local');
    const other = await w.newClient('rewards.other@test.local');

    // Supervisor no puede ajustar puntos (403); negativo por debajo de 0 -> 409.
    await t.http
      .post(`${api}/points/adjust`)
      .set(as(w.supervisor))
      .send({ customerId: c.customerId, points: 50, reason: 'No autorizado' })
      .expect(403);
    await t.http
      .post(`${api}/points/adjust`)
      .set(as(w.admin))
      .send({ customerId: c.customerId, points: -10, reason: 'Negativo' })
      .expect(409);

    const adj = (
      await t.http
        .post(`${api}/points/adjust`)
        .set(as(w.admin))
        .send({ customerId: c.customerId, points: 500, reason: 'Bono bienvenida' })
        .expect(201)
    ).body;
    assert.equal(adj.balance, 500);

    const me = (await t.http.get(`${api}/auth/me`).set(as(c.token)).expect(200)).body;
    assert.equal(me.pointsBalance, 500);

    const dir = (await t.http.get(`${api}/customers`).set(as(w.admin)).expect(200)).body;
    const row = dir.find((r: { id: string }) => r.id === c.customerId);
    assert.equal(row.pointsBalance, 500);

    const ledger = (
      await t.http.get(`${api}/customers/${c.customerId}/points`).set(as(w.admin)).expect(200)
    ).body;
    assert.equal(ledger.balance, 500);
    assert.equal(ledger.entries[0].note, 'Bono bienvenida');

    // Recompensa con crédito en billetera.
    const walletReward = (
      await t.http
        .post(`${api}/catalog/rewards`)
        .set(as(w.admin))
        .send({
          title: 'Crédito $5 en Billetera',
          pointsCost: 100,
          fulfillmentType: 'WALLET_CREDIT',
          walletCreditAmount: 5,
        })
        .expect(201)
    ).body;

    // Recompensa con cupón personal.
    const couponReward = (
      await t.http
        .post(`${api}/catalog/rewards`)
        .set(as(w.admin))
        .send({
          title: 'Cupón $4 de descuento',
          pointsCost: 150,
          fulfillmentType: 'PROMO_COUPON',
          couponDiscountType: 'FIXED',
          couponDiscountValue: 4,
          couponMinOrderAmount: 5,
          couponValidityDays: 15,
        })
        .expect(201)
    ).body;

    const red1 = (
      await t.http
        .post(`${api}/points/redeem`)
        .set(as(c.token))
        .send({ rewardId: walletReward.id })
        .expect(201)
    ).body;
    const red2 = (
      await t.http
        .post(`${api}/points/redeem`)
        .set(as(c.token))
        .send({ rewardId: couponReward.id })
        .expect(201)
    ).body;

    const staffList = (
      await t.http.get(`${api}/redemptions`).set(as(w.admin)).expect(200)
    ).body;
    assert.ok(
      staffList.some(
        (r: { id: string; customer?: { user?: { name?: string } } }) =>
          r.id === red1.id && Boolean(r.customer?.user?.name),
      ),
    );

    // Aprobar walletReward -> acredita $5 en billetera.
    const approvedWallet = (
      await t.http
        .post(`${api}/redemptions/${red1.id}/review`)
        .set(as(w.admin))
        .send({ approve: true })
        .expect(201)
    ).body;
    assert.equal(Number(approvedWallet.walletCreditAmount), 5);
    const walletAfter = (
      await t.http.get(`${api}/wallet`).set(as(c.token)).expect(200)
    ).body;
    assert.equal(Number(walletAfter.balance), 5);

    // Aprobar couponReward -> genera cupón personal CANJE-... utilizable solo por `c`.
    const approvedCoupon = (
      await t.http
        .post(`${api}/redemptions/${red2.id}/review`)
        .set(as(w.admin))
        .send({ approve: true })
        .expect(201)
    ).body;
    const personalCode = approvedCoupon.generatedPromoCode as string;
    assert.ok(personalCode.startsWith('CANJE-'));
    const myRedemptions = async () => (await t.http.get(`${api}/redemptions`).set(as(c.token)).expect(200)).body;
    assert.equal((await myRedemptions()).find((r: { id: string }) => r.id === red2.id).couponStatus, 'AVAILABLE');
    await t.http.post(`${api}/redemptions/${red2.id}/review`).set(as(w.admin)).send({ approve: true }).expect(409);

    // Otro cliente no puede validar ni usar ese cupón personal (404).
    await t.http
      .post(`${api}/catalog/promotions/validate`)
      .set(as(other.token))
      .send({ code: personalCode, subtotal: 10 })
      .expect(404);

    // El cliente dueño sí lo valida y lo aplica en una orden.
    await t.http
      .post(`${api}/catalog/promotions/validate`)
      .set(as(c.token))
      .send({ code: personalCode, subtotal: 10 })
      .expect(201);
    const ord = (
      await t.http
        .post(`${api}/orders`)
        .set(as(c.token))
        .send({
          facilityId: w.facilityId,
          mode: 'HOME_HOME',
          pickupAddressId: c.addressId,
          pickupSlotId: await w.slot('DRIVER_PICKUP'),
          items: [{ garmentId: w.garmentId, serviceId: w.serviceId, quantity: 2 }],
          promotionCode: personalCode,
        })
        .expect(201)
    ).body;
    assert.equal(ord.discount, '4');
    assert.equal((await myRedemptions()).find((r: { id: string }) => r.id === red2.id).couponStatus, 'USED');

    // Al tener maxUses: 1, un segundo intento con el cupón personal falla (422).
    await t.http
      .post(`${api}/catalog/promotions/validate`)
      .set(as(c.token))
      .send({ code: personalCode, subtotal: 10 })
      .expect(422);

    // Otro canje de la misma recompensa tiene su propio código y no hereda el uso anterior.
    const second = (await t.http.post(`${api}/points/redeem`).set(as(c.token)).send({ rewardId: couponReward.id }).expect(201)).body;
    const secondApproved = (await t.http.post(`${api}/redemptions/${second.id}/review`).set(as(w.admin)).send({ approve: true }).expect(201)).body;
    assert.notEqual(secondApproved.generatedPromoCode, personalCode);
    const history = await myRedemptions();
    assert.equal(history.find((r: { id: string }) => r.id === red2.id).generatedPromoCode, personalCode);
    assert.equal(history.find((r: { id: string }) => r.id === second.id).couponStatus, 'AVAILABLE');
    await t.http.post(`${api}/catalog/promotions/validate`).set(as(c.token)).send({ code: secondApproved.generatedPromoCode, subtotal: 10 }).expect(201);
    const otherHistory = (await t.http.get(`${api}/redemptions`).set(as(other.token)).expect(200)).body;
    assert.ok(!otherHistory.some((r: { id: string }) => r.id === red2.id));

    // La disponibilidad de lectura respeta la misma exclusión de órdenes canceladas.
    await t.prisma.order.update({ where: { id: ord.id }, data: { status: 'CANCELLED' } });
    assert.equal((await myRedemptions()).find((r: { id: string }) => r.id === red2.id).couponStatus, 'AVAILABLE');
    await t.prisma.promotion.update({ where: { id: approvedCoupon.generatedPromotionId }, data: { active: false } });
    assert.equal((await myRedemptions()).find((r: { id: string }) => r.id === red2.id).couponStatus, 'UNAVAILABLE');
    await t.prisma.promotion.update({ where: { id: approvedCoupon.generatedPromotionId }, data: { active: true, validUntil: new Date(Date.now() - 86400000) } });
    assert.equal((await myRedemptions()).find((r: { id: string }) => r.id === red2.id).couponStatus, 'EXPIRED');
  });
});

describe('alcance del supervisor en puntos y canjes', () => {
  it('el supervisor solo ve y revisa puntos y canjes de clientes de su sede', async () => {
    const http = t.http;
    const own = await w.newClient('scope.own@test.local');
    const outside = await w.newClient('scope.out@test.local');
    // El cliente es de la sede donde tiene pedidos; `outside` no tiene ninguno.
    await w.order(own);

    for (const c of [own, outside]) {
      await http.post(`${api}/points/adjust`).set(as(w.admin))
        .send({ customerId: c.customerId, points: 200, reason: 'Saldo de prueba' }).expect(201);
    }
    const reward = (
      await http.post(`${api}/catalog/rewards`).set(as(w.admin))
        .send({ title: 'Recompensa alcance', pointsCost: 50 }).expect(201)
    ).body;
    const ownRed = (await http.post(`${api}/points/redeem`).set(as(own.token)).send({ rewardId: reward.id }).expect(201)).body;
    const outRed = (await http.post(`${api}/points/redeem`).set(as(outside.token)).send({ rewardId: reward.id }).expect(201)).body;

    // Canjes: el supervisor ve solo los de su sede; el administrador, todos.
    const supList = (await http.get(`${api}/redemptions`).set(as(w.supervisor)).expect(200)).body;
    const supIds = supList.map((r: { id: string }) => r.id);
    assert.ok(supIds.includes(ownRed.id));
    assert.ok(!supIds.includes(outRed.id));
    const adminIds = (await http.get(`${api}/redemptions`).set(as(w.admin)).expect(200)).body.map(
      (r: { id: string }) => r.id,
    );
    assert.ok(adminIds.includes(outRed.id));

    // Historial de puntos: fuera de su sede responde como si el cliente no existiera.
    await http.get(`${api}/customers/${own.customerId}/points`).set(as(w.supervisor)).expect(200);
    await http.get(`${api}/customers/${outside.customerId}/points`).set(as(w.supervisor)).expect(404);

    // Revisión: no puede aprobar canjes de otra sede, y el canje sigue pendiente.
    await http.post(`${api}/redemptions/${outRed.id}/review`).set(as(w.supervisor)).send({ approve: true }).expect(404);
    await http.post(`${api}/redemptions/${ownRed.id}/review`).set(as(w.supervisor)).send({ approve: true }).expect(201);
    const stillPending = await t.prisma.rewardRedemption.findUniqueOrThrow({ where: { id: outRed.id } });
    assert.equal(stillPending.status, 'PENDING');

    // Directorio: solo los clientes de su sede, con sus puntos.
    const dir = (await http.get(`${api}/customers`).set(as(w.supervisor)).expect(200)).body;
    const row = (id: string) => dir.find((r: { id: string }) => r.id === id);
    assert.equal(row(own.customerId).pointsBalance, 150);
    assert.equal(row(outside.customerId), undefined);
    const adminDir = (await http.get(`${api}/customers`).set(as(w.admin)).expect(200)).body;
    assert.equal(adminDir.find((r: { id: string }) => r.id === outside.customerId).pointsBalance, 150);

    // Un supervisor de otra sede no ve a ninguno de los dos.
    const facility = await t.prisma.facility.findUniqueOrThrow({ where: { id: w.facilityId } });
    const otherFacility = await t.prisma.facility.create({
      data: { zoneId: facility.zoneId, name: 'Sede alcance puntos', address: 'Av. Otra', latitude: 1, longitude: 1 },
    });
    const otherSup = await createUser(t, { email: 'sup-scope-points@test.local', password: 'Password123', role: 'SUPERVISOR' });
    await t.prisma.user.update({ where: { id: otherSup.id }, data: { facilityId: otherFacility.id } });
    const otherToken = await login(t, otherSup.email, 'Password123');
    const otherIds = (await http.get(`${api}/redemptions`).set(as(otherToken)).expect(200)).body.map(
      (r: { id: string }) => r.id,
    );
    assert.ok(!otherIds.includes(ownRed.id) && !otherIds.includes(outRed.id));
    await http.get(`${api}/customers/${own.customerId}/points`).set(as(otherToken)).expect(404);
    const otherDir = (await http.get(`${api}/customers`).set(as(otherToken)).expect(200)).body;
    assert.ok(!otherDir.some((r: { id: string }) => r.id === own.customerId || r.id === outside.customerId));
  });
});

describe('fotos en promociones y notificaciones de negocio', () => {
  it('sube, sirve públicamente y elimina foto de promoción y notifica promociones, billetera y membresía', async () => {
    const http = t.http;
    const c = await w.newClient('promo.photo@test.local');

    const promoRes = await http
      .post(`${api}/catalog/promotions`)
      .set(as(w.admin))
      .send({
        code: 'FOTO25',
        name: 'Promo con Banner',
        description: 'Descuento con imagen',
        discountType: 'PERCENTAGE',
        discountValue: 25,
      })
      .expect(201);
    const promoId = promoRes.body.id as string;
    assert.equal(promoRes.body.hasImage, false);
    assert.equal(promoRes.body.imageUrl, null);
    assert.equal('imageData' in promoRes.body, false);

    // Subida de archivo no válido -> 400
    await http
      .put(`${api}/catalog/promotions/${promoId}/image`)
      .set(as(w.admin))
      .attach('file', Buffer.from('not-an-image'), {
        filename: 'bad.txt',
        contentType: 'text/plain',
      })
      .expect(400);

    // Subida de PNG válido -> 200 y URL pública funciona sin token
    const tinyPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
      0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
      0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
      0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const uploaded = await http
      .put(`${api}/catalog/promotions/${promoId}/image`)
      .set(as(w.admin))
      .attach('file', tinyPng, { filename: 'banner.png', contentType: 'image/png' })
      .expect(200);
    assert.equal(uploaded.body.hasImage, true);
    assert.ok(String(uploaded.body.imageUrl).includes(`/catalog/promotions/${promoId}/image`));
    assert.equal('imageData' in uploaded.body, false);

    const listClient = await http.get(`${api}/catalog/promotions`).set(as(c.token)).expect(200);
    const listedPromo = listClient.body.find((p: { id: string }) => p.id === promoId);
    assert.equal(listedPromo.hasImage, true);
    assert.equal('imageData' in listedPromo, false);

    const imgRes = await http.get(`${api}/catalog/promotions/${promoId}/image`).expect(200);
    assert.equal(imgRes.headers['content-type'], 'image/png');

    // Abono manual en billetera y asignación de membresía generan notificaciones al cliente
    await http
      .post(`${api}/wallet/credits`)
      .set(as(w.admin))
      .send({ customerId: c.customerId, amount: 30, reference: 'BONO-TEST' })
      .expect(201);

    const planRes = await http
      .post(`${api}/catalog/memberships`)
      .set(as(w.admin))
      .send({
        name: 'Plan Notif Test',
        priceMonthly: 15,
        garmentDiscountPercent: 10,
        benefits: ['10% de descuento'],
      })
      .expect(201);
    await http
      .put(`${api}/customers/${c.customerId}/membership`)
      .set(as(w.admin))
      .send({ planId: planRes.body.id })
      .expect(200);

    const inbox = await http.get(`${api}/notifications`).set(as(c.token)).expect(200);
    const categories = (inbox.body.data as Array<{ category: string }>).map((n) => n.category);
    assert.ok(categories.includes('PROMO'));
    assert.ok(categories.includes('WALLET'));
    assert.ok(categories.includes('MEMBERSHIP'));

    // Eliminar imagen -> 200 y GET imagen responde 404
    const deleted = await http
      .delete(`${api}/catalog/promotions/${promoId}/image`)
      .set(as(w.admin))
      .expect(200);
    assert.equal(deleted.body.hasImage, false);
    assert.equal(deleted.body.imageUrl, null);
    await http.get(`${api}/catalog/promotions/${promoId}/image`).expect(404);
  });

  it('guarda un encuadre por formato, lo entrega al cliente y lo borra con la imagen', async () => {
    const http = t.http;
    const c = await w.newClient('promo.crops@test.local');
    const crops = {
      banner: { zoom: 1.5, cx: 0.3, cy: 0.5 },
      card: { zoom: 1, cx: 0.5, cy: 0.4 },
    };
    const created = await http
      .post(`${api}/catalog/promotions`)
      .set(as(w.admin))
      .send({ code: 'ENCUADRE', name: 'Encuadres', discountType: 'PERCENTAGE', discountValue: 10, imageCrops: crops })
      .expect(201);
    assert.deepEqual(created.body.imageCrops, crops);
    const id = created.body.id as string;

    // Valores fuera de rango o campos desconocidos se rechazan.
    for (const imageCrops of [
      { banner: { zoom: 5, cx: 0.5, cy: 0.5 } },
      { card: { zoom: 1, cx: 1.2, cy: 0.5 } },
      { poster: { zoom: 1, cx: 0.5, cy: 0.5 } },
    ])
      await http.patch(`${api}/catalog/promotions/${id}`).set(as(w.admin)).send({ imageCrops }).expect(400);

    // Cambiar un formato no toca los otros campos; el cliente recibe los encuadres.
    const detail = { ...crops, detail: { zoom: 2, cx: 0.6, cy: 0.5 } };
    const updated = await http
      .patch(`${api}/catalog/promotions/${id}`)
      .set(as(w.admin))
      .send({ imageCrops: detail })
      .expect(200);
    assert.deepEqual(updated.body.imageCrops, detail);
    assert.equal(updated.body.name, 'Encuadres');
    const listed = (await http.get(`${api}/catalog/promotions`).set(as(c.token)).expect(200)).body.find(
      (p: { id: string }) => p.id === id,
    );
    assert.deepEqual(listed.imageCrops, detail);

    // Una edición sin imageCrops los conserva; null los quita.
    await http.patch(`${api}/catalog/promotions/${id}`).set(as(w.admin)).send({ name: 'Encuadres 2' }).expect(200);
    const kept = await http.get(`${api}/catalog/promotions`).set(as(w.admin)).expect(200);
    assert.deepEqual(kept.body.find((p: { id: string }) => p.id === id).imageCrops, detail);
    const cleared = await http
      .patch(`${api}/catalog/promotions/${id}`)
      .set(as(w.admin))
      .send({ imageCrops: null })
      .expect(200);
    assert.equal(cleared.body.imageCrops, null);

    // Al eliminar la imagen, los encuadres dejan de aplicar.
    await http.patch(`${api}/catalog/promotions/${id}`).set(as(w.admin)).send({ imageCrops: crops }).expect(200);
    const noImage = await http.delete(`${api}/catalog/promotions/${id}/image`).set(as(w.admin)).expect(200);
    assert.equal(noImage.body.imageCrops, null);
  });
});
