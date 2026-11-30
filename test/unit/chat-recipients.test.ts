import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { activeLegDriverUserIds } from '../../src/chat/chat-recipients';

describe('destinatarios choferes del chat', () => {
  it('el chofer que ya terminó la recogida no recibe el chat de la entrega', () => {
    const ids = activeLegDriverUserIds([
      { status: 'COMPLETED', driver: { userId: 'chofer-recogida' } },
      { status: 'IN_PROGRESS', driver: { userId: 'chofer-entrega' } },
    ]);
    assert.deepEqual(ids, ['chofer-entrega']);
  });

  it('incluye tramos programados o en espera de entrega, sin repetir al mismo chofer', () => {
    const ids = activeLegDriverUserIds([
      { status: 'SCHEDULED', driver: { userId: 'chofer-a' } },
      { status: 'AWAITING_HANDOFF', driver: { userId: 'chofer-a' } },
    ]);
    assert.deepEqual(ids, ['chofer-a']);
  });

  it('ignora tramos cancelados y tramos sin chofer', () => {
    const ids = activeLegDriverUserIds([
      { status: 'CANCELLED', driver: { userId: 'chofer-a' } },
      { status: 'PENDING', driver: null },
    ]);
    assert.deepEqual(ids, []);
  });
});
