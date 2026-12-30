import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client';
import { mapWithConcurrency } from '../common/concurrency';
import { PolicyService } from '../policy/policy.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  automaticStatusChange,
  decideManualStatus,
  isFacilityOpen,
  SERVICE_LEG_STATUSES,
  shouldPauseForSignal,
  type DriverStatusChange,
  type DriverStatusValue,
} from './driver-status.util';

export interface AppliedDriverStatus {
  driverId: string;
  userId: string;
  facilityId: string;
  previous: DriverStatusValue;
  status: DriverStatusValue;
  reason: string | null;
}

const DRIVER_SELECT = {
  id: true,
  userId: true,
  facilityId: true,
  status: true,
  statusChangedAt: true,
  locationAt: true,
  facility: { select: { openingHours: true } },
  _count: { select: { legs: { where: { status: { in: [...SERVICE_LEG_STATUSES] } } } } },
} satisfies Prisma.DriverSelect;

const SWEEP_CONCURRENCY = 10;

type DriverRow = Prisma.DriverGetPayload<{ select: typeof DRIVER_SELECT }>;

/**
 * Calcula y guarda el estado operativo del chofer. No emite eventos: quien llama (el gateway)
 * avisa al chofer y al mapa con lo que devuelve.
 */
@Injectable()
export class DriverStatusService {
  private readonly logger = new Logger(DriverStatusService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly policies: PolicyService,
  ) {}

  /** Recalcula por servicio y horario a los choferes indicados (por id de usuario). */
  async reconcileUsers(userIds: string[], now = new Date()): Promise<AppliedDriverStatus[]> {
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return [];
    const drivers = await this.prisma.driver.findMany({
      where: { userId: { in: ids } },
      select: DRIVER_SELECT,
    });
    const timezone = await this.timezone();
    const changes: AppliedDriverStatus[] = [];
    for (const d of drivers) {
      const change = automaticStatusChange({
        status: d.status,
        hasServiceLeg: d._count.legs > 0,
        facilityOpen: isFacilityOpen(d.facility.openingHours, timezone, now),
      });
      const applied = change && (await this.apply(d, change, now));
      if (applied) changes.push(applied);
    }
    return changes;
  }

  /**
   * Revisión periódica: servicio, horario de la sede y pérdida de señal. `lastSignalMs` da la
   * última señal conocida del chofer (conexión en vivo o GPS).
   */
  async sweep(
    lastSignalMs: (driver: { id: string; userId: string; locationAt: Date | null }) => number | null,
    now = new Date(),
  ): Promise<AppliedDriverStatus[]> {
    const drivers = await this.prisma.driver.findMany({
      where: { status: { in: ['AVAILABLE', 'ON_SERVICE', 'BREAK'] } },
      select: DRIVER_SELECT,
    });
    if (!drivers.length) return [];
    const timezone = await this.timezone();
    const results = await mapWithConcurrency(drivers, SWEEP_CONCURRENCY, async (d) => {
      try {
        const hasServiceLeg = d._count.legs > 0;
        let change: DriverStatusChange | null = automaticStatusChange({
          status: d.status,
          hasServiceLeg,
          facilityOpen: isFacilityOpen(d.facility.openingHours, timezone, now),
        });
        if (
          !change &&
          shouldPauseForSignal({
            status: d.status,
            hasServiceLeg,
            lastSignalMs: lastSignalMs(d),
            statusChangedAtMs: d.statusChangedAt?.getTime() ?? null,
            now: now.getTime(),
          })
        )
          change = { status: 'BREAK', reason: 'CONNECTION_LOST' };
        return change ? await this.apply(d, change, now) : null;
      } catch (err: unknown) {
        this.logger.warn(
          `Revisión de estado falló para el chofer ${d.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    });
    return results.filter((applied): applied is AppliedDriverStatus => applied !== null);
  }

  /** El chofer se conecta (Disponible) o se desconecta. Devuelve el cambio, si lo hubo. */
  async setManual(
    userId: string,
    requested: DriverStatusValue,
    now = new Date(),
  ): Promise<AppliedDriverStatus | null> {
    const d = await this.prisma.driver.findUnique({ where: { userId }, select: DRIVER_SELECT });
    if (!d) return null;
    const decision = decideManualStatus({
      requested,
      hasServiceLeg: d._count.legs > 0,
      facilityOpen: isFacilityOpen(d.facility.openingHours, await this.timezone(), now),
    });
    if (!decision.ok) {
      if (decision.code === 'NOT_MANUAL') throw new BadRequestException(decision.message);
      if (decision.code === 'ACTIVE_SERVICE') throw new ConflictException(decision.message);
      throw new UnprocessableEntityException(decision.message);
    }
    // Reanudar después de una pausa o reconectarse reinicia el margen de señal aunque el estado
    // sea el mismo.
    return this.apply(d, { status: decision.status, reason: null }, now, true);
  }

  private async apply(
    d: DriverRow,
    change: DriverStatusChange,
    now: Date,
    force = false,
  ): Promise<AppliedDriverStatus | null> {
    if (!force && d.status === change.status) return null;
    // Solo si nadie lo cambió entre la lectura y la escritura.
    const { count } = await this.prisma.driver.updateMany({
      where: { id: d.id, status: d.status },
      data: { status: change.status, statusReason: change.reason, statusChangedAt: now },
    });
    if (!count) return null;
    return {
      driverId: d.id,
      userId: d.userId,
      facilityId: d.facilityId,
      previous: d.status,
      status: change.status,
      reason: change.reason,
    };
  }

  private async timezone(): Promise<string> {
    const policy = await this.policies.requireActive().catch(() => null);
    return policy?.timezone ?? 'America/Guayaquil';
  }
}
