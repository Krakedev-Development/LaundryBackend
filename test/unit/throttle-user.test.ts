import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JwtService } from '@nestjs/jwt';
import { throttleTracker, verifiedUserId } from '../../src/common/guards/app-throttler.guard';

const SECRET = 'a'.repeat(40);
const jwt = new JwtService({});

describe('limite de tasa por usuario', () => {
  it('con token valido el tracker es el usuario', () => {
    const token = jwt.sign({ sub: 'user-1' }, { secret: SECRET, algorithm: 'HS256' });
    const id = verifiedUserId(`Bearer ${token}`, jwt, SECRET);
    assert.equal(id, 'user-1');
    assert.equal(throttleTracker({ ip: '1.2.3.4', path: '/api/v1/orders' }, id), 'u:user-1');
  });
  it('con token firmado con otra clave cae a la IP', () => {
    const token = jwt.sign({ sub: 'user-1' }, { secret: 'b'.repeat(40), algorithm: 'HS256' });
    const id = verifiedUserId(`Bearer ${token}`, jwt, SECRET);
    assert.equal(id, null);
    assert.equal(throttleTracker({ ip: '1.2.3.4', path: '/api/v1/orders' }, id), '1.2.3.4');
  });
  it('con token mal formado, expirado o sin sub cae a la IP', () => {
    assert.equal(verifiedUserId('Bearer basura', jwt, SECRET), null);
    const expired = jwt.sign({ sub: 'u' }, { secret: SECRET, algorithm: 'HS256', expiresIn: -10 });
    assert.equal(verifiedUserId(`Bearer ${expired}`, jwt, SECRET), null);
    const noSub = jwt.sign({ x: 1 }, { secret: SECRET, algorithm: 'HS256' });
    assert.equal(verifiedUserId(`Bearer ${noSub}`, jwt, SECRET), null);
  });
  it('sin cabecera o con otro esquema cae a la IP o IP|correo', () => {
    assert.equal(verifiedUserId(undefined, jwt, SECRET), null);
    assert.equal(verifiedUserId('Basic abc', jwt, SECRET), null);
    assert.equal(
      throttleTracker({ ip: '1.2.3.4', path: '/api/v1/auth/login', body: { email: 'A@b.com' } }, null),
      '1.2.3.4|a@b.com',
    );
  });
  it('en las rutas de autenticacion el token valido no cambia el tracker', () => {
    const body = { email: 'A@b.com' };
    for (const path of ['/api/v1/auth/login', '/api/v1/auth/password-reset/request', '/api/v1/auth/password-reset/confirm'])
      assert.equal(throttleTracker({ ip: '1.2.3.4', path, body }, 'user-1'), '1.2.3.4|a@b.com');
    assert.equal(throttleTracker({ ip: '1.2.3.4', path: '/api/v1/auth/register', body }, 'user-1'), '1.2.3.4');
    assert.equal(throttleTracker({ ip: '1.2.3.4', path: '/api/v1/orders', body }, 'user-1'), 'u:user-1');
  });
});
