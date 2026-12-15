import { Type } from 'class-transformer';
import {
  IsBooleanString,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { AgentStatus, UserRole } from '@prisma/client';

/** Roles an administrator may assign. SYSTEM (platform operators) is only created with `npm run admin:create`. */
export const ASSIGNABLE_ROLES = ['AGENT', 'SUPERVISOR', 'TENANT_ADMIN'] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

export class CreateUserDto {
  @IsEmail()
  @MaxLength(255)
  email!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  @IsIn(ASSIGNABLE_ROLES)
  role!: AssignableRole;

  @IsString()
  @MinLength(12)
  @MaxLength(256)
  password!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  maxConcurrentTickets?: number;
}

export class UpdateUserDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsIn(ASSIGNABLE_ROLES)
  role?: AssignableRole;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  maxConcurrentTickets?: number;
}

export class ListUsersQueryDto {
  @IsOptional()
  @IsEnum(UserRole)
  role?: UserRole;

  @IsOptional()
  @IsEnum(AgentStatus)
  status?: AgentStatus;

  /** 'true' | 'false' */
  @IsOptional()
  @IsBooleanString()
  active?: string;

  /** Case-insensitive match on name or email. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  skip?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  take?: number;
}

export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  currentPassword!: string;

  @IsString()
  @MinLength(12)
  @MaxLength(256)
  newPassword!: string;
}

export class AdminResetPasswordDto {
  /** Omit to have a strong temporary password generated and returned once. */
  @IsOptional()
  @IsString()
  @MinLength(12)
  @MaxLength(256)
  newPassword?: string;
}
