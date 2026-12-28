import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { ThrottlerLimitDetail } from '@nestjs/throttler/dist/throttler.guard.interface';

interface TrackedRequest {
  ip?: string;
  path?: string;
  originalUrl?: string;
  body?: { email?: unknown };
}

// Identifica al cliente por IP; en el inicio de sesión se añade la cuenta, de modo que los
// intentos contra un mismo correo se limitan aunque cambie la IP de origen dentro de un
// mismo equipo/red y un atacante no pueda agotar el cupo de otra cuenta.
export function throttleTracker(req: TrackedRequest): string {
  const ip = req.ip ?? 'unknown';
  const path = req.path ?? req.originalUrl ?? '';
  const email = req.body?.email;
  const perAccount =
    path.endsWith('/auth/login') ||
    path.endsWith('/auth/password-reset/request') ||
    path.endsWith('/auth/password-reset/confirm');
  if (perAccount && typeof email === 'string')
    return `${ip}|${email.trim().toLowerCase().slice(0, 254)}`;
  return ip;
}

@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  private readonly reported = new Map<string, number>();

  protected async throwThrottlingException(context: ExecutionContext, detail: ThrottlerLimitDetail): Promise<void> {
    const handler = `${context.getClass().name}.${context.getHandler().name}`;
    // One diagnostic per handler/window; never log tokens, emails or receipt contents.
    if ((this.reported.get(handler) ?? 0) <= Date.now()) {
      this.reported.set(handler, Date.now() + detail.ttl);
      this.logger.warn(JSON.stringify({ event: 'http_rate_limited', handler, limit: detail.limit,
        windowMs: detail.ttl, hits: detail.totalHits, retryAfterSeconds: detail.timeToBlockExpire }));
    }
    return super.throwThrottlingException(context, detail);
  }

  // El límite por IP aplica a las peticiones HTTP; los mensajes del WebSocket no tienen
  // petición HTTP (la app del chofer envía su posición cada pocos segundos por el socket).
  protected async shouldSkip(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    return super.shouldSkip(context);
  }

  protected getTracker(req: Record<string, any>): Promise<string> {
    return Promise.resolve(throttleTracker(req as TrackedRequest));
  }
}
