import { zonedToUtc } from '../common/time';

type ScheduledLeg = {
  kind: 'INBOUND' | 'OUTBOUND';
  status: string;
  slot: { date: Date; endTime: string } | null;
};

export function slotHasEnded(slot: NonNullable<ScheduledLeg['slot']>, timezone: string, now = new Date()) {
  return zonedToUtc(slot.date.toISOString().slice(0, 10), slot.endTime, timezone) <= now;
}

export function expiredScheduledLegs(legs: ScheduledLeg[], timezone: string, now = new Date()) {
  return legs.filter(l => ['PENDING', 'SCHEDULED'].includes(l.status)
    && l.slot && slotHasEnded(l.slot, timezone, now)).map(l => l.kind);
}
