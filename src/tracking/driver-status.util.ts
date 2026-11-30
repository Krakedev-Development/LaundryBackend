import { nowIn } from '../common/time';

// Estado operativo del chofer. Disponible y Desconectado los elige el chofer; En servicio y En
// pausa los calcula el sistema (servicio en curso y pérdida de señal).
export type DriverStatusValue = 'AVAILABLE' | 'ON_SERVICE' | 'BREAK' | 'OFFLINE';

export type DriverStatusReason =
  // Pausa automática: sin conexión ni GPS durante el margen permitido.
  | 'CONNECTION_LOST'
  // Desconexión automática: la sede cerró y el chofer no tenía un servicio en curso.
  | 'OUT_OF_HOURS';

export interface DriverStatusChange {
  status: DriverStatusValue;
  reason: DriverStatusReason | null;
}

/** Sin conexión ni GPS durante este tiempo, un chofer disponible pasa a En pausa. */
export const CONNECTION_LOST_PAUSE_MS = 5 * 60 * 1000;

/** Estados de tramo en los que el chofer está haciendo el servicio (desde "Iniciar recorrido"). */
export const SERVICE_LEG_STATUSES = ['IN_PROGRESS', 'AWAITING_HANDOFF'] as const;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * ¿La sede está abierta en este instante? Usa el horario de atención guardado en la sede
 * (`{ days: [0..6], open: 'HH:mm', close: 'HH:mm' }`, 0 = domingo) en la zona horaria de la
 * política. Sin horario válido no se restringe. Si cierra después de medianoche, el tramo de la
 * madrugada cuenta para el día en que abrió.
 */
export function isFacilityOpen(openingHours: unknown, timezone: string, at = new Date()): boolean {
  const oh = openingHours as { days?: unknown; open?: unknown; close?: unknown } | null;
  if (!oh || typeof oh !== 'object' || !Array.isArray(oh.days)) return true;
  const { open, close } = oh;
  if (typeof open !== 'string' || typeof close !== 'string' || !HHMM.test(open) || !HHMM.test(close))
    return true;
  const days = oh.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  const { date, time } = nowIn(timezone, at);
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (open === close) return days.includes(dow);
  if (open < close) return days.includes(dow) && time >= open && time < close;
  const previous = (dow + 6) % 7;
  return (days.includes(dow) && time >= open) || (days.includes(previous) && time < close);
}

/**
 * Cambio automático por servicio y horario, o null si el estado actual ya es el correcto.
 * - Con un tramo en curso: En servicio.
 * - Al terminar el servicio: vuelve a Disponible, o a Desconectado si la sede ya cerró.
 * - Disponible o En pausa con la sede cerrada: Desconectado.
 */
export function automaticStatusChange(input: {
  status: DriverStatusValue;
  hasServiceLeg: boolean;
  facilityOpen: boolean;
}): DriverStatusChange | null {
  const { status, hasServiceLeg, facilityOpen } = input;
  if (hasServiceLeg) return status === 'ON_SERVICE' ? null : { status: 'ON_SERVICE', reason: null };
  if (status === 'ON_SERVICE')
    return facilityOpen
      ? { status: 'AVAILABLE', reason: null }
      : { status: 'OFFLINE', reason: 'OUT_OF_HOURS' };
  if ((status === 'AVAILABLE' || status === 'BREAK') && !facilityOpen)
    return { status: 'OFFLINE', reason: 'OUT_OF_HOURS' };
  return null;
}

/**
 * ¿Pausar por pérdida de señal? Solo a un chofer Disponible sin servicio en curso: con un pedido
 * en ruta sigue En servicio y el mapa muestra la alerta de chofer sin señal. La referencia es la
 * última señal (conexión o GPS) o, si es posterior, el momento en que quedó Disponible.
 */
export function shouldPauseForSignal(input: {
  status: DriverStatusValue;
  hasServiceLeg: boolean;
  lastSignalMs: number | null;
  statusChangedAtMs: number | null;
  now: number;
}): boolean {
  if (input.status !== 'AVAILABLE' || input.hasServiceLeg) return false;
  const reference = Math.max(input.lastSignalMs ?? 0, input.statusChangedAtMs ?? 0);
  if (!reference) return false;
  return input.now - reference >= CONNECTION_LOST_PAUSE_MS;
}

export type ManualStatusDecision =
  | { ok: true; status: DriverStatusValue }
  | { ok: false; code: 'NOT_MANUAL' | 'ACTIVE_SERVICE' | 'OUT_OF_HOURS'; message: string };

/** Lo que el chofer elige: conectarse (Disponible) o desconectarse. */
export function decideManualStatus(input: {
  requested: DriverStatusValue;
  hasServiceLeg: boolean;
  facilityOpen: boolean;
}): ManualStatusDecision {
  const { requested, hasServiceLeg, facilityOpen } = input;
  if (requested !== 'AVAILABLE' && requested !== 'OFFLINE')
    return {
      ok: false,
      code: 'NOT_MANUAL',
      message: 'En servicio y En pausa los calcula el sistema; solo puedes conectarte o desconectarte.',
    };
  if (requested === 'OFFLINE')
    return hasServiceLeg
      ? {
          ok: false,
          code: 'ACTIVE_SERVICE',
          message: 'Termina el servicio en curso antes de desconectarte.',
        }
      : { ok: true, status: 'OFFLINE' };
  if (hasServiceLeg) return { ok: true, status: 'ON_SERVICE' };
  if (!facilityOpen)
    return {
      ok: false,
      code: 'OUT_OF_HOURS',
      message: 'Tu sede está fuera de su horario de atención; podrás conectarte cuando abra.',
    };
  return { ok: true, status: 'AVAILABLE' };
}
