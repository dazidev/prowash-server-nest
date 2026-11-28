import {
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import type { Prisma } from '../generated/prisma/client/client';
import type { EmailVerificationService } from './email-verification.service';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { hashRefreshToken } from './helpers/refresh-token.helper';

describe('Login during password changes', () => {
  let password: string;
  let currentHash: string;
  let service: AuthService;
  const jwt = new JwtService({
    secret: 'test-access-secret',
    signOptions: { expiresIn: '5m' },
  });
  const updateUser =
    jest.fn<
      (args: {
        where: { password: string; status: string };
      }) => Promise<{ count: number }>
    >();
  const createSession = jest.fn<() => Promise<{ id: string }>>();
  const updateSession =
    jest.fn<
      (args: {
        where: { id: string };
        data: { refreshToken: string };
      }) => Promise<object>
    >();
  const transaction = {
    user: { updateMany: updateUser },
    userSession: { create: createSession, update: updateSession },
  };
  const prisma = {
    user: { findUnique: jest.fn<() => Promise<object>>() },
    $transaction:
      jest.fn<
        (
          operation: (tx: Prisma.TransactionClient) => Promise<unknown>,
        ) => Promise<unknown>
      >(),
  };
  const credentials = {
    email: 'test@example.com',
    password: 'OldPassword123!',
    deviceId: '6431b5b4-18aa-4909-8500-1f8b791b6131',
    deviceInfo: 'test-device',
  };

  beforeAll(async () => {
    password = await bcrypt.hash(credentials.password, 4);
  });
  beforeEach(() => {
    jest.resetAllMocks();
    currentHash = password;
    prisma.user.findUnique.mockImplementation(() =>
      Promise.resolve({
        id: 'user-a',
        email: credentials.email,
        password: currentHash,
        status: 'ACTIVE',
        isEmailVerified: true,
        roles: ['USER'],
      }),
    );
    updateUser.mockImplementation(({ where }) =>
      Promise.resolve({
        count:
          where.password === currentHash && where.status === 'ACTIVE' ? 1 : 0,
      }),
    );
    createSession.mockResolvedValue({ id: 'new-session' });
    updateSession.mockResolvedValue({ id: 'new-session' });
    prisma.$transaction.mockImplementation((operation) =>
      operation(transaction as unknown as Prisma.TransactionClient),
    );
    const config = {
      get: (key: string) =>
        ({
          JWT_REFRESH_SECRET: 'test-refresh-secret',
          TIME_ACCESS_TOKEN: '20m',
          TIME_REFRESH_TOKEN: '7d',
        })[key],
    };
    service = new AuthService(
      prisma as unknown as PrismaService,
      jwt,
      config as ConfigService,
      {} as EmailVerificationService,
    );
  });

  it('creates a usable session when the password remains current', async () => {
    const result = await service.loginMobile(credentials, '127.0.0.1');
    expect(
      jwt.verify<{ sessionId: string }>(result.tokens.access).sessionId,
    ).toBe('new-session');
    expect(
      jwt.verify<{ sessionId: string }>(result.tokens.refresh, {
        secret: 'test-refresh-secret',
      }).sessionId,
    ).toBe('new-session');
    expect(updateSession).toHaveBeenCalledWith({
      where: { id: 'new-session' },
      data: { refreshToken: hashRefreshToken(result.tokens.refresh) },
    });
  });

  it('cannot create an active session from a password checked before a concurrent password change', async () => {
    prisma.$transaction.mockImplementation((operation) => {
      currentHash = 'hash-replaced-by-password-change';
      return operation(transaction as unknown as Prisma.TransactionClient);
    });
    await expect(service.loginMobile(credentials, '127.0.0.1')).rejects.toThrow(
      'Credentials are not valid',
    );
    expect(createSession).not.toHaveBeenCalled();
    expect(updateSession).not.toHaveBeenCalled();
  });

  it('rejects an incorrect password before creating a session', async () => {
    await expect(
      service.loginMobile(
        { ...credentials, password: 'WrongPassword123!' },
        '127.0.0.1',
      ),
    ).rejects.toThrow('Credentials are not valid');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
