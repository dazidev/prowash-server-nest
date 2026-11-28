import { applyDecorators, UseGuards } from '@nestjs/common';
import { AuthStrategy, ValidRoles } from '../interfaces';
import { RoleProtected } from './role-protected.decorator';
import { AuthGuard } from '@nestjs/passport';
import { UserRoleGuard } from '../guards/user-role.guard';
import { VerifiedEmailGuard } from '../guards/verified-email.guard';

export function Auth(...roles: ValidRoles[]) {
  return applyDecorators(
    RoleProtected(...roles),
    UseGuards(AuthGuard(AuthStrategy.ACCESS), UserRoleGuard),
  );
}

export function VerifiedAuth(...roles: ValidRoles[]) {
  return applyDecorators(Auth(...roles), UseGuards(VerifiedEmailGuard));
}
