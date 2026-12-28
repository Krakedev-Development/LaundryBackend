import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC, ROLES } from '../../src/common/decorators/auth.decorators';

// Rutas autenticadas para cualquier rol (sin @Roles ni @Public). Son legítimas porque el
// servicio filtra por usuario. Una ruta nueva sin decorador debe decidir su rol o añadirse aquí.
const ANY_ROLE_ROUTES = [
  'DELETE /notifications/devices',
  'GET /auth/me',
  'GET /incidents',
  'GET /incidents/:id/photos/:photoId',
  'GET /notifications',
  'GET /orders',
  'GET /orders/:id',
  'GET /orders/:id/adjustments',
  'GET /orders/:id/handoffs',
  'GET /orders/:id/messages',
  'GET /orders/:id/transfer-proofs',
  'GET /orders/:id/transfer-proofs/:proofId/image',
  'GET /policy',
  'POST /auth/change-password',
  'POST /incidents',
  'POST /incidents/:id/photos',
  'POST /notifications/:id/read',
  'POST /notifications/devices',
  'POST /notifications/read-all',
  'POST /orders/:id/messages',
  'POST /orders/:id/transitions',
];

const SRC_DIR = join(__dirname, '..', '..', 'src');

function controllerFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return controllerFiles(full);
    return entry.name.endsWith('.controller.js') ? [full] : [];
  });
}

function paths(value: unknown): string[] {
  if (Array.isArray(value)) return value.length ? value.map(String) : [''];
  return [typeof value === 'string' ? value : ''];
}

function join2(...parts: string[]): string {
  const clean = parts.map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean);
  return `/${clean.join('/')}`;
}

function collectUnprotectedRoutes(): string[] {
  const found = new Set<string>();
  for (const file of controllerFiles(SRC_DIR)) {
    const mod = require(file) as Record<string, unknown>;
    for (const exported of Object.values(mod)) {
      if (typeof exported !== 'function') continue;
      const prefixes = Reflect.getMetadata(PATH_METADATA, exported);
      if (prefixes === undefined) continue;
      const proto = exported.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const method = Reflect.getMetadata(METHOD_METADATA, handler);
        if (method === undefined) continue;
        const isPublic =
          Reflect.getMetadata(IS_PUBLIC, handler) ?? Reflect.getMetadata(IS_PUBLIC, exported);
        const roles = Reflect.getMetadata(ROLES, handler) ?? Reflect.getMetadata(ROLES, exported);
        if (isPublic || roles) continue;
        const verb = RequestMethod[method as number];
        for (const prefix of paths(prefixes))
          for (const sub of paths(Reflect.getMetadata(PATH_METADATA, handler)))
            found.add(`${verb} ${join2(prefix, sub)}`);
      }
    }
  }
  return [...found].sort();
}

describe('protección de rutas', () => {
  const actual = collectUnprotectedRoutes();

  it('toda ruta tiene @Roles o @Public, o está en la lista de cualquier rol', () => {
    const allowed = new Set(ANY_ROLE_ROUTES);
    const unknown = actual.filter((route) => !allowed.has(route));
    assert.deepEqual(
      unknown,
      [],
      `Ruta nueva sin @Roles ni @Public: decide el rol o añádela a la lista a propósito.\n${unknown.join('\n')}`,
    );
  });

  it('la lista de cualquier rol no contiene rutas que ya no existen', () => {
    const existing = new Set(actual);
    const stale = ANY_ROLE_ROUTES.filter((route) => !existing.has(route));
    assert.deepEqual(
      stale,
      [],
      `La lista contiene rutas que ya no existen o que ya tienen @Roles/@Public:\n${stale.join('\n')}`,
    );
  });
});
