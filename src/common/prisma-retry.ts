import { Prisma } from '../generated/prisma/client';
import { retryWithBackoff } from './retry';

export interface SerializableRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

// P2034: conflicto de escritura, deadlock o fallo de serialización; es seguro repetir la transacción.
export const isWriteConflict = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034';

// Reintenta solo los conflictos de serialización. `fn` debe abrir una transacción nueva en cada
// llamada y no producir efectos fuera de ella.
export function withSerializableRetry<T>(
  fn: () => Promise<T>,
  opts: SerializableRetryOptions = {},
): Promise<T> {
  return retryWithBackoff(() => fn(), {
    maxAttempts: opts.maxAttempts ?? 3,
    baseDelayMs: opts.baseDelayMs ?? 50,
    maxDelayMs: opts.maxDelayMs ?? 500,
    sleep: opts.sleep,
    random: opts.random,
    shouldRetry: (outcome) => 'error' in outcome && isWriteConflict(outcome.error),
  });
}
