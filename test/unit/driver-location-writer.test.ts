import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PrismaService } from '../../src/prisma/prisma.service';
import { DriverLocationWriter } from '../../src/tracking/driver-location-writer';

function fakePrisma() {
  const updates: Array<{ id: string; lat: number }> = [];
  const points: unknown[] = [];
  const prisma = {
    driver: {
      updateMany: async (args: { where: { id: string }; data: { latitude: number } }) => {
        updates.push({ id: args.where.id, lat: args.data.latitude });
        return { count: 1 };
      },
    },
    driverLocationPoint: {
      create: async (args: unknown) => {
        points.push(args);
        return {};
      },
    },
  };
  return { prisma: prisma as unknown as PrismaService, updates, points };
}

describe('DriverLocationWriter', () => {
  it('vuelca la ultima posicion encolada por chofer y vacia la cola', async () => {
    const { prisma, updates } = fakePrisma();
    const writer = new DriverLocationWriter(prisma);
    writer.enqueue('d1', { lat: 1, lng: 1, timestamp: 1 });
    writer.enqueue('d1', { lat: 2, lng: 2, timestamp: 2 });
    writer.enqueue('d2', { lat: 3, lng: 3, timestamp: 3 });
    await writer.flushLocationWrites();
    assert.deepEqual(updates, [
      { id: 'd1', lat: 2 },
      { id: 'd2', lat: 3 },
    ]);
    await writer.flushLocationWrites();
    assert.equal(updates.length, 2);
  });
  it('persiste el historial solo cuando corresponde', async () => {
    const { prisma, points } = fakePrisma();
    const writer = new DriverLocationWriter(prisma);
    const fix = { lat: 10, lng: 10, timestamp: 1_000 };
    await writer.maybePersistHistoryPoint('d1', fix, null);
    await writer.maybePersistHistoryPoint('d1', { ...fix, timestamp: 2_000 }, null);
    assert.equal(points.length, 1);
  });
});
