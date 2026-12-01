import { PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDate,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

// Importe monetario no negativo con hasta 2 decimales.
const money = () => (target: object, key: string) => {
  IsNumber({ maxDecimalPlaces: 2 })(target, key);
  Min(0)(target, key);
};

class Activatable {
  @IsOptional() @IsBoolean() active?: boolean;
}

export class CreateGarmentDto {
  @IsString() @IsNotEmpty() @MaxLength(80) name: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string | null;
  @IsOptional() @IsString() @MaxLength(60) category?: string | null;
  @IsOptional()
  @IsInt({ message: 'El tiempo estimado se indica en horas enteras.' })
  @Min(1, { message: 'El tiempo estimado debe ser de al menos 1 hora.' })
  @Max(720, { message: 'El tiempo estimado no puede superar 720 horas (30 días).' })
  estimatedHours?: number | null;
  @money() basePrice: number;
  @IsOptional() @IsString() @MaxLength(40) icon?: string;
}
export class UpdateGarmentDto extends PartialType(CreateGarmentDto) {
  @IsOptional() @IsBoolean() active?: boolean;
}

export class CreateServiceTypeDto {
  @IsString() @IsNotEmpty() @MaxLength(80) name: string;
  // null borra la descripción o el tiempo estimado al editar.
  @IsOptional() @IsString() @MaxLength(300) description?: string | null;
  @money() extraPrice: number;
  @IsOptional()
  @IsInt({ message: 'El tiempo estimado se indica en horas enteras.' })
  @Min(1, { message: 'El tiempo estimado debe ser de al menos 1 hora.' })
  @Max(720, { message: 'El tiempo estimado no puede superar 720 horas (30 días).' })
  estimatedHours?: number | null;
}
export class UpdateServiceTypeDto extends PartialType(CreateServiceTypeDto) {
  @IsOptional() @IsBoolean() active?: boolean;
}

export class CreateExtraDto {
  @IsString() @IsNotEmpty() @MaxLength(80) name: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string | null;
  @money() price: number;
}
export class UpdateExtraDto extends PartialType(CreateExtraDto) {
  @IsOptional() @IsBoolean() active?: boolean;
}

export class CreateWeightTierDto {
  @IsString() @IsNotEmpty() @MaxLength(40) name: string;
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Las libras estimadas admiten hasta 2 decimales.' })
  @Min(0.01, { message: 'Las libras estimadas deben ser mayores a cero.' })
  @Max(1000, { message: 'Las libras estimadas no pueden superar 1000.' })
  estimatedWeightLb: number;
  @IsNumber({ maxDecimalPlaces: 4 }, { message: 'El precio por libra admite hasta 4 decimales.' })
  @Min(0.01, { message: 'El precio por libra debe ser mayor a cero.' })
  pricePerPound: number;
  @IsOptional() @IsInt() @Min(0) sortOrder?: number;
}
export class UpdateWeightTierDto extends PartialType(CreateWeightTierDto) {
  @IsOptional() @IsBoolean() active?: boolean;
}

export class CreateWeightRestrictionDto {
  @IsString() @IsNotEmpty() @MaxLength(200) text: string;
  @IsOptional() @IsInt() @Min(0) sortOrder?: number;
}
export class UpdateWeightRestrictionDto extends PartialType(CreateWeightRestrictionDto) {
  @IsOptional() @IsBoolean() active?: boolean;
}

// Encuadre de la imagen en un formato de la app: zoom sobre el ajuste "cover" y centro visible
// como fracción del ancho y alto de la imagen original.
export class PromotionImageCropDto {
  @IsNumber() @Min(1) @Max(4) zoom: number;
  @IsNumber() @Min(0) @Max(1) cx: number;
  @IsNumber() @Min(0) @Max(1) cy: number;
}
export class PromotionImageCropsDto {
  @IsOptional() @ValidateNested() @Type(() => PromotionImageCropDto) banner?: PromotionImageCropDto;
  @IsOptional() @ValidateNested() @Type(() => PromotionImageCropDto) card?: PromotionImageCropDto;
  @IsOptional() @ValidateNested() @Type(() => PromotionImageCropDto) detail?: PromotionImageCropDto;
}

export class CreatePromotionDto {
  @Matches(/^[A-Z0-9_-]{3,32}$/, {
    message: 'El código admite A-Z, 0-9, guion y guion bajo (3 a 32).',
  })
  code: string;
  @IsOptional() @IsString() @MaxLength(120) name?: string | null;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsIn(['PERCENTAGE', 'FIXED']) discountType: 'PERCENTAGE' | 'FIXED';
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) discountValue: number;
  @IsOptional() @money() minOrderAmount?: number;
  @IsOptional() @Type(() => Date) @IsDate() validFrom?: Date;
  @IsOptional() @Type(() => Date) @IsDate() validUntil?: Date;
  @IsOptional() @IsInt() @Min(1) maxUses?: number;
  @IsOptional() @IsInt() @Min(1) maxUsesPerCustomer?: number | null;
  @IsOptional() @IsBoolean() firstOrderOnly?: boolean;
  @IsOptional() @IsObject() @ValidateNested() @Type(() => PromotionImageCropsDto)
  imageCrops?: PromotionImageCropsDto | null;
}
// El código y el tipo de descuento no cambian: pedidos existentes los referencian.
export class UpdatePromotionDto extends Activatable {
  @IsOptional() @IsString() @MaxLength(120) name?: string | null;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) discountValue?: number;
  @IsOptional() @money() minOrderAmount?: number;
  @IsOptional() @Type(() => Date) @IsDate() validFrom?: Date;
  @IsOptional() @Type(() => Date) @IsDate() validUntil?: Date;
  @IsOptional() @IsInt() @Min(1) maxUses?: number;
  @IsOptional() @IsInt() @Min(1) maxUsesPerCustomer?: number | null;
  @IsOptional() @IsBoolean() firstOrderOnly?: boolean;
  /** null quita los encuadres (la app vuelve a centrar la imagen). */
  @IsOptional() @IsObject() @ValidateNested() @Type(() => PromotionImageCropsDto)
  imageCrops?: PromotionImageCropsDto | null;
}

