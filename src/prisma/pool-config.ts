import type { PoolConfig } from 'pg';

export type EnvReader = (key: string) => number | string | undefined;

function intOr(read: EnvReader, key: string, fallback: number): number {
  const value = Number(read(key));
  return Number.isInteger(value) && value >= 0 && read(key) !== '' ? value : fallback;
}

// Opciones del pool de `pg` con límites y tiempos de espera seguros por defecto.
export function buildPoolConfig(connectionString: string, read: EnvReader): PoolConfig {
  return {
    connectionString,
    max: Math.max(1, intOr(read, 'DB_POOL_MAX', 10)),
    connectionTimeoutMillis: intOr(read, 'DB_CONNECTION_TIMEOUT_MS', 5000),
    idleTimeoutMillis: intOr(read, 'DB_IDLE_TIMEOUT_MS', 30000),
    statement_timeout: intOr(read, 'DB_STATEMENT_TIMEOUT_MS', 30000),
    idle_in_transaction_session_timeout: intOr(read, 'DB_IDLE_IN_TX_TIMEOUT_MS', 30000),
    lock_timeout: intOr(read, 'DB_LOCK_TIMEOUT_MS', 10000),
  };
}
