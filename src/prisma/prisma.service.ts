import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { withAfterCommit } from './after-commit';
import { buildPoolConfig } from './pool-config';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor(config: ConfigService) {
    super({
      adapter: new PrismaPg(
        buildPoolConfig(config.getOrThrow<string>('DATABASE_URL'), (key) =>
          config.get<number | string>(key),
        ),
      ),
    });
    // Los avisos pedidos dentro de una transacción salen solo si confirma (ver after-commit).
    const self = this as unknown as { $transaction: (...args: unknown[]) => Promise<unknown> };
    self.$transaction = withAfterCommit(self.$transaction.bind(this));
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
