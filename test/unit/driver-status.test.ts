import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  automaticStatusChange,
  CONNECTION_LOST_PAUSE_MS,
  decideManualStatus,
  isFacilityOpen,
  shouldPauseForSignal,
} from '../../src/tracking/driver-status.util';

const TZ = 'America/Guayaquil'; // UTC-5, sin horario de verano
// Lunes 30/11/2026 a una hora local dada.
const monday = (hhmm: string) => new Date(`2026-11-30T${hhmm}:00-05:00`);
const weekdays = { days: [1, 2, 3, 4, 5, 6], open: '08:00', close: '18:00' };

describe('horario de la sede', () => {
  it('abierta dentro del horario y cerrada fuera de él', () => {
    assert.equal(isFacilityOpen(weekdays, TZ, monday('07:59')), false);
    assert.equal(isFacilityOpen(weekdays, TZ, monday('08:00')), true);
    assert.equal(isFacilityOpen(weekdays, TZ, monday('17:59')), true);
    assert.equal(isFacilityOpen(weekdays, TZ, monday('18:00')), false);
  });

  it('cerrada un día que no atiende', () => {
    const sunday = new Date('2026-11-29T10:00:00-05:00');
    assert.equal(isFacilityOpen(weekdays, TZ, sunday), false);
  });

  it('un horario que pasa la medianoche cuenta la madrugada para el día que abrió', () => {
    const night = { days: [1], open: '20:00', close: '02:00' };
    assert.equal(isFacilityOpen(night, TZ, monday('21:00')), true);
    assert.equal(isFacilityOpen(night, TZ, new Date('2026-12-01T01:30:00-05:00')), true);
    assert.equal(isFacilityOpen(night, TZ, new Date('2026-12-01T21:00:00-05:00')), false);
  });

  it('sin horario válido no restringe', () => {
    assert.equal(isFacilityOpen(null, TZ, monday('03:00')), true);
    assert.equal(isFacilityOpen({ days: [1], open: '8', close: '18:00' }, TZ, monday('03:00')), true);
  });
});

describe('estado automático por servicio y horario', () => {
  it('con un tramo en curso pasa a En servicio', () => {
    assert.deepEqual(
      automaticStatusChange({ status: 'AVAILABLE', hasServiceLeg: true, facilityOpen: true }),
      { status: 'ON_SERVICE', reason: null },
    );
    assert.equal(
      automaticStatusChange({ status: 'ON_SERVICE', hasServiceLeg: true, facilityOpen: false }),
      null,
    );
  });

  it('al terminar vuelve a Disponible, o a Desconectado si la sede cerró', () => {
    assert.deepEqual(
      automaticStatusChange({ status: 'ON_SERVICE', hasServiceLeg: false, facilityOpen: true }),
      { status: 'AVAILABLE', reason: null },
    );
    assert.deepEqual(
      automaticStatusChange({ status: 'ON_SERVICE', hasServiceLeg: false, facilityOpen: false }),
      { status: 'OFFLINE', reason: 'OUT_OF_HOURS' },
    );
  });

  it('disponible o en pausa con la sede cerrada se desconecta; desconectado no cambia', () => {
    for (const status of ['AVAILABLE', 'BREAK'] as const)
      assert.deepEqual(
        automaticStatusChange({ status, hasServiceLeg: false, facilityOpen: false }),
        { status: 'OFFLINE', reason: 'OUT_OF_HOURS' },
      );
    assert.equal(
      automaticStatusChange({ status: 'OFFLINE', hasServiceLeg: false, facilityOpen: false }),
      null,
    );
  });
});

describe('pausa por pérdida de señal', () => {
  const now = Date.parse('2026-11-30T15:00:00Z');
  const base = { status: 'AVAILABLE' as const, hasServiceLeg: false, statusChangedAtMs: null, now };

  it('pausa tras 5 minutos sin señal', () => {
    assert.equal(shouldPauseForSignal({ ...base, lastSignalMs: now - CONNECTION_LOST_PAUSE_MS }), true);
    assert.equal(shouldPauseForSignal({ ...base, lastSignalMs: now - CONNECTION_LOST_PAUSE_MS + 1 }), false);
  });

  it('el margen cuenta desde que quedó disponible si es posterior a la última señal', () => {
    assert.equal(
      shouldPauseForSignal({ ...base, lastSignalMs: now - 60 * 60_000, statusChangedAtMs: now - 60_000 }),
      false,
    );
  });

  it('no pausa a quien está en servicio ni a quien no está disponible, ni sin referencia', () => {
    assert.equal(shouldPauseForSignal({ ...base, hasServiceLeg: true, lastSignalMs: 0 + 1 }), false);
    assert.equal(shouldPauseForSignal({ ...base, status: 'ON_SERVICE', lastSignalMs: 1 }), false);
    assert.equal(shouldPauseForSignal({ ...base, lastSignalMs: null }), false);
  });
});

describe('lo que elige el chofer', () => {
  it('solo puede conectarse o desconectarse', () => {
    for (const requested of ['ON_SERVICE', 'BREAK'] as const) {
      const d = decideManualStatus({ requested, hasServiceLeg: false, facilityOpen: true });
      assert.equal(d.ok, false);
      assert.equal(!d.ok && d.code, 'NOT_MANUAL');
    }
  });

  it('no se desconecta con un servicio en curso', () => {
    const d = decideManualStatus({ requested: 'OFFLINE', hasServiceLeg: true, facilityOpen: true });
    assert.equal(!d.ok && d.code, 'ACTIVE_SERVICE');
  });

  it('fuera del horario de la sede no puede conectarse', () => {
    const d = decideManualStatus({ requested: 'AVAILABLE', hasServiceLeg: false, facilityOpen: false });
    assert.equal(!d.ok && d.code, 'OUT_OF_HOURS');
  });

  it('al reanudar con un servicio en curso queda En servicio', () => {
    assert.deepEqual(
      decideManualStatus({ requested: 'AVAILABLE', hasServiceLeg: true, facilityOpen: false }),
      { ok: true, status: 'ON_SERVICE' },
    );
    assert.deepEqual(
      decideManualStatus({ requested: 'AVAILABLE', hasServiceLeg: false, facilityOpen: true }),
      { ok: true, status: 'AVAILABLE' },
    );
  });
});
