import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DriverPresenceRegistry } from '../../src/tracking/driver-presence-registry';

describe('DriverPresenceRegistry', () => {
  it('cuenta conexiones y no baja de cero', () => {
    const registry = new DriverPresenceRegistry();
    registry.markDriverPresence('u1', 1);
    registry.markDriverPresence('u1', 1);
    assert.equal(registry.get('u1')?.connected, 2);
    registry.markDriverPresence('u1', -1);
    registry.markDriverPresence('u1', -1);
    registry.markDriverPresence('u1', -1);
    assert.equal(registry.get('u1')?.connected, 0);
  });
  it('purga solo presencias sin conexion de mas de 24 h', () => {
    const registry = new DriverPresenceRegistry();
    registry.markDriverPresence('viejo', 1);
    registry.markDriverPresence('viejo', -1);
    registry.markDriverPresence('conectado', 1);
    const dayAndMore = Date.now() + 24 * 60 * 60 * 1000 + 1_000;
    registry.pruneDriverPresence(dayAndMore);
    assert.equal(registry.get('viejo'), undefined);
    assert.equal(registry.get('conectado')?.connected, 1);
    registry.markDriverPresence('reciente', 1);
    registry.markDriverPresence('reciente', -1);
    registry.pruneDriverPresence(Date.now() + 1_000);
    assert.ok(registry.get('reciente'));
  });
});
