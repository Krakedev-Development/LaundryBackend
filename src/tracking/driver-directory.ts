import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

// Datos del chofer para el mapa operativo; la posición se toma de la memoria si es reciente.
export interface CachedDriverProfile {
  driverId: string;
  name: string;
  phone: string | null;
  vehicle: string | null;
  plate: string | null;
  status: string;
  facilityId: string;
  zoneId: string;
  latitude: number | null;
  longitude: number | null;
  locationAt: string | null;
}

const DRIVER_PROFILE_TTL_MS = 60_000;

@Injectable()
export class DriverDirectory {
  // Cachés para no consultar la base en cada posición (el chofer envía una cada pocos segundos).
  private readonly driverIdByUser = new Map<string, string>();
  private readonly driverProfiles = new Map<
    string,
    { expiresAt: number; profile: CachedDriverProfile }
  >();

  constructor(private readonly prisma: PrismaService) {}

  cachedDriverId(userId: string): string | undefined {
    return this.driverIdByUser.get(userId);
  }

  // Descarta el perfil del chofer en memoria (estado, vehículo, placa o sede cambiaron).
  invalidateDriverProfile(driverId: string): void {
    this.driverProfiles.delete(driverId);
  }

  async loadDriverProfile(driverId: string): Promise<CachedDriverProfile | null> {
    const cached = this.driverProfiles.get(driverId);
    if (cached && cached.expiresAt > Date.now()) return cached.profile;
    const d = await this.prisma.driver.findUnique({
      where: { id: driverId },
      include: {
        user: { select: { name: true, phone: true } },
        facility: { select: { id: true, zoneId: true } },
      },
    });
    if (!d) {
      this.driverProfiles.delete(driverId);
      return null;
    }
    const profile: CachedDriverProfile = {
      driverId: d.id,
      name: d.user.name,
      phone: d.user.phone,
      vehicle: d.vehicle,
      plate: d.plate,
      status: d.status,
      facilityId: d.facilityId,
      zoneId: d.facility.zoneId,
      latitude: d.latitude !== null ? Number(d.latitude) : null,
      longitude: d.longitude !== null ? Number(d.longitude) : null,
      locationAt: d.locationAt ? d.locationAt.toISOString() : null,
    };
    this.driverProfiles.set(driverId, {
      expiresAt: Date.now() + DRIVER_PROFILE_TTL_MS,
      profile,
    });
    return profile;
  }

  async resolveDriverId(userId: string): Promise<string | null> {
    const cached = this.driverIdByUser.get(userId);
    if (cached) return cached;
    const driver = await this.prisma.driver.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!driver) return null;
    this.driverIdByUser.set(userId, driver.id);
    return driver.id;
  }
}
