# Pendientes de optimización del backend

Resultado de la auditoría técnica (diciembre 2026). Las Fases 1 a 3 están implementadas. Este
documento reúne lo que se dejó **pendiente a propósito**: no se descartó, solo se pospuso porque
el riesgo era mayor que el beneficio inmediato.

## 1. Refactor estructural que se pospuso (Fase 4)

Regla para retomarlo: mover código sin reescribirlo, un corte por vez, y correr `pnpm typecheck`,
`pnpm test` y `pnpm test:e2e` completos entre cortes. La suite e2e (233 pruebas) es la red de
seguridad.

### `src/orders/orders.service.ts`
Comparten billetera, franjas, incidencias y guards de versión (`version` + `status`), por eso no
se tocaron:
- **Creación y precios** (`create`, `priceLines`, promociones): billetera, idempotencia, cupo de franjas.
- **Transiciones** (`applyTransition`, `bump`, `complete`): los usan `adjustments` y `handoffs`.
- **Cancelación y recogida fallida** (`cancel`, `failedPickup`): billetera, franjas, incidencias y cargos a la vez.
- **Agenda** (`scheduleInbound`, `scheduleOutbound`, `reschedule`): reglas por rol y cupos.
- **Pagos** (`pay`, `confirmPayment`, `reviewTransferProof`, `paidAmount`): se llaman entre sí; `adjustments` depende de `paidAmount`.

Requisitos previos para abordarlos: tener extraídos `OrderLoader` y `OrderRealtimeNotifier`
(Fase 4, ronda 1) y definir primero los límites con `wallet` y `slots`. Las pruebas unitarias
`order-read-performance` y `staff-rescheduling` usan `Object.create(OrdersService.prototype)`; si
se mueve `get` o `reschedule`, hay que actualizar esos dobles.

### `src/tracking/tracking.gateway.ts`
- `emitOrderStatusChanged`: debe seguir siendo método de instancia; tres e2e lo reemplazan por asignación (`realtime-notices`, `client-reschedule-cancel`) o llaman `runDriverStatusSweep` (`drivers`).
- Fan-out de ubicación a pedidos (`broadcastDriverLocationToTrackedOrders`), emisión al mapa admin (`emitDriverToAdminMap`, `publishDriverStatusChanges`) y `handleConnection`: mezclan cachés, salas y emisiones.
- Las alertas de inactividad están duplicadas entre `broadcastDriverInactivityAlerts` y `buildAdminMapSnapshot`; la versión del snapshot no pasa `hasActiveRouteLeg`. Unificarlas cambiaría la salida: decidir primero cuál es la correcta.

## 2. Recargas redundantes de `loadOrder`
- Se pueden reducir en `scheduleInbound` y `scheduleOutbound` (reutilizar la lectura de la transacción en vez de recargar tras el commit).
- **Se evitaron a propósito** en `pay`, `confirmPayment` y `reviewTransferProof`: son flujos de dinero y bajo concurrencia podrían devolver un saldo distinto.

## 3. Otros pendientes de la auditoría
- **Reportes por agregación (A5):** `reports.service.ts` carga los pedidos del rango en memoria y calcula en JS (`report-metrics.ts`). El rango ya está acotado a 366 días. Solo vale la pena si los reportes miden lento en producción.
- **Varias instancias:** el límite de tasa, la caché de política, las cachés del gateway y los timers son en memoria. Para escalar a más de una instancia hace falta un almacén compartido (p. ej. Redis para el throttler y el adaptador de Socket.IO).
- **Reintentos fijos en los clientes (A6):** `LaundryApp/src/features/orders/model/orderDetailRead.ts` (500 ms fijos) y `LaundryDriver/src/features/driver/model/orderStatusSync.ts` (3 s fijos) deberían usar backoff exponencial con jitter y tope. `adminSocketService.ts` de la web duplica el retardo pero sin jitter.
- **Pruebas que faltan:** 404 de fotos de incidencias para el cliente, purga real contra la base, invalidación dirigida de tramos con reasignación de chofer, throttler por usuario con tráfico real.
- **Historial de ubicaciones:** `RETENTION_LOCATION_DAYS=90` por defecto; subirlo si el negocio necesita más antigüedad.
- **Variables de entorno:** la migración `20261228120000_add_query_and_retention_indexes` debe aplicarse a cada base con `pnpm prisma:deploy`.
- **Automatización (Paso 3 de la auditoría):** ESLint type-checked (`no-floating-promises`, `no-empty`), hooks pre-commit, pruebas de carga con k6 de Planta, logs estructurados y métricas del pool.
