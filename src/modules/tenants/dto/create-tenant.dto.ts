import { Type } from 'class-transformer';
import {
  IsEmail,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

/** First administrator of a new tenant, created together with it so the tenant is usable immediately. */
export class InitialTenantAdminDto {
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @IsString()
  @MinLength(12)
  @MaxLength(256)
  password!: string;
}

export class CreateTenantDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  @Matches(/^[a-z0-9-]+$/, {
    message: 'Slug must contain only lowercase alphanumeric characters and hyphens',
  })
  slug!: string;

  @IsObject()
  @IsOptional()
  config?: Record<string, unknown>;

  @IsOptional()
  @ValidateNested()
  @Type(() => InitialTenantAdminDto)
  admin?: InitialTenantAdminDto;
}
