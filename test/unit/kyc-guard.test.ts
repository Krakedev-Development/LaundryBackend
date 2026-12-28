import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { KycGuard } from '../../src/common/guards/kyc.guard';

function setup(opts: { kycInDb?: string | null; allowWithoutKyc?: boolean } = {}) {
  let queries = 0;
  const prisma = {
    customer: {
      findUnique: async () => {
        queries++;
        return opts.kycInDb == null ? null : { kycStatus: opts.kycInDb };
      },
    },
  };
  const reflector = { getAllAndOverride: () => opts.allowWithoutKyc ?? false };
  const guard = new KycGuard(reflector as unknown as Reflector, prisma as never);
  const ctx = (user: unknown, method = 'POST') =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ user, method }) }),
      getHandler: () => undefined,
      getClass: () => undefined,
    }) as unknown as ExecutionContext;
  return { guard, ctx, queries: () => queries };
}

describe('KycGuard', () => {
  it('con kycStatus en la sesión APPROVED permite sin consultar la base', async () => {
    const { guard, ctx, queries } = setup();
    assert.equal(await guard.canActivate(ctx({ id: 'u', role: 'CLIENT', kycStatus: 'APPROVED' })), true);
    assert.equal(queries(), 0);
  });
  it('con kycStatus en la sesión distinto de APPROVED responde 403 sin consultar', async () => {
    const { guard, ctx, queries } = setup();
    await assert.rejects(
      guard.canActivate(ctx({ id: 'u', role: 'CLIENT', kycStatus: 'PENDING' })),
      (e) => e instanceof ForbiddenException,
    );
    assert.equal(queries(), 0);
  });
  it('sin kycStatus consulta la base y permite si está APPROVED', async () => {
    const { guard, ctx, queries } = setup({ kycInDb: 'APPROVED' });
    assert.equal(await guard.canActivate(ctx({ id: 'u', role: 'CLIENT' })), true);
    assert.equal(queries(), 1);
  });
  it('sin kycStatus consulta la base y responde 403 con otro valor', async () => {
    const { guard, ctx, queries } = setup({ kycInDb: 'REJECTED' });
    await assert.rejects(
      guard.canActivate(ctx({ id: 'u', role: 'CLIENT' })),
      (e) => e instanceof ForbiddenException,
    );
    assert.equal(queries(), 1);
  });
  it('un cliente sin ficha Customer recibe 403', async () => {
    const { guard, ctx } = setup({ kycInDb: null });
    await assert.rejects(
      guard.canActivate(ctx({ id: 'u', role: 'CLIENT' })),
      (e) => e instanceof ForbiddenException,
    );
  });
  it('las lecturas siempre pasan', async () => {
    const { guard, ctx, queries } = setup();
    for (const method of ['GET', 'HEAD', 'OPTIONS'])
      assert.equal(await guard.canActivate(ctx({ id: 'u', role: 'CLIENT', kycStatus: 'PENDING' }, method)), true);
    assert.equal(queries(), 0);
  });
  it('los roles que no son cliente pasan', async () => {
    const { guard, ctx, queries } = setup();
    assert.equal(await guard.canActivate(ctx({ id: 'u', role: 'ADMIN' })), true);
    assert.equal(queries(), 0);
  });
  it('las rutas exentas pasan sin consultar', async () => {
    const { guard, ctx, queries } = setup({ allowWithoutKyc: true });
    assert.equal(await guard.canActivate(ctx({ id: 'u', role: 'CLIENT', kycStatus: 'PENDING' })), true);
    assert.equal(queries(), 0);
  });
});
