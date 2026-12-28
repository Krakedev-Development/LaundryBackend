import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import type { AuthUser } from '../common/decorators/auth.decorators';
import { PolicyService } from '../policy/policy.service';
import { PrismaService } from '../prisma/prisma.service';
import { evaluateDriverCandidates } from './driver-candidates.util';
import { TrackingGateway } from '../tracking/tracking.gateway';
import { MapboxDirectionsService } from '../tracking/mapbox-directions.service';
import { OrderLoader } from './order-loader';
import { assertCanView } from './order-access';

@Injectable()
export class DriverCandidatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policies: PolicyService,
    private readonly loader: OrderLoader,
    @Optional() private readonly trackingGateway?: TrackingGateway,
    @Optional() private readonly directions?: MapboxDirectionsService,
  ) {}

  async driverCandidates(
    user: AuthUser,
    id: string,
    requestedLeg?: 'INBOUND' | 'OUTBOUND',
  ) {
    const order = await this.loader.load(id);
    assertCanView(user, order);

    const legKind: 'INBOUND' | 'OUTBOUND' =
      requestedLeg ??
      ([
        'READY_FOR_DELIVERY',
        'DELIVERY_ASSIGNED',
        'OUT_FOR_DELIVERY',
        'ARRIVED_FOR_DELIVERY',
      ].includes(order.status)
        ? 'OUTBOUND'
        : 'INBOUND');

    const targetLeg = order.legs.find((l) => l.kind === legKind) ?? order.legs[0];
    if (!targetLeg) {
      throw new NotFoundException('El pedido no tiene un tramo logístico válido.');
    }

    const [policy, facility, drivers] = await Promise.all([
      this.policies.requireActive().catch(() => null),
      this.prisma.facility.findUnique({
        where: { id: order.facilityId },
        select: { id: true, zoneId: true, latitude: true, longitude: true },
      }),
      this.prisma.driver.findMany({
        where:
          user.role === 'SUPERVISOR'
            ? { facilityId: user.facilityId ?? '00000000-0000-0000-0000-000000000000' }
            : { facilityId: order.facilityId },
        include: {
          user: { select: { name: true, phone: true } },
          zones: { select: { zoneId: true } },
          legs: {
            where: {
              status: { notIn: ['COMPLETED', 'CANCELLED'] },
            },
            orderBy: [{ scheduledDate: 'asc' }, { id: 'asc' }],
            select: {
              latitude: true,
              longitude: true,
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    if (!facility) {
      throw new NotFoundException('La sede del pedido no existe.');
    }

    const targetCoord = {
      lat: Number(targetLeg.latitude),
      lng: Number(targetLeg.longitude),
    };
    const facilityCoord = {
      lat: Number(facility.latitude),
      lng: Number(facility.longitude),
    };

    const result = evaluateDriverCandidates(
      drivers.map((d) => {
        const live = this.trackingGateway?.getLatestDriverLocation(d.id);
        return {
          driverId: d.id,
          name: d.user.name,
          phone: d.user.phone,
          vehicle: d.vehicle,
          plate: d.plate,
          status: d.status,
          facilityId: d.facilityId,
          authorizedZoneIds: d.zones.map((z) => z.zoneId),
          lat: live?.lat ?? (d.latitude !== null ? Number(d.latitude) : null),
          lng: live?.lng ?? (d.longitude !== null ? Number(d.longitude) : null),
          locationAtMs: live
            ? live.timestamp
            : d.locationAt
              ? d.locationAt.getTime()
              : null,
          activeStops: d.legs.map((l) => ({
            lat: Number(l.latitude),
            lng: Number(l.longitude),
          })),
          activeLegsCount: d.legs.length,
        };
      }),
      {
        facilityId: order.facilityId,
        zoneId: facility.zoneId,
        target: targetCoord,
        facilityCoord,
        enforceDriverLimit: Boolean(policy?.enforceDriverLimit),
        driverLimit: policy?.driverLimit ?? null,
      },
    );

    // Refinar ETA/distancia real con Mapbox Directions (cacheado 5 min) para los top 3 con GPS fresco.
    if (this.directions) {
      const topFresh = result.candidates.filter((c) => c.gpsFresh).slice(0, 3);
      await Promise.all(
        topFresh.map(async (cand) => {
          const row = drivers.find((d) => d.id === cand.driverId);
          if (!row) return;
          const live = this.trackingGateway?.getLatestDriverLocation(row.id);
          const lat = live?.lat ?? (row.latitude !== null ? Number(row.latitude) : null);
          const lng = live?.lng ?? (row.longitude !== null ? Number(row.longitude) : null);
          if (lat === null || lng === null) return;
          try {
            const route = await this.directions!.getRouteWithGeometry(
              { latitude: lat, longitude: lng },
              { latitude: targetCoord.lat, longitude: targetCoord.lng },
              { originBearing: live?.heading },
            );
            if (route) {
              cand.distanceMeters = Math.round(route.distanceMeters);
              cand.etaSeconds = Math.round(route.durationSeconds);
            }
          } catch {
            // Conserva estimación Haversine si Mapbox falla.
          }
        }),
      );
    }

    return {
      orderId: order.id,
      leg: legKind,
      facilityId: order.facilityId,
      zoneId: facility.zoneId,
      candidates: result.candidates,
      excluded: result.excluded,
    };
  }
}
