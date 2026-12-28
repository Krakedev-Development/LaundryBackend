// Caché de un solo valor con "single-flight": si ya hay una construcción en curso, los demás
// esperan la misma promesa; si el último resultado es más joven que `ttlMs`, se reutiliza.
export class SingleFlightCache<T> {
  private value: { at: number; data: T } | null = null;
  private inFlight: Promise<T> | null = null;
  private generation = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  async get(build: () => Promise<T>): Promise<T> {
    if (this.value && this.now() - this.value.at < this.ttlMs) return this.value.data;
    if (this.inFlight) return this.inFlight;
    const generation = this.generation;
    const promise = build()
      .then((data) => {
        if (generation === this.generation) this.value = { at: this.now(), data };
        return data;
      })
      .finally(() => {
        if (this.inFlight === promise) this.inFlight = null;
      });
    this.inFlight = promise;
    return promise;
  }

  // Descarta el valor guardado; una construcción en curso no lo vuelve a guardar.
  invalidate(): void {
    this.generation += 1;
    this.value = null;
    this.inFlight = null;
  }
}
