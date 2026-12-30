// Caché corta de los pedidos con seguimiento en vivo de cada chofer, con invalidación dirigida.
export class TrackedLegsCache<TLeg extends { orderId: string }> {
  private readonly entries = new Map<string, { expiresAt: number; legs: TLeg[] }>();
  // Sube con cada invalidación: una consulta iniciada antes no guarda su resultado viejo.
  private generation = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get(driverId: string): TLeg[] | null {
    const cached = this.entries.get(driverId);
    return cached && cached.expiresAt > this.now() ? cached.legs : null;
  }

  currentGeneration(): number {
    return this.generation;
  }

  // Guarda solo si no hubo invalidaciones desde que se inició la consulta.
  set(driverId: string, legs: TLeg[], generation: number): void {
    if (generation !== this.generation) return;
    this.entries.set(driverId, { expiresAt: this.now() + this.ttlMs, legs });
  }

  // Descarta a los choferes indicados y a cualquiera que tuviera en caché el pedido dado.
  invalidateFor(orderId: string, driverIds: Iterable<string>): void {
    this.generation += 1;
    for (const driverId of driverIds) this.entries.delete(driverId);
    for (const [driverId, entry] of this.entries) {
      if (entry.legs.some((leg) => leg.orderId === orderId)) this.entries.delete(driverId);
    }
  }

  invalidateAll(): void {
    this.generation += 1;
    this.entries.clear();
  }
}
