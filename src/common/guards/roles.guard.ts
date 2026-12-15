import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ClsService } from 'nestjs-cls';
import { AppClsStore } from '../context/app-cls.store';
import { CLS_USER_ROLES } from '../constants/context.constants';
import { ROLES_KEY } from '../decorators/roles.decorator';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly cls: ClsService<AppClsStore>,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;
    const roles = (this.cls.get(CLS_USER_ROLES) as string[] | undefined) ?? [];
    if (!roles.some((r) => required.includes(r))) {
      throw new ForbiddenException('Insufficient role for this operation.');
    }
    return true;
  }
}
