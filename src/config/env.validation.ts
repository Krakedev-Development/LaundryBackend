import { plainToInstance } from 'class-transformer';
import { parseKey } from '../kyc/kyc-crypto';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Min,
  MinLength,
  ValidateIf,
  validateSync,
} from 'class-validator';

export class EnvironmentVariables {
  @IsInt() @Min(1) PORT: number;
  @IsString() @IsNotEmpty() DATABASE_URL: string;
  // Obligatorio en producción: sin orígenes se rechazan todos los navegadores.
  @ValidateIf((env: EnvironmentVariables) => env.NODE_ENV === 'production')
  @IsString()
  @IsNotEmpty()
  CORS_ORIGINS?: string;
  // 'false' (defecto), 'true', número de saltos o lista de IP/CIDR. Solo con un proxy confiable.
  @IsOptional() @IsString() TRUST_PROXY?: string;

  // Pool y tiempos de espera de PostgreSQL (milisegundos salvo DB_POOL_MAX).
  @IsOptional() @IsInt() @Min(1) DB_POOL_MAX?: number;
  @IsOptional() @IsInt() @Min(1) DB_CONNECTION_TIMEOUT_MS?: number;
  @IsOptional() @IsInt() @Min(0) DB_IDLE_TIMEOUT_MS?: number;
  @IsOptional() @IsInt() @Min(0) DB_STATEMENT_TIMEOUT_MS?: number;
  @IsOptional() @IsInt() @Min(0) DB_IDLE_IN_TX_TIMEOUT_MS?: number;
  @IsOptional() @IsInt() @Min(0) DB_LOCK_TIMEOUT_MS?: number;

  // Notificaciones push (Expo).
  @IsOptional() @IsString() EXPO_ACCESS_TOKEN?: string;
  @IsOptional() @IsIn(['true', 'false']) PUSH_ENABLED?: string;
  @IsOptional() @IsInt() @Min(1) EXPO_PUSH_TIMEOUT_MS?: number;
  // Límite de solicitudes por ventana y por cliente (sin valor por defecto).
  @IsInt() @Min(1) THROTTLE_LIMIT: number;
  @IsInt() @Min(1) THROTTLE_TTL_SECONDS: number;
  // Intentos de registro/login por ventana y cliente.
  @IsInt() @Min(1) AUTH_THROTTLE_LIMIT: number;

  // Clave HMAC para los códigos de custodia (>= 32 caracteres).
  @IsString() @MinLength(32) HANDOFF_HMAC_SECRET: string;

  @IsString() @MinLength(32) JWT_ACCESS_SECRET: string;
  @IsInt() @Min(60) JWT_ACCESS_TTL_SECONDS: number;
  @IsString() @MinLength(32) JWT_REFRESH_SECRET: string;
  @IsInt() @Min(300) JWT_REFRESH_TTL_SECONDS: number;

  // Correo saliente (códigos de recuperación). Sin SMTP_HOST, los correos se escriben
  // en la consola; en producción es obligatorio.
  @IsOptional() @IsString() NODE_ENV?: string;
  @ValidateIf((env: EnvironmentVariables) => env.NODE_ENV === 'production')
  @IsString()
  @IsNotEmpty()
  SMTP_HOST?: string;
  @IsOptional() @IsInt() @Min(1) SMTP_PORT?: number;
  // Texto 'true'/'false': la conversión implícita convertiría 'false' en verdadero.
  @IsOptional() @IsIn(['true', 'false']) SMTP_SECURE?: string;
  @IsOptional() @IsString() SMTP_USER?: string;
  @IsOptional() @IsString() SMTP_PASS?: string;
  @IsOptional() @IsString() MAIL_FROM?: string;

  // Token de Mapbox Directions API (opcional; sin él usa OSRM/Haversine de respaldo).
  @IsOptional() @IsString() MAPBOX_ACCESS_TOKEN?: string;
  // OSRM de respaldo (opcional). Vacío en producción salvo que exista un OSRM propio.
  @IsOptional() @IsString() OSRM_URL?: string;

  // Clave AES-256 de los documentos de verificación: 32 bytes en base64 o hexadecimal.
  // Obligatoria en producción; sin ella, en desarrollo no se aceptan imágenes nuevas.
  @ValidateIf((env: EnvironmentVariables) => env.NODE_ENV === 'production')
  @IsString()
  @IsNotEmpty()
  KYC_ENCRYPTION_KEY?: string;

  // Retención de datos operativos (días salvo RETENTION_INTERVAL_MINUTES). Todo opcional.
  @IsOptional() @IsIn(['true', 'false']) RETENTION_ENABLED?: string;
  @IsOptional() @IsInt() @Min(1) RETENTION_INTERVAL_MINUTES?: number;
  @IsOptional() @IsInt() @Min(1) RETENTION_LOCATION_DAYS?: number;
  @IsOptional() @IsInt() @Min(1) RETENTION_IDEMPOTENCY_DAYS?: number;
  @IsOptional() @IsInt() @Min(1) RETENTION_TOKEN_DAYS?: number;
  @IsOptional() @IsInt() @Min(1) RETENTION_RESET_DAYS?: number;
  @IsOptional() @IsInt() @Min(1) RETENTION_NOTIFICATIONS_DAYS?: number;
}

export function validateEnv(raw: Record<string, unknown>): EnvironmentVariables {
  const config = plainToInstance(EnvironmentVariables, raw, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(config, { skipMissingProperties: false });
  if (errors.length) {
    const detail = errors
      .map((e) => `${e.property}: ${Object.values(e.constraints ?? {}).join(', ')}`)
      .join('\n');
    throw new Error(`Configuracion de entorno invalida:\n${detail}`);
  }
  if (config.JWT_ACCESS_SECRET === config.JWT_REFRESH_SECRET)
    throw new Error('JWT_ACCESS_SECRET y JWT_REFRESH_SECRET deben ser distintos.');
  if (config.KYC_ENCRYPTION_KEY?.trim() && !parseKey(config.KYC_ENCRYPTION_KEY))
    throw new Error(
      'KYC_ENCRYPTION_KEY debe tener 32 bytes en base64 (44 caracteres) o hexadecimal (64).',
    );
  return config;
}
