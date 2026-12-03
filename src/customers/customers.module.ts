import { Module, forwardRef } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { WalletModule } from '../wallet/wallet.module';
import {
  CustomersController,
  CustomersDirectoryController,
} from './customers.controller';
import { KycCrypto } from '../kyc/kyc-crypto';
import { CustomersService } from './customers.service';

@Module({
  imports: [
    forwardRef(() => WalletModule),
    forwardRef(() => NotificationsModule),
  ],
  controllers: [CustomersController, CustomersDirectoryController],
  providers: [CustomersService, KycCrypto],
  exports: [CustomersService, KycCrypto],
})
export class CustomersModule {}
