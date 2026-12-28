import { Injectable, Logger } from '@nestjs/common';
import { mapWithConcurrency } from '../common/concurrency';
import { PrismaService } from '../prisma/prisma.service';
import type { LiveDriverLocation } from './tracking.constants';
import { shouldPersistHistoryPoint, type PersistedHistorySample } from './driver-inactivity.util';

const LOCATION_WRITE_CONCURRENCY = 10;

@Injectable()
export class DriverLocationWriter {
  private readonly logger = new Logger(DriverLocationWriter.name);
  private readonly locationWriteQueue = new Map<string, LiveDriverLocation>();
  private readonly lastPersistedHistory = new Map<string, PersistedHistorySample>();
  private batchTimer: ReturnType<typeof setInterval> | null = null;
  private flushingLocations = false;

  constructor(private readonly prisma: PrismaService) {}

  start(): void {
    if (!this.batchTimer) {
      this.batchTimer = setInterval(() => {
        void this.guardedFlushLocationWrites();
      }, 2_000);
      this.batchTimer.unref();
    }
  }

  stop(): void {
    if (this.batchTimer) {
      clearInterval(this.batchTimer);
      this.batchTimer = null;
    }
  }

  enqueue(driverId: string, fix: LiveDriverLocation): void {
    this.locationWriteQueue.set(driverId, fix);
  }

  // Evita que dos vueltas del temporizador se solapen si la anterior aún no termina.
  private async guardedFlushLocationWrites(): Promise<void> {
    if (this.flushingLocations) return;
    this.flushingLocations = true;
    try {
      await this.flushLocationWrites();
    } catch (err: unknown) {
      this.logger.warn(
        `Volcado de ubicaciones falló: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.flushingLocations = false;
    }
  }

  async flushLocationWrites(): Promise<void> {
    if (this.locationWriteQueue.size === 0) return;
    const entries = Array.from(this.locationWriteQueue.entries());
    this.locationWriteQueue.clear();

    await mapWithConcurrency(entries, LOCATION_WRITE_CONCURRENCY, ([driverId, fix]) =>
      this.prisma.driver
        .updateMany({
          where: { id: driverId },
          data: {
            latitude: fix.lat,
            longitude: fix.lng,
            locationAt: new Date(fix.timestamp),
          },
        })
        .catch((err: unknown) => {
          this.logger.warn(
            `Batch location update falló para ${driverId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }),
    );
  }

  async maybePersistHistoryPoint(
    driverId: string,
    fix: LiveDriverLocation,
    orderId: string | null,
  ): Promise<void> {
    const sample: PersistedHistorySample = {
      lat: fix.lat,
      lng: fix.lng,
      timestamp: fix.timestamp,
    };
    const prev = this.lastPersistedHistory.get(driverId);
    if (!shouldPersistHistoryPoint(prev, sample)) return;
    this.lastPersistedHistory.set(driverId, sample);

    await this.prisma.driverLocationPoint
      .create({
        data: {
          driverId,
          orderId,
          latitude: fix.lat,
          longitude: fix.lng,
          heading: fix.heading ?? null,
          speed: fix.speed ?? null,
          recordedAt: new Date(fix.timestamp),
        },
      })
      .catch((err: unknown) => {
        this.logger.warn(
          `Persistencia de historial GPS falló para ${driverId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }
}
