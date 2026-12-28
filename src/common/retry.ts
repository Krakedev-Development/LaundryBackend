export type RetryOutcome<T> = { error: unknown } | { result: T };

export interface RetryOptions<T> {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  shouldRetry: (outcome: RetryOutcome<T>) => boolean;
  // Espera pedida por el servidor (p. ej. Retry-After); se acota a maxDelayMs.
  retryAfterMs?: (outcome: RetryOutcome<T>) => number | undefined;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Reintenta con retroceso exponencial y jitter completo: la espera es aleatoria entre
// 0 y min(maxDelayMs, baseDelayMs * 2^(intento-1)). Tras agotar los intentos, relanza el
// último error o devuelve el último resultado.
export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions<T>,
): Promise<T> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  const baseDelayMs = opts.baseDelayMs ?? 500;
  const maxDelayMs = opts.maxDelayMs ?? 10_000;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;

  for (let attempt = 1; ; attempt++) {
    let outcome: RetryOutcome<T>;
    try {
      outcome = { result: await fn(attempt) };
    } catch (error) {
      outcome = { error };
    }
    const retry = attempt < maxAttempts && opts.shouldRetry(outcome);
    if (!retry) {
      if ('error' in outcome) throw outcome.error;
      return outcome.result;
    }
    const hinted = opts.retryAfterMs?.(outcome);
    const delay =
      hinted !== undefined && hinted >= 0
        ? Math.min(hinted, maxDelayMs)
        : Math.floor(random() * Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)));
    await sleep(delay);
  }
}
