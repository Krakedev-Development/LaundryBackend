# LaundryBackend

API de Laundry en NestJS 12, Prisma 7 y PostgreSQL. Gestor de paquetes: pnpm.

Principio: el repositorio no contiene datos de negocio. No hay semillas de catálogo, sedes, usuarios, tarifas ni promociones. El único dato de arranque es el primer administrador, tomado de variables de entorno. Cortes, cargos, IVA y demás reglas los define el administrador mediante la política de negocio (`POST /api/v1/policy`); mientras un parámetro no esté configurado, la regla que lo necesita se rechaza con un error explícito en lugar de asumir un valor.

## Puesta en marcha

Requiere Node 22.13 o superior, pnpm y Docker.

```powershell
pnpm install
copy .env.example .env      # completar (incluye THROTTLE_*, AUTH_THROTTLE_LIMIT) secretos (>= 32 caracteres, distintos entre sí) y contraseñas
docker compose up -d        # PostgreSQL en el puerto POSTGRES_PORT (5433 por defecto)
pnpm prisma:deploy          # aplica migraciones
pnpm db:bootstrap           # crea el primer administrador (BOOTSTRAP_ADMIN_*)
pnpm start:dev
```

El administrador de arranque queda en estado `PASSWORD_CHANGE_REQUIRED`: debe cambiar su contraseña con `POST /api/v1/auth/change-password` antes de operar.

## Estado actual

Implementado: autenticación (registro de clientes, login, refresh con rotación y detección de reuso, cambio de contraseña, argon2), roles (CLIENT, DRIVER, SUPERVISOR, ADMIN), alta de choferes y personal por el administrador, política de negocio versionada con auditoría, y el esquema Prisma canónico de todo el dominio.

Fase 1 (administrable solo por ADMIN, lectura para cualquier usuario autenticado; sin borrado, se desactiva): zonas con polígono y resolución de cobertura por coordenada (`/zones`), sedes (`/facilities`), catálogo de prendas, servicios, extras, membresías y recompensas (`/catalog/*`) y promociones (`/catalog/promotions`, solo administrador). Cada cambio queda en `AuditLog`.

Fase 2: agenda (`/slots`). Franjas por sede, contexto (recogida con chofer, entrega con chofer, retiro en sede) y fecha, sin solapamientos ni fechas pasadas (según la zona horaria de la política). El supervisor gestiona solo su sede; el cliente ve únicamente franjas futuras con cupo y sin capacidad interna. `SlotsService.reserveCapacity/releaseCapacity` reservan cupos de forma atómica (la condición vive en el `UPDATE`) y los usará la creación de pedidos.

Fase 3: direcciones del cliente (`/customers/me/addresses`) y pedidos (`/orders`). Creación con precio calculado solo en el servidor (Decimal; prendas o peso estimado, extras, membresía, promoción, logística e IVA desde la política), cobertura por polígono de zona, reserva atómica de cupos, congelado de precios y de `policyVersion`, e idempotencia por cabecera `Idempotency-Key`. Máquina de estados canónica con rol autorizado por transición y concurrencia optimista (`expectedVersion`); las transiciones de pago, despacho, custodia, pesaje y ajustes están protegidas por una "puerta": el endpoint genérico no las ejecuta, las dispara el módulo dueño de la evidencia. Despacho básico (`/orders/:id/assign`, respeta el límite de servicios por chofer de la política), programación de entrega, y cancelación con cargo por cancelación tardía y bloqueo por cargos según la política. Sin monto mínimo configurado no se impone ninguno.

Fase 4: billetera y pago, custodia, pesaje y ajustes.

- Billetera (`/wallet`): saldo derivado del libro mayor inmutable; abono manual del administrador con comprobante e idempotencia (mientras no haya proveedor de pagos); pago de cargos; condonación por el administrador. Los movimientos de un cliente se serializan con bloqueo de fila, así que pagos simultáneos no sobregiran.
- Pago (`POST /orders/:id/pay`): salda con la billetera lo pendiente y confirma el pedido; sirve también para la diferencia por ajustes. Cancelar un pedido pagado reembolsa a la billetera. `/complete` exige cero saldo pendiente.
- Custodia (`/orders/:id/handoffs/issue|verify`, `/handoffs/:id/revoke`): cinco tipos de traspaso, cada uno con quién presenta (cliente o chofer) y quién verifica (chofer o personal). Código de 6 dígitos y token QR guardados solo como HMAC/hash; vigencia e intentos máximos vienen de la política; el bloqueo por intentos fallidos persiste aunque la petición falle; toda acción queda en `HandoffAudit`. Verificar correctamente mueve el pedido (puerta HANDOFF).
- Pesaje y ajustes (`/orders/:id/weight|adjustments|pricing/resolve`): en pedidos por peso se recalcula con la política y el precio por libra congelados; un aumento requiere aprobación del cliente, una rebaja se aplica sola y se devuelve a la billetera. Los ajustes manuales se expresan como impacto en el total (impuesto incluido).

