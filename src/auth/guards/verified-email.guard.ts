import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { User } from '../interfaces/user';

@Injectable()
export class VerifiedEmailGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { user } = context.switchToHttp().getRequest<{ user?: User }>();

    if (!user) {
      throw new UnauthorizedException('Authentication required');
    }

    if (user.isEmailVerified !== true) {
      throw new ForbiddenException('Verify your email to continue');
    }

    if (!user.sessionId) {
      throw new UnauthorizedException('Sign in again to continue');
    }

    return true;
  }
}
