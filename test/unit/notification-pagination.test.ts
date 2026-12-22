import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotificationsService } from '../../src/notifications/notifications.service';

function setup() {
  const now = Date.now();
  const rows = Array.from({ length: 23 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    userId: 'user', customerId: 'customer', createdAt: new Date(now - i * 1000),
    readAt: i % 2 ? new Date(now) : null,
  }));
  rows.push(
    { id: 'old-read', userId: 'user', customerId: 'customer', createdAt: new Date(now - 31 * 86400000), readAt: new Date(now) },
    { id: 'old-unread', userId: 'user', customerId: 'customer', createdAt: new Date(now - 90 * 86400000), readAt: null },
    { id: 'foreign', userId: 'other', customerId: 'other', createdAt: new Date(now - 31 * 86400000), readAt: new Date(now) },
  );
  const matches = (row: any, where: any): boolean => Object.entries(where).every(([key, value]: [string, any]) => {
    if (key === 'OR') return value.some((condition: any) => matches(row, condition));
    if (key === 'AND') return value.every((condition: any) => matches(row, condition));
    if (value instanceof Date) return row[key]?.getTime() === value.getTime();
    if (value && typeof value === 'object') {
      if ('not' in value) return row[key] !== value.not;
      if ('lt' in value) return row[key] < value.lt;
    }
    return row[key] === value;
  });
  const service = new NotificationsService({ notification: {
    deleteMany: async ({ where }: any) => { const removed = rows.filter(row => matches(row, where)); removed.forEach(row => rows.splice(rows.indexOf(row), 1)); return { count: removed.length }; },
    count: async ({ where }: any) => rows.filter(row => matches(row, where)).length,
    findMany: async ({ where, skip, take }: any) => rows.filter(row => matches(row, where)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id)).slice(skip, skip + take),
  } } as never, { customerOf: async () => ({ id: 'customer' }) } as never, {} as never);
  return { service, rows, user: { id: 'user', role: 'CLIENT' } as never };
}
test('borra solo avisos propios, leídos y anteriores a 30 días', async () => {
  const { service, rows, user } = setup();
  const response = await service.list(user, { pageSize: 10 });
  assert.equal(rows.some(row => row.id === 'old-read'), false);
  assert.equal(rows.some(row => row.id === 'old-unread'), true);
  assert.equal(rows.some(row => row.id === 'foreign'), true);
  assert.equal(response.total, 24);
  assert.equal(response.data.length, 10);
  assert.equal(response.hasMore, true);
});
test('carga bloques de diez sin duplicar ni saltar registros aunque llegue uno nuevo', async () => {
  const { service, rows, user } = setup();
  const first = await service.list(user, { pageSize: 10 });
  rows.unshift({ id: 'new', userId: 'user', customerId: 'customer', createdAt: new Date(Date.now() + 1000), readAt: null });
  const second = await service.list(user, { pageSize: 10, ...first.nextCursor! });
  const third = await service.list(user, { pageSize: 10, ...second.nextCursor! });
  const ids = [...first.data, ...second.data, ...third.data].map(row => row.id);
  assert.equal(ids.length, 24);
  assert.equal(new Set(ids).size, 24);
  assert.equal(ids.includes('new'), false);
  assert.equal(third.hasMore, false);
  assert.equal(third.nextCursor, null);
});
test('Sin leer consulta todo el historial y conserva los avisos antiguos pendientes', async () => {
  const { service, user } = setup();
  const first = await service.list(user, { pageSize: 10, unread: 'true' });
  const second = await service.list(user, { pageSize: 10, unread: 'true', ...first.nextCursor! });
  assert.equal(first.total, first.unread);
  assert.equal(first.totalAll, 24);
  assert.equal([...first.data, ...second.data].every(row => row.readAt === null), true);
  assert.equal(second.data.some(row => row.id === 'old-unread'), true);
});
