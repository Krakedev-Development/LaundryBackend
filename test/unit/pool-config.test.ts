import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildPoolConfig } from '../../src/prisma/pool-config';

describe('buildPoolConfig', () => {
  it('aplica los valores por defecto', () => {
    const cfg = buildPoolConfig('postgresql://x', () => undefined);
    assert.deepEqual(cfg, {
      connectionString: 'postgresql://x',
      max: 10,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      statement_timeout: 30000,
      idle_in_transaction_session_timeout: 30000,
      lock_timeout: 10000,
    });
  });
  it('respeta los valores del entorno y descarta los invalidos', () => {
    const env: Record<string, number | string> = {
      DB_POOL_MAX: 25,
      DB_STATEMENT_TIMEOUT_MS: '1500',
      DB_LOCK_TIMEOUT_MS: 'abc',
      DB_CONNECTION_TIMEOUT_MS: '',
    };
    const cfg = buildPoolConfig('postgresql://x', (k) => env[k]);
    assert.equal(cfg.max, 25);
    assert.equal(cfg.statement_timeout, 1500);
    assert.equal(cfg.lock_timeout, 10000);
    assert.equal(cfg.connectionTimeoutMillis, 5000);
  });
});
