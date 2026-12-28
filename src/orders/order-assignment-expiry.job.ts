import { Injectable, Logger } from '@nestjs/common';
import type { OrderStatus } from '../generated/prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { PolicyService } from '../policy/policy.service';
import { PrismaService } from '../prisma/prisma.service';
import { slotHasEnded } from './expired-slots';
import { OrderLoader } from './order-loader';
import { OrderRealtimeNotifier } from './order-realtime-notifier';

const EXPIRY_BATCH_SIZE = 200;
// Tope alto a propósito: el cursor se reinicia en cada corrida, así que un tope bajo dejaría sin
// revisar a los pedidos de id mayor si hubiera muchos asignados con franja de hoy o ayer.
const EXPIRY_MAX_BATCHES_PER_RUN = 50;

@Injectable()
export class OrderAssignmentExpiryJob {
  private expiryTimer?: ReturnType<typeof setInterval>;
  private expiryRunning = false;
  onApplicationBootstrap() {
    if (process.env.ORDER_EXPIRY_JOB === 'off') return;
    const run = () => void this.releaseExpiredDriverAssignments().catch(error => new Logger('OrderExpiry').error(error));
    run();
    this.expiryTimer = setInterval(run, 30_000);
    this.expiryTimer.unref();
  }
  onModuleDestroy() { if (this.expiryTimer) clearInterval(this.expiryTimer); }

  /** No interrumpe recorridos iniciados ni libera reservas o pagos. */
  async releaseExpiredDriverAssignments() {
    if (this.expiryRunning) return;
    this.expiryRunning = true;
    try {
      const policy = await this.policies.requireActive();
      // Ninguna franja con fecha local posterior a "mañana UTC" puede haber terminado en ninguna zona
      // horaria (UTC-12 a UTC+14), por lo que el prefiltro por fecha nunca descarta un pedido vencido.
      const tomorrowUtc = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1));
      let lastId: string | undefined;
      for (let batch = 0; batch < EXPIRY_MAX_BATCHES_PER_RUN; batch++) {
        const orders = await this.prisma.order.findMany({
          where: {
            status: { in: ['PICKUP_ASSIGNED', 'DELIVERY_ASSIGNED'] },
            legs: { some: { status: 'SCHEDULED', driverId: { not: null }, slotId: { not: null }, slot: { date: { lte: tomorrowUtc } } } },
            ...(lastId ? { id: { gt: lastId } } : {}),
          },
          select: {
            id: true,
            number: true,
            status: true,
            version: true,
            legs: { select: { id: true, kind: true, status: true, driverId: true, driver: { select: { userId: true } }, slot: { select: { date: true, endTime: true } } } },
          },
          orderBy: { id: 'asc' },
          take: EXPIRY_BATCH_SIZE,
        });
        if (!orders.length) break;
        lastId = orders[orders.length - 1].id;
        await this.releaseExpiredBatch(orders, policy.timezone);
        if (orders.length < EXPIRY_BATCH_SIZE) break;
      }
    } finally { this.expiryRunning = false; }
  }

  /**
   * El guard de versión (`version` + `status` en el updateMany) evita la doble escritura cuando
   * varias réplicas barren el mismo pedido: solo una consigue actualizar la fila y las demás la omiten.
   */
  private async releaseExpiredBatch(
    orders: Array<{
      id: string;
      number: number | string;
      status: OrderStatus;
      version: number;
      legs: Array<{
        id: string;
        kind: 'INBOUND' | 'OUTBOUND';
        status: string;
        driverId: string | null;
        driver: { userId: string } | null;
        slot: { date: Date; endTime: string } | null;
      }>;
    }>,
    timezone: string,
  ) {
    for (const order of orders) {
      const kind = order.status === 'PICKUP_ASSIGNED' ? 'INBOUND' : 'OUTBOUND';
      const leg = order.legs.find(item => item.kind === kind);
      if (!leg?.driverId || !leg.driver || leg.status !== 'SCHEDULED' || !leg.slot || !slotHasEnded(leg.slot, timezone)) continue;
      const userId = leg.driver.userId;
      const status = kind === 'INBOUND' ? 'CONFIRMED' : 'READY_FOR_DELIVERY';
      const updated = await this.prisma.$transaction(async tx => {
        const result = await tx.order.updateMany({ where: { id: order.id, version: order.version, status: order.status }, data: { status, version: { increment: 1 } } });
        if (!result.count) return null;
        await tx.fulfillmentLeg.update({ where: { id: leg.id }, data: { driverId: null } });
        await tx.orderEvent.create({ data: { orderId: order.id, status, title: 'Asignación retirada por horario vencido', description: 'La sede debe reprogramar y asignar nuevamente el servicio.' } });
        await this.notifications.notifyUser(tx, userId, { orderId: order.id, category: 'ORDER_STATUS', title: 'Servicio retirado por horario vencido', body: 'La franja del pedido #' + order.number + ' terminó. Se retiró de tu bandeja; la sede coordinará la reprogramación.', data: { type: 'ORDER_ASSIGNMENT_EXPIRED', orderId: order.id, leg: kind } });
        return this.loader.load(order.id, tx);
      });
      if (updated) this.realtime.notifyOrderRealtimeStatus(updated, [userId]);
    }
  }
  constructor(
    private readonly prisma: PrismaService,
    private readonly policies: PolicyService,
    private readonly notifications: NotificationsService,
    private readonly loader: OrderLoader,
    private readonly realtime: OrderRealtimeNotifier,
  ) {}
}