Fase 5: KYC, puntos, incidencias, chat y notificaciones.

- Registro y KYC: el cliente se registra con nombre y apellido, sube selfie y cédula (frente y reverso) con `PUT /kyc/me/documents/:type` (JPEG, PNG o WebP validados por contenido, máx. 6 MB; se guardan en la base de datos mientras no haya proveedor de almacenamiento) y envía con `POST /kyc/me/submit` indicando el número de cédula (formato y dígito verificador). Queda `PENDING`: puede entrar y consultar, pero toda acción de cliente responde 403 hasta que el administrador apruebe (`KycGuard`, siempre activo; solo auth, KYC y avisos quedan exentos). Solo el ADMIN ve la cola, la ficha y las imágenes (cada consulta queda auditada, sin caché) y aprueba o rechaza; el rechazo exige motivo. Se permite el primer envío y 3 reenvíos (`kycMaxResubmissions` en la política); luego hay que contactar a soporte.
- Puntos (`/points`, `/redemptions`): se acumulan al completar el pedido con la tasa de la política congelada en él; sin tasa configurada no se acumulan. Canjear reserva los puntos (con bloqueo de fila), el rechazo los devuelve.
- Incidencias (`/incidents`): cualquier participante reporta; chofer o personal pueden retener el pedido (estado `INCIDENT`, el flujo se pausa) y al resolverla vuelve al estado previo. Ciclo OPEN, IN_REVIEW, RESOLVED, CLOSED.
- Chat (`/orders/:id/messages`): hilo por pedido entre cliente, chofer asignado y personal de la sede; se cierra con el pedido.
- Notificaciones (`/notifications`): avisos al cliente por hitos del pedido, KYC, canjes, incidencias y mensajes.
- Reportes (`/reports`, ADMIN y SUPERVISOR; el supervisor solo ve su sede y recibe 403 si pide otra). Solo lectura, sin migraciones:
  - `GET /reports/summary?from&to&facilityId`: volumen, puntualidad, ingresos, planta, incidencias y clientes del rango. Los días son del calendario en la zona horaria de la política; sin fechas, los últimos 30 (máximo 366).
  - `GET /reports/orders?from&to&facilityId`: una fila por solicitud del rango, para exportar (tope de 5000).
  - `GET /reports/live?facilityId`: estado en este momento, sin rango de fechas. Solicitudes abiertas por etapa y por estado (sin las entregadas, cerradas ni canceladas), las colas sin chofer (confirmadas y listas para entrega), kilos recibidos hoy por sede frente a su capacidad diaria (`null` si no está configurada; solo suma lo ya pesado y cuenta aparte lo pendiente), flota por estado tal como lo guarda el servidor, y los últimos 5 eventos de solicitudes con su responsable.
- Todo cuerpo de petición se recorta antes de validar (excepto contraseñas).

Pendiente: despacho avanzado (reasignación, zonas de chofer, ubicación en vivo), cambio de franja con regla de corte, proveedor de pagos y almacenamiento, capacidad diaria de la sede, y un barrido de seguridad previo a conectar los frontends.

## Seguridad

- Permisos: todas las rutas exigen sesión salvo las públicas; los roles se declaran por ruta y una matriz de pruebas (`test/e2e/security.test.ts`) verifica 401 sin sesión y 403 para cada rol no autorizado. El rol y el estado se leen de la base en cada petición: suspender una cuenta surte efecto de inmediato.
- Aislamiento: clientes, choferes y supervisores solo acceden a sus propios pedidos, direcciones, cargos y notificaciones (404 en vez de 403 para no revelar existencia).
- Exposición de datos: clientes y choferes ven solo campos públicos de sede y de política; los hashes y secretos nunca salen en respuestas.
- Autenticación: argon2, JWT con algoritmo fijo (HS256) y vida corta, refresh con rotación y detección de reuso; límites de intentos por IP y, en el inicio de sesión, por IP y cuenta.
- Base de datos: el contenedor solo escucha en 127.0.0.1.
- Entradas: lista blanca de campos, textos recortados antes de validar, claves de idempotencia acotadas, listados con tope.
- Datos de verificación (KYC):
  - Las imágenes y el número de cédula se cifran en reposo con AES-256-GCM, con la clave `KYC_ENCRYPTION_KEY`. Cada valor está ligado a su cliente, envío y tipo, así que no se puede copiar a otra fila.
  - La clave es obligatoria en producción. En desarrollo, sin ella el backend arranca, pero rechaza imágenes nuevas con 503. Si la clave se pierde, los documentos cifrados no se pueden recuperar.
  - Los datos guardados antes del cifrado se siguen leyendo; `pnpm db:kyc:encrypt --apply` los cifra (sin `--apply`, solo los cuenta).
  - La cola y el directorio muestran la cédula enmascarada. Completa solo aparece en la ficha, y cada consulta queda auditada.
