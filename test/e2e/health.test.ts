import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootApp, type TestApp } from '../helpers';

const api = '/api/v1';
let t: TestApp;

before(async () => {
  t = await bootApp();
});
after(() => t.close());

describe('health', () => {
  it('live responde 200 sin token', async () => {
    const res = await t.http.get(`${api}/health/live`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'ok' });
  });

  it('ready responde 200 con la base disponible y sin token', async () => {
    const res = await t.http.get(`${api}/health/ready`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'ok', db: 'up' });
  });
});
