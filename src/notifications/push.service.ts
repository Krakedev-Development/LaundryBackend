import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mapWithConcurrency } from '../common/concurrency';
import { retryWithBackoff } from '../common/retry';
import { PrismaService } from '../prisma/prisma.service';

export interface ExpoPushMessage {
  to: string;
  title: string;
  body: string;
  sound?: 'default' | null;
  data?: Record<string, unknown>;
  channelId?: string;
  priority?: 'default' | 'normal' | 'high';
}

export interface ExpoPushTicket {
  status: 'ok' | 'error';
  id?: string;
  message?: string;
  details?: { error?: string };
}

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_PUSH_TOKEN_RE = /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/;
const EXPO_BATCH_SIZE = 100;
const EXPO_BATCH_CONCURRENCY = 3;
const EXPO_DEFAULT_TIMEOUT_MS = 10_000;
const EXPO_MAX_ATTEMPTS = 3;
const EXPO_RETRY_BASE_MS = 500;
const EXPO_RETRY_MAX_MS = 5_000;

const isRetryableStatus = (status: number): boolean => status === 429 || status >= 500;

function retryAfterMs(res: Response): number | undefined {
  const header = res.headers.get('retry-after');
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

export function isExpoPushToken(token: string): boolean {
  return EXPO_PUSH_TOKEN_RE.test(token.trim());
}

/** Dispatches push notifications via the Expo Push API and deactivates invalid tokens. */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async sendToExpoApi(messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]> {
    if (
      messages.length === 0 ||
      process.env.NODE_ENV === 'test' ||
      this.config.get<string>('PUSH_ENABLED') === 'false'
    ) {
      return [];
    }

    const accessToken = this.config.get<string>('EXPO_ACCESS_TOKEN')?.trim();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    };

    const timeoutMs = this.config.get<number>('EXPO_PUSH_TIMEOUT_MS') ?? EXPO_DEFAULT_TIMEOUT_MS;
    const batches: ExpoPushMessage[][] = [];
    for (let i = 0; i < messages.length; i += EXPO_BATCH_SIZE) {
      batches.push(messages.slice(i, i + EXPO_BATCH_SIZE));
    }
    const perBatch = await mapWithConcurrency(batches, EXPO_BATCH_CONCURRENCY, (batch) =>
      this.sendBatch(batch, headers, timeoutMs),
    );
    return perBatch.flat();
  }

  // Devuelve siempre un ticket por mensaje y en el mismo orden (sendToUsers los empareja por
  // índice); si el lote falla, sus mensajes quedan con un ticket de error sin detalle de token.
  private async sendBatch(
    batch: ExpoPushMessage[],
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<ExpoPushTicket[]> {
    const failed = (message: string): ExpoPushTicket[] =>
      batch.map(() => ({ status: 'error', message }));
    try {
      const res = await retryWithBackoff(
        () =>
          fetch(EXPO_PUSH_URL, {
            method: 'POST',
            headers,
            body: JSON.stringify(batch),
            signal: AbortSignal.timeout(timeoutMs),
          }),
        {
          maxAttempts: EXPO_MAX_ATTEMPTS,
          baseDelayMs: EXPO_RETRY_BASE_MS,
          maxDelayMs: EXPO_RETRY_MAX_MS,
          shouldRetry: (outcome) => 'error' in outcome || isRetryableStatus(outcome.result.status),
          retryAfterMs: (outcome) => ('result' in outcome ? retryAfterMs(outcome.result) : undefined),
        },
      );
      if (!res.ok) {
        this.logger.warn(`Expo Push API respondió ${res.status}`);
        return failed(`Expo respondió ${res.status}`);
      }
      const json = (await res.json()) as { data?: ExpoPushTicket[] };
      if (!Array.isArray(json.data)) return failed('Respuesta de Expo sin tickets');
      return batch.map((_, i) => json.data?.[i] ?? { status: 'error', message: 'Ticket ausente' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Error enviando push a Expo: ${message}`);
      return failed(message);
    }
  }

  async sendToUsers(
    userIds: string[],
    input: {
      title: string;
      body: string;
      data?: Record<string, unknown>;
      channelId?: string;
    },
  ): Promise<void> {
    const uniqueIds = Array.from(
      new Set(userIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (uniqueIds.length === 0) return;

    try {
      const devices = await this.prisma.deviceToken.findMany({
        where: { userId: { in: uniqueIds }, active: true },
        select: { token: true },
      });
      const validTokens = devices
        .map((d) => d.token)
        .filter((token) => isExpoPushToken(token));
      if (validTokens.length === 0) return;

      const messages: ExpoPushMessage[] = validTokens.map((to) => ({
        to,
        title: input.title,
        body: input.body,
        sound: 'default',
        priority: 'high',
        ...(input.channelId ? { channelId: input.channelId } : {}),
        ...(input.data ? { data: input.data } : {}),
      }));

      const tickets = await this.sendToExpoApi(messages);
      const invalidTokens: string[] = [];
      for (let i = 0; i < tickets.length; i++) {
        const ticket = tickets[i];
        const token = messages[i]?.to;
        if (
          token &&
          ticket?.status === 'error' &&
          ticket.details?.error === 'DeviceNotRegistered'
        ) {
          invalidTokens.push(token);
        }
      }
      if (invalidTokens.length > 0) {
        await this.prisma.deviceToken.updateMany({
          where: { token: { in: invalidTokens } },
          data: { active: false },
        });
      }
    } catch (err) {
      this.logger.warn(
        `No se pudo despachar push a usuarios: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
