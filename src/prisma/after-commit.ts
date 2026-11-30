import { AsyncLocalStorage } from 'node:async_hooks';

// Efectos hacia afuera (push, eventos del socket) que no deben salir si la transacción se
// revierte: dentro de una transacción se encolan y se ejecutan recién cuando confirma.
interface AfterCommitQueue {
  state: 'open' | 'committed' | 'rolledBack';
  tasks: Array<() => void>;
}

const store = new AsyncLocalStorage<AfterCommitQueue>();

function runSafely(task: () => void): void {
  try {
    task();
  } catch {
    // Un aviso que falla no afecta a la operación ya confirmada.
  }
}

/** Ejecuta `task` al confirmar la transacción en curso, o en el acto si no hay ninguna. */
export function runAfterCommit(task: () => void): void {
  const queue = store.getStore();
  if (!queue || queue.state === 'committed') return runSafely(task);
  if (queue.state === 'open') queue.tasks.push(task);
  // Revertida: el efecto se descarta.
}

type TransactionFn = (...args: unknown[]) => Promise<unknown>;

/**
 * Envuelve `$transaction` de Prisma: las transacciones interactivas (con función) corren con
 * su propia cola y la vacían al confirmar; si fallan, la descartan. Las de arreglo no cambian.
 */
export function withAfterCommit(original: TransactionFn): TransactionFn {
  return (arg: unknown, ...rest: unknown[]) => {
    if (typeof arg !== 'function') return original(arg, ...rest);
    const queue: AfterCommitQueue = { state: 'open', tasks: [] };
    return store.run(queue, async () => {
      let result: unknown;
      try {
        result = await original(arg, ...rest);
      } catch (err) {
        queue.state = 'rolledBack';
        queue.tasks = [];
        throw err;
      }
      queue.state = 'committed';
      const tasks = queue.tasks;
      queue.tasks = [];
      for (const task of tasks) runSafely(task);
      return result;
    });
  };
}
