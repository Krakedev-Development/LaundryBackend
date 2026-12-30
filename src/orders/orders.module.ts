import { Module } from '@nestjs/common';
import { CustomersModule } from '../customers/customers.module';
import { WalletModule } from '../wallet/wallet.module';
import { SlotsModule } from '../slots/slots.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PointsModule } from '../points/points.module';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { OrderLoader } from './order-loader';
import { OrderRealtimeNotifier } from './order-realtime-notifier';
import { OrderAssignmentExpiryJob } from './order-assignment-expiry.job';
import { OrderTrackingQueryService } from './order-tracking-query.service';
import { DriverCandidatesService } from './driver-candidates.service';

@Module({
  imports: [
    CustomersModule,
    SlotsModule,
    WalletModule,
    NotificationsModule,
    PointsModule,
  ],
  controllers: [OrdersController],
  providers: [
    OrdersService,
    OrderLoader,
    OrderRealtimeNotifier,
    OrderAssignmentExpiryJob,
    OrderTrackingQueryService,
    DriverCandidatesService,
  ],
  exports: [OrdersService],
})
export class OrdersModule {}
