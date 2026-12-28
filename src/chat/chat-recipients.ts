// Choferes que reciben el chat de un pedido: solo los de tramos en curso. Quien ya terminó la
// recogida no sigue recibiendo los mensajes de la entrega que hace otro chofer.
export function activeLegDriverUserIds(
  legs: ReadonlyArray<{ status: string; driver?: { userId: string | null } | null }>,
): string[] {
  return Array.from(
    new Set(
      legs
        .filter((l) => l.status !== 'COMPLETED' && l.status !== 'CANCELLED')
        .map((l) => l.driver?.userId)
        .filter((uid): uid is string => typeof uid === 'string' && uid.length > 0),
    ),
  );
}

// Todo chofer que estuvo asignado al pedido, también si su tramo ya terminó. El chat
// sigue abierto hasta COMPLETED o CANCELLED, y ese chofer tiene que recibir el mensaje.
export function assignedDriverUserIds(
  legs: ReadonlyArray<{ status: string; driver?: { userId: string | null } | null }>,
): string[] {
  return Array.from(
    new Set(
      legs
        .filter((l) => l.status !== 'CANCELLED')
        .map((l) => l.driver?.userId)
        .filter((uid): uid is string => typeof uid === 'string' && uid.length > 0),
    ),
  );
}
