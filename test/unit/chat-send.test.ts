import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConflictException } from '@nestjs/common';
import { ChatService } from '../../src/chat/chat.service';
import { assignedDriverUserIds } from '../../src/chat/chat-recipients';
import { NotificationsService } from '../../src/notifications/notifications.service';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_USER = '22222222-2222-4222-8222-222222222222';
const DRIVER_USER = '33333333-3333-4333-8333-333333333333';
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444';

function driverUser() {
  return {
    id: DRIVER_USER,
    role: 'DRIVER' as const,
    status: 'ACTIVE' as const,
    facilityId: null,
  };
}

function clientUser() {
  return {
    id: CUSTOMER_USER,
    role: 'CLIENT' as const,
    status: 'ACTIVE' as const,
    facilityId: null,
  };
}

function openOrder(legStatus = 'IN_PROGRESS') {
  return {
    id: ORDER_ID,
    number: 42,
    status: 'HEADING_TO_PICKUP',
    facilityId: '55555555-5555-4555-8555-555555555555',
    customerId: CUSTOMER_ID,
    customer: { userId: CUSTOMER_USER },
    legs: [{ status: legStatus, driver: { userId: DRIVER_USER } }],
  };
}

describe('envío de chat entre cliente y chofer', () => {
  it('el chofer asignado guarda el mensaje, avisa al cliente y lo emite a su sala', async () => {
    const notices: Array<{ customerId: string; category: string }> = [];
    const emitted: Array<{ senderRole: string; customerUserId: string; driverUserIds?: string[] }> = [];
    const createdAt = new Date('2026-12-23T12:00:00.000Z');

    const prisma = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          chatMessage: {
            create: async () => ({
              id: 'msg-driver',
              orderId: ORDER_ID,
              senderId: DRIVER_USER,
              senderRole: 'DRIVER',
              text: 'Voy en camino',
              createdAt,
              sender: { name: 'Carlos' },
            }),
          },
          user: { findMany: async () => [] },
        }),
    };
    const orders = { forUser: async () => openOrder() };
    const notifications = {
      notify: async (_tx: unknown, customerId: string, n: { category: string }) => {
        notices.push({ customerId, category: n.category });
      },
      notifyUser: async () => undefined,
    };
    const gateway = {
      emitChatMessage: (
        payload: { senderRole: string },
        recipients: { customerUserId: string; driverUserIds?: string[] },
      ) => {
        emitted.push({
          senderRole: payload.senderRole,
          customerUserId: recipients.customerUserId,
          driverUserIds: recipients.driverUserIds,
        });
      },
    };

    const chat = new ChatService(
      prisma as never,
      orders as never,
      notifications as never,
      gateway as never,
    );
    const wire = await chat.send(driverUser(), ORDER_ID, '  Voy en camino  ');

    assert.equal(wire.senderRole, 'DRIVER');
    assert.equal(wire.senderId, DRIVER_USER);
    assert.equal(wire.text, 'Voy en camino');
    assert.deepEqual(notices, [{ customerId: CUSTOMER_ID, category: 'CHAT' }]);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.customerUserId, CUSTOMER_USER);
    assert.deepEqual(emitted[0]?.driverUserIds, [DRIVER_USER]);
  });

  it('el mensaje del cliente no vuelve a notificar al propio cliente', async () => {
    let customerNotices = 0;
    const prisma = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          chatMessage: {
            create: async () => ({
              id: 'msg-client',
              orderId: ORDER_ID,
              senderId: CUSTOMER_USER,
              senderRole: 'CLIENT',
              text: 'Estoy en la garita',
              createdAt: new Date('2026-12-23T12:01:00.000Z'),
              sender: { name: 'Lucia' },
            }),
          },
          user: { findMany: async () => [] },
        }),
    };
    const chat = new ChatService(
      prisma as never,
      { forUser: async () => openOrder() } as never,
      {
        notify: async () => {
          customerNotices += 1;
        },
        notifyUser: async () => undefined,
      } as never,
      { emitChatMessage: () => undefined } as never,
    );

    const wire = await chat.send(clientUser(), ORDER_ID, 'Estoy en la garita');
    assert.equal(wire.senderRole, 'CLIENT');
    assert.equal(customerNotices, 0);
  });

  it('un pedido cerrado rechaza el mensaje del chofer', async () => {
    const chat = new ChatService(
      { $transaction: async () => undefined } as never,
      { forUser: async () => ({ ...openOrder(), status: 'COMPLETED' }) } as never,
      { notify: async () => undefined, notifyUser: async () => undefined } as never,
      { emitChatMessage: () => undefined } as never,
    );
    await assert.rejects(
      () => chat.send(driverUser(), ORDER_ID, 'Hola'),
      (err: unknown) => err instanceof ConflictException,
    );
  });

  it('si el socket falla, el mensaje del chofer igual queda confirmado', async () => {
    const prisma = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          chatMessage: {
            create: async () => ({
              id: 'msg-driver-2',
              orderId: ORDER_ID,
              senderId: DRIVER_USER,
              senderRole: 'DRIVER',
              text: 'Llegué',
              createdAt: new Date('2026-12-23T12:02:00.000Z'),
              sender: { name: 'Carlos' },
            }),
          },
          user: { findMany: async () => [] },
        }),
    };
    const chat = new ChatService(
      prisma as never,
      { forUser: async () => openOrder('COMPLETED') } as never,
      { notify: async () => undefined, notifyUser: async () => undefined } as never,
      {
        emitChatMessage: () => {
          throw new Error('socket caído');
        },
      } as never,
    );
    const wire = await chat.send(driverUser(), ORDER_ID, 'Llegué');
    assert.equal(wire.id, 'msg-driver-2');
  });
});

describe('aviso al cliente dentro de la transacción', () => {
  it('lee al cliente en la misma conexión que guarda la notificación', async () => {
    const db = {
      customer: {
        findUnique: async () => ({ userId: CUSTOMER_USER }),
      },
      notification: {
        create: async ({ data }: { data: Record<string, unknown> }) => ({
          id: 'n1',
          readAt: null,
          createdAt: new Date('2026-12-23T12:00:00.000Z'),
          data: null,
          ...data,
        }),
      },
    };
    const prisma = {
      customer: {
        findUnique: async () => {
          throw new Error('la consulta salió de la transacción');
        },
      },
    };
    const service = new NotificationsService(
      prisma as never,
      {} as never,
      { sendToUsers: async () => undefined } as never,
    );
    const created = await service.notify(db as never, CUSTOMER_ID, {
      orderId: ORDER_ID,
      category: 'CHAT',
      title: 'Nuevo mensaje sobre tu pedido',
      body: 'Voy en camino',
    });
    assert.equal(created.userId, CUSTOMER_USER);
    assert.equal(created.customerId, CUSTOMER_ID);
  });
});

describe('choferes del hilo', () => {
  it('el chofer que ya terminó la recogida sigue recibiendo el chat en vivo', () => {
    const ids = assignedDriverUserIds([
      { status: 'COMPLETED', driver: { userId: 'chofer-recogida' } },
      { status: 'SCHEDULED', driver: { userId: 'chofer-entrega' } },
    ]);
    assert.deepEqual(ids, ['chofer-recogida', 'chofer-entrega']);
  });
});
