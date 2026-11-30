import { Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const DRIVER_STATUSES = ['AVAILABLE', 'ON_SERVICE', 'BREAK', 'OFFLINE'] as const;
export type DriverStatusValue = (typeof DRIVER_STATUSES)[number];

export class ListDriversQuery {
  @IsOptional() @IsUUID() facilityId?: string;
  @IsOptional() @IsIn(DRIVER_STATUSES) status?: DriverStatusValue;
}

export class UpdateDriverDto {
  @IsOptional() @IsUUID() facilityId?: string;
  @IsOptional() @IsString() @MaxLength(80) vehicle?: string;
  @IsOptional() @IsString() @MaxLength(20) plate?: string;
  // El personal puede conectar o desconectar al chofer; En servicio y En pausa los calcula el
  // sistema.
  @IsOptional()
  @IsIn(['AVAILABLE', 'OFFLINE'], {
    message: 'Solo puedes poner al chofer Disponible o Desconectado; los demás estados son automáticos.',
  })
  status?: DriverStatusValue;
}

// Ubicación real del dispositivo. El estado ya no se cambia aquí (PUT /drivers/me/status): el
// campo se acepta para no romper versiones anteriores de la app, pero se ignora.
export class UpdateLocationDto {
  @IsOptional() @IsNumber() @IsLatitude() latitude?: number;
  @IsOptional() @IsNumber() @IsLongitude() longitude?: number;
  @IsOptional() @IsNumber() heading?: number;
  @IsOptional() @IsNumber() speed?: number;
  @IsOptional() @IsIn(DRIVER_STATUSES) status?: DriverStatusValue;
}

// Lo único que el chofer elige: conectarse (Disponible) o desconectarse. En servicio y En pausa
// los calcula el sistema; se rechazan con un mensaje claro en el servicio.
export class UpdateMyStatusDto {
  @IsIn(DRIVER_STATUSES) status: DriverStatusValue;
}

export class LocationHistoryQuery {
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @IsUUID() orderId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000) limit?: number;
}