export class ValidatePromotionDto {
  @IsString() @IsNotEmpty() @MaxLength(32) code: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) subtotal?: number;
}

export class CreateMembershipPlanDto {
  @IsString() @IsNotEmpty() @MaxLength(80) name: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string | null;
  @money() priceMonthly: number;
  @IsOptional() @IsIn(['MONTHLY', 'QUARTERLY', 'YEARLY']) interval?: 'MONTHLY' | 'QUARTERLY' | 'YEARLY';
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) includedWeight?: number | null;
  @IsOptional() @IsIn(['KG', 'LB']) weightUnit?: 'KG' | 'LB';
  @IsOptional() @IsInt() @Min(0) weeklyPickups?: number | null;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) garmentDiscountPercent: number;
  @IsOptional() @IsBoolean() priorityService?: boolean;
  @IsArray() @IsString({ each: true }) @MaxLength(200, { each: true }) benefits: string[];
}
export class UpdateMembershipPlanDto extends PartialType(CreateMembershipPlanDto) {
  @IsOptional() @IsBoolean() active?: boolean;
}

export class CreateRewardDto {
  @IsString() @IsNotEmpty() @MaxLength(120) title: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsOptional() @IsString() @MaxLength(60) category?: string;
  @IsInt() @Min(1) pointsCost: number;
  @IsOptional() @IsIn(['NONE', 'WALLET_CREDIT', 'PROMO_COUPON']) fulfillmentType?:
    | 'NONE'
    | 'WALLET_CREDIT'
    | 'PROMO_COUPON';
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) walletCreditAmount?: number | null;
  @IsOptional() @IsIn(['PERCENTAGE', 'FIXED']) couponDiscountType?: 'PERCENTAGE' | 'FIXED' | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) couponDiscountValue?: number | null;
  @IsOptional() @money() couponMinOrderAmount?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(365) couponValidityDays?: number | null;
}
export class UpdateRewardDto extends PartialType(CreateRewardDto) {
  @IsOptional() @IsBoolean() active?: boolean;
}
