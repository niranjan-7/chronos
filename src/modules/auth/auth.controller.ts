import { Body, Controller, ForbiddenException, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { IsEmail, IsNotEmpty, IsString, IsUUID, MaxLength } from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { AuthService } from './auth.service';

export class LoginDto {
  @IsString() @IsNotEmpty() @MaxLength(100)
  tenantSlug!: string;

  @IsEmail() @MaxLength(255)
  email!: string;

  @IsString() @IsNotEmpty() @MaxLength(256)
  password!: string;
}

export class DevTokenDto {
  @IsUUID('all')
  tenantId!: string;

  @IsUUID('all')
  userId!: string;
}

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() dto: LoginDto) {
    return this.auth.login(dto.tenantSlug, dto.email, dto.password);
  }

  /** Disabled unless NODE_ENV!=production AND AUTH_DEV_LOGIN=true. Powers the UI persona switcher. */
  @Public()
  @Post('dev-token')
  @HttpCode(HttpStatus.OK)
  devToken(@Body() dto: DevTokenDto) {
    if (!this.auth.devLoginEnabled) {
      throw new ForbiddenException('Dev login is disabled.');
    }
    return this.auth.devToken(dto.tenantId, dto.userId);
  }
}
