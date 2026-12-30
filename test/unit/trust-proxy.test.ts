import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseTrustProxy } from '../../src/config/trust-proxy';

describe('parseTrustProxy', () => {
  it('por defecto no confia en ningun proxy', () => {
    assert.equal(parseTrustProxy(undefined), false);
    assert.equal(parseTrustProxy(''), false);
    assert.equal(parseTrustProxy('false'), false);
  });
  it('acepta true, saltos y listas de IP/CIDR', () => {
    assert.equal(parseTrustProxy('true'), true);
    assert.equal(parseTrustProxy('2'), 2);
    assert.equal(parseTrustProxy(' 10.0.0.0/8, loopback '), '10.0.0.0/8, loopback');
  });
});
