# Pruebas de carga con k6

k6 es un binario externo; no es una dependencia de npm.

## Advertencia

Apunta SOLO a un entorno de desarrollo o de pruebas. Nunca a producción: la prueba crea carga sostenida, inicia sesión con una cuenta real y puede disparar límites de tasa.

## Instalar k6

- Windows: `winget install k6` o `choco install k6`.
- macOS: `brew install k6`.
- Linux y otras opciones: https://grafana.com/docs/k6/latest/set-up/install-k6/

## Escenario Planta

`load/planta.k6.js` imita la pantalla Planta. Inicia sesión una vez y, por iteración, pide `GET /orders?status=<estados separados por coma>` y el detalle `GET /orders/:id` de los primeros resultados. Sube hasta unos 20 usuarios virtuales.

Umbrales: `http_req_failed < 1%`, `p(95) < 800 ms` y cero respuestas 429 (contador `responses_429`). Si alguno se incumple, k6 termina con código distinto de cero.

```powershell
k6 run -e K6_EMAIL=planta@ejemplo.local -e K6_PASSWORD=tu-clave load/planta.k6.js
```

Variables:

- `K6_EMAIL`, `K6_PASSWORD`: credenciales de un usuario con acceso a la lista de pedidos (obligatorias).
- `BASE_URL`: por defecto `http://localhost:4000/api/v1`.
- `K6_STATUSES`: estados de pedido separados por coma (máximo 20, ver `src/orders/order-status-filter.ts`).
- `K6_DETAIL_COUNT`: cuántos pedidos de la lista se abren en detalle por iteración (por defecto 5).

Con 20 usuarios virtuales el límite de solicitudes por usuario (`THROTTLE_LIMIT`) puede dar 429; en el entorno de pruebas súbelo o ajusta el escenario.
