import { Module } from '@nestjs/common';
import { PassportModule } from '@nestjs/passport';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { JwtAccessStrategy } from './strategies/jwt-access.strategy';
import { JwtRefreshStrategy } from './strategies/jwt-refresh.strategy';
import { InfrastructureModule } from 'src/infrastructure/infrastructure.module';
import { EmailVerificationService } from './email-verification.service';

@Module({
  controllers: [AuthController],
  providers: [
    AuthService,
    EmailVerificationService,
    JwtAccessStrategy,
    JwtRefreshStrategy,
  ],
  imports: [
    PrismaModule,
    ConfigModule,
    PassportModule.register({ defaultStrategy: 'jwt' }),

    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        return {
          secret: configService.get('JWT_ACCESS_SECRET'),
          signOptions: { expiresIn: configService.get('TIME_ACCESS_TOKEN') },
        };
      },
    }),
    InfrastructureModule,
  ],
  exports: [JwtAccessStrategy, PassportModule, JwtModule, AuthModule],
})
export class AuthModule {}
