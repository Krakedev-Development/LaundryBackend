import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ArgumentsHost } from '@nestjs/common';
import { PrismaExceptionFilter } from '../../src/common/filters/prisma-exception.filter';
import { Prisma } from '../../src/generated/prisma/client';

function run(code: string, meta?: Record<string, unknown>) {
  const out: { status?: number; body?: unknown; headers: Record<string, string> } = { headers: {} };
  const res = {
    setHeader: (k: string, v: string) => void (out.headers[k] = v),
    status: (s: number) => {
      out.status = s;
      return res;
    },
    json: (b: unknown) => void (out.body = b),
  };
  const host = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ArgumentsHost;
  const error = new Prisma.PrismaClientKnownRequestError('detalle interno de prisma', {
    code,
    clientVersion: 'test',
    meta,
  });
  new PrismaExceptionFilter().catch(error, host);
  return out;
}

describe('PrismaExceptionFilter', () => {
  it('P2002 -> 409', () => {
    const o = run('P2002', { target: ['email'] });
    assert.equal(o.status, 409);
    assert.deepEqual(o.body, { statusCode: 409, message: 'El registro ya existe.', error: 'Conflict' });
  });
  it('P2025 -> 404', () => {
    const o = run('P2025');
    assert.equal(o.status, 404);
    assert.deepEqual(o.body, { statusCode: 404, message: 'El recurso no existe.', error: 'Not Found' });
  });
  it('P2034 -> 503 con Retry-After', () => {
    const o = run('P2034');
    assert.equal(o.status, 503);
    assert.equal(o.headers['Retry-After'], '1');
    assert.deepEqual(o.body, {
      statusCode: 503,
      message: 'El servicio está ocupado; reintenta.',
      error: 'Service Unavailable',
    });
  });
  it('otro código -> 500 genérico sin filtrar el mensaje de Prisma', () => {
    const o = run('P2003');
    assert.equal(o.status, 500);
    assert.equal(JSON.stringify(o.body).includes('prisma'), false);
    assert.deepEqual(o.body, {
      statusCode: 500,
      message: 'Internal server error',
      error: 'Internal Server Error',
    });
  });
});
