import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { OrdersModule } from '../orders/orders.module';
import { TrackingModule } from '../tracking/tracking.module';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';

@Module({
  imports: [OrdersModule, NotificationsModule, TrackingModule],
  controllers: [ChatController],
  providers: [ChatService],
})
export class ChatModule {}
