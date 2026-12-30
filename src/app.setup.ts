import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import { PrismaExceptionFilter } from './common/filters/prisma-exception.filter';
import { TrimPipe } from './common/pipes/trim.pipe';
import { parseTrustProxy } from './config/trust-proxy';
import { ConfiguredIoAdapter } from './tracking/configured-io.adapter';

// Configuración HTTP compartida por el arranque real y las pruebas e2e.
export function configureApp(app: INestApplication): void {
  const config = app.get(ConfigService);
  // Por defecto no se confía en ningún proxy; solo se activa con TRUST_PROXY.
  app
    .getHttpAdapter()
    .getInstance()
    .set('trust proxy', parseTrustProxy(config.get<string>('TRUST_PROXY')));
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new TrimPipe(),
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new PrismaExceptionFilter());
  const origins = (config.get<string>('CORS_ORIGINS') ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (origins.length === 0)
    new Logger('CORS').warn('CORS_ORIGINS vacío: se rechazan todos los orígenes de navegador.');
  app.enableCors({ origin: origins, credentials: true, exposedHeaders: ['Retry-After'] });
  // El WebSocket usa la misma lista de orígenes que el HTTP.
  app.useWebSocketAdapter(new ConfiguredIoAdapter(app, origins));
  app.enableShutdownHooks();
}
