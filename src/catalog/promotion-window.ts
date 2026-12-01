import { nowIn } from '../common/time';

// Vigencia de una promoción. La web guarda las fechas elegidas en el calendario como medianoche
// UTC de ese día (2026-12-31 -> 2026-12-31T00:00:00Z) y así las muestran la web y la app. Esas
// fechas se interpretan como días completos en la zona horaria de la política: el último día vale
// hasta su medianoche local y el primero no empieza la noche anterior. Las vigencias con hora
// exacta (cupones personales de canje) se comparan tal cual.

const DAY_MS = 86_400_000;

const isCalendarDate = (d: Date) => d.getTime() % DAY_MS === 0;
const calendarDay = (d: Date) => d.toISOString().slice(0, 10);

export function promotionIsCurrent(
  p: { validFrom: Date | null; validUntil: Date | null },
  now: Date,
  timezone: string,
): boolean {
  const today = nowIn(timezone, now).date;
  if (p.validFrom) {
    const notStarted = isCalendarDate(p.validFrom)
      ? calendarDay(p.validFrom) > today
      : p.validFrom > now;
    if (notStarted) return false;
  }
  if (p.validUntil) {
    const ended = isCalendarDate(p.validUntil)
      ? calendarDay(p.validUntil) < today
      : p.validUntil < now;
    if (ended) return false;
  }
  return true;
}

/**
 * Margen para la consulta a la base: trae las promociones que podrían estar vigentes en
 * cualquier zona horaria (±14 h, redondeado a un día) y `promotionIsCurrent` decide.
 */
export function promotionWindowWhere(now: Date) {
  const later = new Date(now.getTime() + DAY_MS);
  const earlier = new Date(now.getTime() - DAY_MS);
  return [
    { OR: [{ validFrom: null }, { validFrom: { lte: later } }] },
    { OR: [{ validUntil: null }, { validUntil: { gte: earlier } }] },
  ];
}
