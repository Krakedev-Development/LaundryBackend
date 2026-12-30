import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
export const RETENTION_BATCH_SIZE = 1000;
export const RETENTION_MAX_BATCHES = 100;
export const RETENTION_BATCH_PAUSE_MS = 50;

export type RetentionTable =
  | 'driverLocationPoint'
  | 'idempotencyKey'
  | 'refreshToken'
  | 'passwordResetCode'
  | 'notification';

export type RetentionResult = Record<RetentionTable, number>;

interface BatchDelegate {
  findMany(args: { where: object; select: { id: true }; take: number }): Promise<{ id: string }[]>;
  deleteMany(args: { where: { id: { in: string[] } } }): Promise<{ count: number }>;
}

interface RetentionTarget {
  table: RetentionTable;
  delegate: BatchDelegate;
  where: object;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Purga periódica, por lotes, de datos operativos que crecen sin límite:
 *  - historial de ubicaciones de choferes (RETENTION_LOCATION_DAYS, defecto 90). Es el
 *    historial máximo disponible: quien necesite consultar más atrás debe subir esa variable;
 *  - claves de idempotencia (RETENTION_IDEMPOTENCY_DAYS, defecto 7);
 *  - tokens de refresco vencidos o revocados hace más de RETENTION_TOKEN_DAYS (defecto 7).
 *    Los revocados recientes se conservan: la rotación los usa para detectar su reutilización;
 *  - códigos de recuperación vencidos o usados (RETENTION_RESET_DAYS, defecto 7);
 *  - notificaciones leídas de clientes (RETENTION_NOTIFICATIONS_DAYS, defecto 30).
 * Cada tabla se purga de forma independiente: el fallo de una no detiene las demás.
 */
@Injectable()
export class DataRetentionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(DataRetentionService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  // Corre al arrancar y cada RETENTION_INTERVAL_MINUTES. Se desactiva con RETENTION_ENABLED=false,
  // en NODE_ENV=test y con KYC_RETENTION_JOB=off (el mismo interruptor que usan las pruebas).
  onApplicationBootstrap() {
    if (
      process.env.NODE_ENV === 'test' ||
      process.env.KYC_RETENTION_JOB === 'off' ||
      this.config.get<string>('RETENTION_ENABLED') === 'false'
    )
      return;
    const run = () =>
      this.purge().then(
        (r) => {
          const summary = Object.entries(r)
            .filter(([, n]) => n > 0)
            .map(([table, n]) => `${table}=${n}`)
            .join(', ');
          if (summary) this.log.log(`Retención de datos, filas eliminadas: ${summary}`);
        },
        (e: unknown) => this.log.error(`No se pudo aplicar la retención de datos: ${String(e)}`),
      );
    void run();
    this.timer = setInterval(() => void run(), this.days('RETENTION_INTERVAL_MINUTES', 60) * MINUTE_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async purge(now = new Date()): Promise<RetentionResult> {
    const result: RetentionResult = {
      driverLocationPoint: 0,
      idempotencyKey: 0,
      refreshToken: 0,
      passwordResetCode: 0,
      notification: 0,
    };
    if (this.running) return result;
    this.running = true;
    try {
      for (const target of this.targets(now)) {
        try {
          result[target.table] = await this.purgeTarget(target);
        } catch (e) {
          this.log.error(`Falló la retención de ${target.table}: ${e instanceof Error ? e.name : 'error'}`);
        }
      }
    } finally {
      this.running = false;
    }
    return result;
  }

  private async purgeTarget({ delegate, where }: RetentionTarget): Promise<number> {
    let deleted = 0;
    for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch++) {
      const rows = await delegate.findMany({ where, select: { id: true }, take: RETENTION_BATCH_SIZE });
      if (!rows.length) break;
      const { count } = await delegate.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
      deleted += count;
      if (rows.length < RETENTION_BATCH_SIZE) break;
      await sleep(RETENTION_BATCH_PAUSE_MS);
    }
    return deleted;
  }

  private targets(now: Date): RetentionTarget[] {
    const cutoff = (key: string, fallback: number) =>
      new Date(now.getTime() - this.days(key, fallback) * DAY_MS);
    const tokens = cutoff('RETENTION_TOKEN_DAYS', 7);
    const resets = cutoff('RETENTION_RESET_DAYS', 7);
    const p = this.prisma;
    return [
      {
        table: 'driverLocationPoint',
        delegate: p.driverLocationPoint as unknown as BatchDelegate,
        where: { recordedAt: { lt: cutoff('RETENTION_LOCATION_DAYS', 90) } },
      },
      {
        table: 'idempotencyKey',
        delegate: p.idempotencyKey as unknown as BatchDelegate,
        where: { createdAt: { lt: cutoff('RETENTION_IDEMPOTENCY_DAYS', 7) } },
      },
      {
        table: 'refreshToken',
        delegate: p.refreshToken as unknown as BatchDelegate,
        where: { OR: [{ expiresAt: { lt: tokens } }, { revokedAt: { lt: tokens } }] },
      },
      {
        table: 'passwordResetCode',
        delegate: p.passwordResetCode as unknown as BatchDelegate,
        where: { OR: [{ expiresAt: { lt: resets } }, { usedAt: { lt: resets } }] },
      },
      {
        table: 'notification',
        delegate: p.notification as unknown as BatchDelegate,
        where: {
          readAt: { not: null },
          createdAt: { lt: cutoff('RETENTION_NOTIFICATIONS_DAYS', 30) },
          OR: [{ user: { role: 'CLIENT' } }, { customer: { user: { role: 'CLIENT' } } }],
        },
      },
    ];
  }

  private days(key: string, fallback: number): number {
    return this.config.get<number>(key) ?? fallback;
  }
}
