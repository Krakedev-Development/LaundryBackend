import { Injectable } from '@nestjs/common';

// Las presencias sin conexión más viejas que esto ya no aportan como "visto por última vez".
const DRIVER_PRESENCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface DriverPresence {
  connected: number;
  lastSeenAt: number;
}

@Injectable()
export class DriverPresenceRegistry {
  // Conexiones en vivo de cada chofer (por id de usuario): estar conectado cuenta como señal
  // aunque el chofer esté quieto y no envíe GPS.
  private readonly driverPresence = new Map<string, DriverPresence>();

  markDriverPresence(userId: string, delta: 1 | -1): void {
    const current = this.driverPresence.get(userId) ?? { connected: 0, lastSeenAt: 0 };
    this.driverPresence.set(userId, {
      connected: Math.max(0, current.connected + delta),
      lastSeenAt: Date.now(),
    });
  }

  // Quita presencias sin conexión y muy antiguas; las recientes siguen sirviendo como "visto por última vez".
  pruneDriverPresence(now = Date.now()): void {
    for (const [userId, presence] of this.driverPresence) {
      if (presence.connected === 0 && now - presence.lastSeenAt > DRIVER_PRESENCE_MAX_AGE_MS) {
        this.driverPresence.delete(userId);
      }
    }
  }

  get(userId: string): DriverPresence | undefined {
    return this.driverPresence.get(userId);
  }
}