- Retención de KYC: una tarea que corre cada seis horas borra las imágenes 90 días después de la revisión. Los envíos reemplazados y los borradores sin enviar se borran 90 días después de subidos. Un envío en revisión nunca se borra. Quedan el tipo, el tamaño, la huella, la fecha de eliminación y un registro de auditoría; la cédula se conserva cifrada.
- Pendiente de decidir: política de bloqueo prolongado por intentos fallidos, y rotación de secretos.

## Pruebas

`pnpm test` (unitarias) y `pnpm test:e2e` (contra la base `<DB>_test`, que se crea y migra sola; nunca toca la de desarrollo). Usan el runner nativo de Node sobre el código compilado. `pnpm test:all` ejecuta ambas.

## Calidad y operación

- Lint: `pnpm lint` (ESLint). Se ejecuta también en CI.
- Hooks de Git (opcionales): `.githooks/pre-commit` ejecuta `pnpm typecheck` y, si existe el script `lint`, ESLint sobre los `.ts` en cola de `src/` y `test/`. Activar: `git config core.hooksPath .githooks`. Desactivar: `git config --unset core.hooksPath`. Para saltarlo una vez: `SKIP_HOOKS=1 git commit ...`.
- CI: `.github/workflows/backend-ci.yml` (GitHub Actions, con PostgreSQL 17) corre typecheck, lint, `pnpm test` y `pnpm test:e2e` en cada push y pull request a `master` o `main`.
- Salud: `GET /api/v1/health/live` (el proceso responde) y `GET /api/v1/health/ready` (consulta la base con un tiempo máximo de 2 s; responde 503 si no contesta). Son públicas y están exentas del límite de solicitudes.
- Pruebas de carga: ver [load/README.md](load/README.md) (k6, solo contra desarrollo o pruebas).
- Consultas lentas (opcional): `docker compose -f docker-compose.yml -f docker-compose.slowlog.yml up -d`. Esto reinicia el contenedor de PostgreSQL (los datos del volumen se conservan). Registra en el log las consultas de más de 500 ms y carga `pg_stat_statements`. Una vez, en la base: `CREATE EXTENSION IF NOT EXISTS pg_stat_statements;`. Consulta de ejemplo:

  ```sql
  SELECT calls, round(mean_exec_time::numeric, 1) AS media_ms, round(total_exec_time::numeric) AS total_ms, left(query, 120) AS consulta
  FROM pg_stat_statements ORDER BY mean_exec_time DESC LIMIT 10;
  ```

## Convenciones

Para dividir las franjas largas de una sede existente: `pnpm db:slots:split <facilityId>`.
Toma los horarios y cupos de sus plantillas activas de recogida, los divide en intervalos
de hasta dos horas y conserva el total de cupos diarios por tramo. Configura recogida,
entrega a domicilio y retiro en sede, y genera los próximos 28 días con el generador
habitual. No utiliza semillas ni crea sedes. Guarda un respaldo en `.tmp/slot-backups`;
si encuentra reservas, pedidos vinculados o solapamientos con otros horarios, cancela
la operación completa. Las franjas pasadas se conservan. Repetir el comando después
de la conversión no duplica los intervalos.

- Todas las rutas exigen sesión salvo las marcadas con `@Public()`; los roles se declaran con `@Roles(...)`.
- Montos en `Decimal`; fechas en UTC, con la zona operativa tomada de la política.
- Los pedidos congelan precios y versión de política al crearse; toda mutación incrementa `Order.version`.
- El saldo de billetera se deriva del libro mayor (`LedgerEntry`), nunca se guarda como campo mutable.
- Los códigos de custodia y los tokens de sesión se guardan hasheados.
