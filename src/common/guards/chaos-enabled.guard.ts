import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** Hides chaos/simulation endpoints unless explicitly enabled and never in production. */
@Injectable()
export class ChaosEnabledGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(): boolean {
    const enabled =
      this.config.get<string>('NODE_ENV') !== 'production' &&
      this.config.get<string>('ENABLE_CHAOS_ENDPOINTS') === 'true';
    if (!enabled) throw new NotFoundException();
    return true;
  }
}
