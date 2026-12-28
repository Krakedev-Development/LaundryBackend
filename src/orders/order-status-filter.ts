import { BadRequestException } from '@nestjs/common';
import { $Enums } from '../generated/prisma/client';

export const MAX_STATUS_FILTERS = 20;

// Todos los estados del modelo, también los que no salen de una transición (INCIDENT,
// CANCELLED): la sede necesita listar los pedidos retenidos. Acepta uno o varios estados
// separados por coma; con uno solo devuelve el valor tal cual y con varios, `{ in: [...] }`.
export function parseStatusFilter(
  raw: string,
): $Enums.OrderStatus | { in: $Enums.OrderStatus[] } {
  const known = Object.values($Enums.OrderStatus) as string[];
  const parts = raw.split(',').map((s) => s.trim());
  if (parts.length === 1) {
    if (!known.includes(parts[0])) throw new BadRequestException('Estado desconocido.');
    return parts[0] as $Enums.OrderStatus;
  }
  if (parts.length > MAX_STATUS_FILTERS)
    throw new BadRequestException(`Máximo ${MAX_STATUS_FILTERS} estados.`);
  if (parts.some((s) => !known.includes(s))) throw new BadRequestException('Estado desconocido.');
  const unique = Array.from(new Set(parts)) as $Enums.OrderStatus[];
  return unique.length === 1 ? unique[0] : { in: unique };
}
