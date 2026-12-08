// Reconfigura una sede existente; no crea sedes ni datos de demostración.
// Uso: pnpm db:slots:split <facilityId>
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient, type SlotContext } from '../src/generated/prisma/client';
import { nowIn } from '../src/common/time';
import { PolicyService } from '../src/policy/policy.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import { SlotTemplatesService } from '../src/slots/slot-templates.service';

const INTERVAL_MINUTES = 120;
const contexts: SlotContext[] = ['DRIVER_PICKUP', 'DRIVER_DELIVERY', 'FACILITY_PICKUP'];
const minutes = (time: string) => {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
};
const hhmm = (value: number) =>
  `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;

async function main() {
  const facilityId = process.argv[2];
  if (!facilityId) throw new Error('Indica el UUID de la sede existente.');
  if (!process.env.DATABASE_URL) throw new Error('Falta DATABASE_URL.');
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });
  try {
    const result = await prisma.$transaction(async (tx) => {
      const facility = await tx.facility.findUniqueOrThrow({ where: { id: facilityId } });
      if (!facility.active) throw new Error('La sede está inactiva.');
      const policy = await tx.businessPolicy.findFirstOrThrow({ where: { active: true } });
      const today = nowIn(policy.timezone).date;
      const templates = await tx.slotTemplate.findMany({ where: { facilityId } });
      const source = templates.filter((t) => t.active && t.context === 'DRIVER_PICKUP' &&
        minutes(t.endTime) - minutes(t.startTime) > INTERVAL_MINUTES);
      const targets = source.flatMap((t) => {
        const start = minutes(t.startTime);
        const end = minutes(t.endTime);
        const count = Math.ceil((end - start) / INTERVAL_MINUTES);
        if (t.capacity < count) throw new Error('Los cupos diarios no alcanzan para dividir la franja.');
        return contexts.flatMap((context) => Array.from({ length: count }, (_, i) => ({
          facilityId, context, weekday: t.weekday,
          startTime: hhmm(start + i * INTERVAL_MINUTES),
          endTime: hhmm(Math.min(start + (i + 1) * INTERVAL_MINUTES, end)),
          capacity: Math.floor(t.capacity / count) + (i < t.capacity % count ? 1 : 0),
        })));
      });
      const future = await tx.timeSlot.findMany({
        where: { facilityId, date: { gte: new Date(`${today}T00:00:00Z`) } },
        include: { _count: { select: { reservations: true, legs: true } } },
      });
      const overlaps = (a: { startTime: string; endTime: string }, b: typeof a) =>
        a.startTime < b.endTime && b.startTime < a.endTime;
      const replacedTemplates = templates.filter((t) => source.some((s) => s.id === t.id));
      const replacedSlots = future.filter((s) => source.some((t) =>
        s.context === t.context && s.date.getUTCDay() === t.weekday &&
        s.startTime === t.startTime && s.endTime === t.endTime));
      if (replacedSlots.some((s) => s.reservedCount > 0 || s._count.reservations > 0 || s._count.legs > 0))
        throw new Error('Hay franjas con reservas o pedidos vinculados. No se modificó la agenda.');
      for (const target of targets) {
        if (templates.some((t) => !replacedTemplates.some((r) => r.id === t.id) &&
          t.context === target.context && t.weekday === target.weekday && overlaps(t, target)))
          throw new Error('Existe otra plantilla en el horario de destino. No se modificó la agenda.');
        if (future.some((s) => !replacedSlots.some((r) => r.id === s.id) &&
          s.context === target.context && s.date.getUTCDay() === target.weekday && overlaps(s, target)))
          throw new Error('Existe otra franja en el horario de destino. No se modificó la agenda.');
      }
      if (source.length) {
        const backupDir = join(process.cwd(), '.tmp', 'slot-backups');
        mkdirSync(backupDir, { recursive: true });
        const backupPath = join(backupDir, `${facilityId}-${Date.now()}.json`);
        writeFileSync(backupPath, JSON.stringify({ facilityId, templates, slots: replacedSlots }, null, 2));
        console.log(`Respaldo: ${backupPath}`);
        await tx.timeSlot.deleteMany({ where: { id: { in: replacedSlots.map((s) => s.id) } } });
        await tx.slotTemplate.deleteMany({ where: { id: { in: replacedTemplates.map((t) => t.id) } } });
        await tx.slotTemplate.createMany({ data: targets });
      }
      // Usa el mismo generador de producción: horizonte, zona horaria y solapamientos.
      const serviceDb = tx as unknown as PrismaService;
      const generated = await new SlotTemplatesService(serviceDb, new PolicyService(serviceDb))
        .generate({ facilityId });
      return { facility: facility.name, replacedTemplates: replacedTemplates.length,
        replacedSlots: replacedSlots.length, templatesCreated: targets.length, generated };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
