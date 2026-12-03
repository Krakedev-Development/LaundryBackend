import { IsOptional, IsUUID, Matches } from 'class-validator';

// Días del calendario (AAAA-MM-DD) en la zona horaria de la política; ambos inclusive.
export class ReportQueryDto {
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from debe tener el formato AAAA-MM-DD.' })
  from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to debe tener el formato AAAA-MM-DD.' })
  to?: string;
  @IsOptional() @IsUUID() facilityId?: string;
}
