import { Module } from '@nestjs/common';
import { CustomersModule } from '../customers/customers.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { KycController } from './kyc.controller';
import { KycRetentionService } from './kyc-retention.service';
import { KycService } from './kyc.service';

@Module({
  imports: [CustomersModule, NotificationsModule],
  controllers: [KycController],
  // KycCrypto llega desde CustomersModule, que también lo usa en el directorio.
  providers: [KycService, KycRetentionService],
})
export class KycModule {}
