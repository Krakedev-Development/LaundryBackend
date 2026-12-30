import { ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { ThrottlerLimitDetail } from '@nestjs/throttler/dist/throttler.guard.interface';

interface TrackedRequest {
  ip?: string;
  path?: string;
  originalUrl?: string;
  headers?: { authorization?: unknown };
  body?: { email?: unknown };
}

// Extrae el id de usuario de un `Authorization: Bearer <token>` verificando la firma
// (HS256, sin consultar la base). Devuelve null si falta el token o no es válido.
export function verifiedUserId(
  authorization: unknown,
  jwt: Pick<JwtService, 'verify'>,
  secret: string,
): string | null {
  if (typeof authorization !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  if (!match) return null;
  try {
    const payload = jwt.verify<{ sub?: unknown }>(match[1], { secret, algorithms: ['HS256'] });
    return typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

// Con un token válido el cupo es por usuario (evita que una red compartida agote el de todos).
// Sin él, se identifica por IP; en el inicio de sesión se añade la cuenta, de modo que los
// intentos contra un mismo correo se limitan aunque cambie la IP de origen dentro de un
// mismo equipo/red y un atacante no pueda agotar el cupo de otra cuenta.
export function throttleTracker(req: TrackedRequest, userId?: string | null): string {
  const ip = req.ip ?? 'unknown';
  const path = req.path ?? req.originalUrl ?? '';
  const email = req.body?.email;
  const perAccount =
    path.endsWith('/auth/login') ||
    path.endsWith('/auth/password-reset/request') ||
    path.endsWith('/auth/password-reset/confirm');
  // En las rutas de autenticación el token no cuenta: si no, varias cuentas propias darían
  // varios cupos y se esquivaría el freno contra fuerza bruta.
  const authRoute = perAccount || path.endsWith('/auth/register');
  if (userId && !authRoute) return `u:${userId}`;
  if (perAccount && typeof email === 'string')
    return `${ip}|${email.trim().toLowerCase().slice(0, 254)}`;
  return ip;
}

@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  private readonly reported = new Map<string, number>();
  @Inject(JwtService) private readonly jwt: JwtService;
  @Inject(ConfigService) private readonly config: ConfigService;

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
    const request = req as TrackedRequest;
    const userId = verifiedUserId(
      request.headers?.authorization,
      this.jwt,
      this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
    );
    return Promise.resolve(throttleTracker(request, userId));
  }
}
