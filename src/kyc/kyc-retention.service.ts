import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

// Días que se conservan las imágenes de verificación.
export const KYC_RETENTION_DAYS = 90;
const RUN_EVERY_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

/**
 * Política de retención de las imágenes de verificación (selfie y cédula):
 *  - envío revisado (aprobado o rechazado): 90 días desde la revisión;
 *  - envíos anteriores, reemplazados por un reenvío, y borradores sin enviar:
 *    90 días desde que se subió la imagen;
 *  - un envío en revisión nunca se elimina.
 * Se borra el contenido de la imagen; quedan el tipo, el tamaño, la huella y la fecha de
 * eliminación como constancia. El número de cédula se conserva cifrado.
 */
@Injectable()
export class KycRetentionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(KycRetentionService.name);
  private timer?: NodeJS.Timeout;

  constructor(private readonly prisma: PrismaService) {}

  // Corre al arrancar y cada seis horas. En pruebas se desactiva (KYC_RETENTION_JOB=off)
  // y los casos llaman a purge() directamente.
  onApplicationBootstrap() {
    if (process.env.KYC_RETENTION_JOB === 'off') return;
    const run = () =>
      this.purge().then(
        (r) => r.documents && this.log.log(`Imágenes de verificación eliminadas: ${r.documents}`),
        (e: unknown) => this.log.error(`No se pudo aplicar la retención de KYC: ${String(e)}`),
      );
    void run();
    this.timer = setInterval(() => void run(), RUN_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async purge(now = new Date()): Promise<{ documents: number; customers: number }> {
    const cutoff = new Date(now.getTime() - KYC_RETENTION_DAYS * DAY_MS);
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ customerId: string; type: string }[]>`
        UPDATE "KycDocument" AS d
        SET "data" = NULL, "purgedAt" = ${now}
        FROM "Customer" AS c
        WHERE d."customerId" = c."id"
          AND d."purgedAt" IS NULL
          AND (
            (d."submission" <> c."kycSubmissions" AND d."createdAt" < ${cutoff})
            OR (
              d."submission" = c."kycSubmissions"
              AND c."kycStatus" IN ('APPROVED', 'REJECTED')
              AND c."kycReviewedAt" < ${cutoff}
            )
          )
        RETURNING d."customerId" AS "customerId", d."type"::text AS "type"`;
      const byCustomer = new Map<string, string[]>();
      for (const r of rows) byCustomer.set(r.customerId, [...(byCustomer.get(r.customerId) ?? []), r.type]);
      if (byCustomer.size)
        await tx.auditLog.createMany({
          data: [...byCustomer].map(([customerId, types]) => ({
            action: 'KYC_DOCUMENTS_PURGED',
            entity: 'Customer',
            entityId: customerId,
            reason: `Retención de ${KYC_RETENTION_DAYS} días`,
            after: { documents: types },
          })),
        });
      return { documents: rows.length, customers: byCustomer.size };
    });
  }
}
