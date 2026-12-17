import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { bearer, bootApp, type TestApp } from '../helpers';
import { api, buildWorld, type Client, type World } from '../world';

let t: TestApp;
let w: World;
const image = Buffer.from('89504e470d0a1a0a00000000', 'hex');
const confirm = (id: string, version: number) => t.http.post(`${api}/orders/${id}/confirm-payment`)
  .set(bearer(w.admin)).send({ expectedVersion: version });
const review = async (id: string, proofId: string, decision = 'APPROVE') => t.http
  .post(`${api}/orders/${id}/transfer-proofs/${proofId}/review`).set(bearer(w.admin))
  .send({ expectedVersion: await w.version(id), decision, rejectionReason: decision === 'REJECT' ? 'Imagen incorrecta' : undefined });
const upload = async (c: Client, id: string) => (await t.http.put(`${api}/orders/${id}/transfer-proof`)
  .set(bearer(c.token)).attach('file', image, 'comprobante.png').expect(200)).body;

before(async () => { t = await bootApp(); w = await buildWorld(t); });
after(() => t.close());

it('la confirmación manual aprueba el comprobante y paga una sola vez', async () => {
  const c = await w.newClient('proof-confirm@test.local');
  const id = await w.order(c);
  const proof = await upload(c, id);
  const paid = (await confirm(id, await w.version(id)).expect(201)).body;
  assert.equal(paid.status, 'CONFIRMED');
  assert.equal(paid.paymentStatus, 'PAID');
  assert.equal((await t.prisma.transferProof.findUniqueOrThrow({ where: { id: proof.id } })).status, 'APPROVED');
  assert.equal(await t.prisma.ledgerEntry.count({ where: { orderId: id } }), 2);
  await review(id, proof.id).then(r => assert.equal(r.status, 409));
  await confirm(id, await w.version(id)).expect(409);
  assert.equal(await t.prisma.ledgerEntry.count({ where: { orderId: id } }), 2);
});

it('un comprobante antiguo de un pago manual saldado se verifica sin registrar dinero otra vez', async () => {
  const c = await w.newClient('proof-legacy@test.local');
  const id = await w.order(c);
  const order = await t.prisma.order.findUniqueOrThrow({ where: { id } });
  await confirm(id, await w.version(id)).expect(201);
  // Reproduce los datos que dejaba la implementación anterior: evidencia enviada antes de confirmar.
  const proof = await t.prisma.transferProof.create({ data: {
    orderId: id, customerId: c.customerId, amount: order.total, data: new Uint8Array(image),
    mimeType: 'image/png', sizeBytes: image.length, createdAt: order.createdAt,
  } });
  const ledgerBefore = await t.prisma.ledgerEntry.findMany({ where: { orderId: id }, orderBy: { id: 'asc' } });
  const result = await review(id, proof.id);
  assert.equal(result.status, 201);
  assert.equal(result.body.status, 'CONFIRMED');
  assert.equal(result.body.paymentStatus, 'PAID');
  assert.deepEqual(await t.prisma.ledgerEntry.findMany({ where: { orderId: id }, orderBy: { id: 'asc' } }), ledgerBefore);
  const approved = await t.prisma.transferProof.findUniqueOrThrow({ where: { id: proof.id } });
  assert.equal(approved.status, 'APPROVED');
  assert.ok(approved.reviewedById);
  assert.ok(approved.reviewedAt);
  assert.equal(await t.prisma.auditLog.count({ where: { entityId: proof.id, action: 'TRANSFER_PROOF_APPROVED' } }), 1);
  const wallet = await t.http.get(`${api}/wallet`).set(bearer(c.token)).expect(200);
  assert.equal(Number(wallet.body.balance), 0);
  assert.equal((await review(id, proof.id)).status, 409);
});

it('la aprobación directa paga y el rechazo permite subir otro comprobante', async () => {
  const c = await w.newClient('proof-review@test.local');
  const id = await w.order(c);
  const rejected = await upload(c, id);
  assert.equal((await review(id, rejected.id, 'REJECT')).status, 201);
  assert.equal(await t.prisma.ledgerEntry.count({ where: { orderId: id } }), 0);
  const proof = await upload(c, id);
  assert.equal((await review(id, proof.id)).status, 201);
  assert.equal((await t.prisma.transferProof.findUniqueOrThrow({ where: { id: proof.id } })).status, 'APPROVED');
  assert.equal(await t.prisma.ledgerEntry.count({ where: { orderId: id } }), 2);
});

it('no aprueba evidencia de un pago con billetera ni sin confirmación manual auditada', async () => {
  const c = await w.newClient('proof-wallet@test.local');
  const id = await w.order(c);
  await w.credit(c.customerId, 100);
  await t.http.post(`${api}/orders/${id}/pay`).set(bearer(c.token))
    .send({ expectedVersion: await w.version(id) }).expect(201);
  // Evidencia histórica: las versiones anteriores permitían pagar mientras se revisaba.
  const order = await t.prisma.order.findUniqueOrThrow({ where: { id } });
  const proof = await t.prisma.transferProof.create({ data: {
    orderId: id, customerId: c.customerId, amount: order.total,
    data: new Uint8Array(image), mimeType: 'image/png', sizeBytes: image.length,
  } });
  assert.equal((await review(id, proof.id)).status, 409);
  await t.prisma.order.update({ where: { id }, data: { paymentMethodKind: 'TRANSFER' } });
  const before = await t.prisma.ledgerEntry.count({ where: { orderId: id } });
  assert.equal((await review(id, proof.id)).status, 409);
  assert.equal((await t.prisma.transferProof.findUniqueOrThrow({ where: { id: proof.id } })).status, 'PENDING_REVIEW');
  assert.equal(await t.prisma.ledgerEntry.count({ where: { orderId: id } }), before);
});

it('si hay varias evidencias pendientes exige seleccionar una antes de confirmar', async () => {
  const c = await w.newClient('proof-multiple@test.local');
  const id = await w.order(c);
  await upload(c, id);
  const proof = await upload(c, id);
  await confirm(id, await w.version(id)).expect(409);
  assert.equal(await t.prisma.ledgerEntry.count({ where: { orderId: id } }), 0);
  assert.equal((await review(id, proof.id)).status, 201);
});

it('dos aprobaciones simultáneas no duplican el pago', async () => {
  const c = await w.newClient('proof-concurrent@test.local');
  const id = await w.order(c);
  const proof = await upload(c, id);
  const version = await w.version(id);
  const results = await Promise.all([
    confirm(id, version),
    t.http.post(`${api}/orders/${id}/transfer-proofs/${proof.id}/review`).set(bearer(w.admin))
      .send({ expectedVersion: version, decision: 'APPROVE' }),
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  assert.equal(await t.prisma.ledgerEntry.count({ where: { orderId: id } }), 2);
});

it('un comprobante antiguo con importe distinto no se vincula a la confirmación manual', async () => {
  const c = await w.newClient('proof-mismatch@test.local');
  const id = await w.order(c);
  const order = await t.prisma.order.findUniqueOrThrow({ where: { id } });
  await confirm(id, await w.version(id)).expect(201);
  const proof = await t.prisma.transferProof.create({ data: {
    orderId: id, customerId: c.customerId, amount: order.total.add(1), data: new Uint8Array(image),
    mimeType: 'image/png', sizeBytes: image.length, createdAt: order.createdAt,
  } });
  assert.equal((await review(id, proof.id)).status, 409);
  assert.equal((await t.prisma.transferProof.findUniqueOrThrow({ where: { id: proof.id } })).status, 'PENDING_REVIEW');
  assert.equal(await t.prisma.ledgerEntry.count({ where: { orderId: id } }), 2);
});


it('billetera queda bloqueada durante la verificación y se habilita después del rechazo', async () => {
  const c = await w.newClient('proof-wallet-blocked@test.local');
  await w.credit(c.customerId, 100);
  const id = await w.order(c);
  const proof = await upload(c, id);
  const before = await t.prisma.ledgerEntry.count({ where: { orderId: id } });
  const blocked = await t.http.post(api + '/orders/' + id + '/pay').set(bearer(c.token))
    .send({ expectedVersion: await w.version(id) }).expect(409);
  assert.match(blocked.body.message, /comprobante.*verificación/);
  assert.equal(await t.prisma.ledgerEntry.count({ where: { orderId: id } }), before);
  assert.equal(Number((await t.http.get(api + '/wallet').set(bearer(c.token))).body.balance), 100);
  await review(id, proof.id, 'REJECT');
  const paid = await t.http.post(api + '/orders/' + id + '/pay').set(bearer(c.token))
    .send({ expectedVersion: await w.version(id) }).expect(201);
  assert.equal(paid.body.paymentStatus, 'PAID');
  assert.equal(paid.body.amountDue, '0');
});

it('transferencia aprobada no permite otro débito de billetera', async () => {
  const c = await w.newClient('proof-wallet-approved@test.local');
  await w.credit(c.customerId, 100);
  const id = await w.order(c);
  const proof = await upload(c, id);
  await review(id, proof.id);
  const paid = (await t.http.get(api + '/orders/' + id).set(bearer(c.token))).body;
  assert.equal(paid.paymentStatus, 'PAID');
  assert.equal(paid.amountDue, '0');
  const before = await t.prisma.ledgerEntry.count({ where: { orderId: id } });
  await t.http.post(api + '/orders/' + id + '/pay').set(bearer(c.token))
    .send({ expectedVersion: paid.version }).expect(409);
  assert.equal(await t.prisma.ledgerEntry.count({ where: { orderId: id } }), before);
  assert.equal(Number((await t.http.get(api + '/wallet').set(bearer(c.token))).body.balance), 100);
});

it('enviar comprobante y pagar simultáneamente solo admite una vía de pago', async () => {
  const c = await w.newClient('proof-wallet-race@test.local');
  await w.credit(c.customerId, 100);
  const id = await w.order(c);
  const version = await w.version(id);
  const results = await Promise.all([
    t.http.put(api + '/orders/' + id + '/transfer-proof').set(bearer(c.token))
      .attach('file', image, 'comprobante.png'),
    t.http.post(api + '/orders/' + id + '/pay').set(bearer(c.token))
      .send({ expectedVersion: version }),
  ]);
  assert.equal(results.filter((result) => result.status >= 200 && result.status < 300).length, 1);
  assert.equal(results.filter((result) => result.status === 409).length, 1);
  const pending = await t.prisma.transferProof.count({ where: { orderId: id, status: 'PENDING_REVIEW' } });
  const debits = await t.prisma.ledgerEntry.count({ where: { orderId: id, type: 'DEBIT' } });
  assert.ok((pending === 1 && debits === 0) || (pending === 0 && debits === 1));
});
