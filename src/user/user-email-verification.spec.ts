import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';

import { AdminController } from '../admin/admin.controller';
import { AdminService } from '../admin/admin.service';
import { AuthController } from '../auth/auth.controller';
import { AuthService } from '../auth/auth.service';
import { hashRefreshToken } from '../auth/helpers/refresh-token.helper';
import type { User } from '../auth/interfaces/user';
import { JwtAccessStrategy } from '../auth/strategies/jwt-access.strategy';
import { JwtRefreshStrategy } from '../auth/strategies/jwt-refresh.strategy';
import { R2Service } from '../infrastructure/services/r2.service';
import { PrismaService } from '../prisma/prisma.service';
import { PublicController } from '../public/public.controller';
import { PublicService } from '../public/public.service';
import { UserController } from './user.controller';
import { UserService } from './user.service';

const userId = '5ce4de6e-5308-4d01-8c05-522a21ba08e3';
const sessionId = '7bf9b7dc-7992-4e84-a2b1-8dcab193bca0';
const houseId = 'dc7dc313-5dd9-48d0-a01a-8bf9106b1c31';
const quoteId = '1426ab45-8fb4-42f2-aa50-1023f7921339';
const accessSecret = 'email-verification-test-access-secret';
const refreshSecret = 'email-verification-test-refresh-secret';

type PrivateRoute = {
  method: 'get' | 'post' | 'delete' | 'patch';
  path: string;
  body?: Record<string, unknown>;
  status: number;
};

const privateRoutes: PrivateRoute[] = [
  {
    method: 'patch',
    path: '/api/user/profile',
    body: { name: 'Test', lastname: 'User' },
    status: 200,
  },
  {
    method: 'patch',
    path: '/api/user/password',
    body: {
      currentPassword: 'legacy',
      newPassword: 'NewPassword123!',
      repeatNewPassword: 'NewPassword123!',
    },
    status: 200,
  },
  {
    method: 'post',
    path: '/api/user/push-device',
    body: { fcmToken: 'test-fcm-token', platform: 'IOS' },
    status: 200,
  },
  { method: 'delete', path: '/api/user/push-device', status: 200 },
  { method: 'get', path: '/api/user/houses', status: 200 },
  {
    method: 'post',
    path: '/api/user/house',
    body: {
      name: 'Home',
      street: 'Test Street',
      city: 'Greenville',
      state: 'SC',
      zipcode: '29601',
    },
    status: 201,
  },
  {
    method: 'post',
    path: '/api/user/uploads-sign',
    body: { mime: 'image/png', ext: 'png', size: 512 },
    status: 201,
  },
  {
    method: 'post',
    path: `/api/user/house/${houseId}/photo-attach`,
    body: { key: 'test-photo-key' },
    status: 201,
  },
  { method: 'delete', path: `/api/user/house/${houseId}`, status: 200 },
  {
    method: 'post',
    path: `/api/user/order-package/${houseId}`,
    body: { packageId: quoteId, packagePriceId: quoteId },
    status: 201,
  },
  { method: 'get', path: '/api/user/quotes', status: 200 },
  {
    method: 'patch',
    path: `/api/user/quotes/${quoteId}/response`,
    body: { action: 'ACCEPT_APPOINTMENT', expectedAppointmentVersion: 0 },
    status: 200,
  },
];

describe('Mobile user email verification', () => {
  let app: INestApplication<Server>;
  let storedUser: User;
  let sessionActive: boolean;
  let accessToken: string;
  let refreshToken: string;
  const jwt = new JwtService();

  const userService = {
    updateProfile:
      jest.fn<
        (
          userId: string,
          dto: { name: string; lastname: string },
        ) => Promise<object>
      >(),
    changePassword: jest.fn<() => Promise<object>>(),
    registerPushDevice: jest.fn<() => Promise<object>>(),
    deactivatePushDevice: jest.fn<() => Promise<object>>(),
    getUserHouses: jest.fn<() => Promise<object>>(),
    createUserHouse: jest.fn<() => Promise<object>>(),
    attachPhotoUserHouse: jest.fn<() => Promise<object>>(),
    deleteUserHouse: jest.fn<() => Promise<object>>(),
    createPackageOrder: jest.fn<() => Promise<object>>(),
    getUserQuotes: jest.fn<() => Promise<object>>(),
    respondUserQuote: jest.fn<() => Promise<object>>(),
  };
  const r2Service = { createSignedUploadUrl: jest.fn<() => Promise<object>>() };
  const authService = {
    create: jest.fn<() => Promise<object>>(),
    loginMobile: jest.fn<() => Promise<object>>(),
    logoutMobile: jest.fn<() => Promise<void>>(),
    getRefreshTokenWeb: jest.fn<() => Promise<object>>(),
    sendEmailCode: jest.fn<() => Promise<void>>(),
    verifyEmailCode: jest.fn<() => Promise<void>>(),
  };
  const adminService = { findAll: jest.fn<() => Promise<object[]>>() };
  const publicService = {
    getPackages: jest.fn<() => Promise<object[]>>(),
    getReviews: jest.fn<() => Promise<object[]>>(),
  };
  const prisma = {
    user: { findUnique: jest.fn<() => Promise<User>>() },
    userSession: {
      findFirst: jest.fn<() => Promise<{ id: string } | null>>(),
      findUnique: jest.fn<() => Promise<object | null>>(),
    },
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [
        UserController,
        AuthController,
        PublicController,
        AdminController,
      ],
      providers: [
        JwtAccessStrategy,
        JwtRefreshStrategy,
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'JWT_ACCESS_SECRET' ? accessSecret : refreshSecret,
          },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: UserService, useValue: userService },
        { provide: R2Service, useValue: r2Service },
        { provide: AuthService, useValue: authService },
        { provide: PublicService, useValue: publicService },
        { provide: AdminService, useValue: adminService },
      ],
    }).compile();

    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(() => {
    jest.clearAllMocks();
    storedUser = {
      id: userId,
      name: 'Test',
      lastname: 'User',
      email: 'test@example.com',
      phoneNumber: null,
      isEmailVerified: false,
      isPhoneNumberVerified: false,
      roles: ['USER'],
      status: 'ACTIVE',
      lastLogin: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    sessionActive = true;
    accessToken = jwt.sign(
      { id: userId, sessionId },
      { secret: accessSecret, expiresIn: '5m' },
    );
    refreshToken = jwt.sign(
      { userId, sessionId },
      { secret: refreshSecret, expiresIn: '5m' },
    );
    prisma.user.findUnique.mockImplementation(() =>
      Promise.resolve({ ...storedUser }),
    );
    prisma.userSession.findFirst.mockImplementation(() =>
      Promise.resolve(sessionActive ? { id: sessionId } : null),
    );
    prisma.userSession.findUnique.mockImplementation(() =>
      Promise.resolve(
        sessionActive
          ? {
              id: sessionId,
              userId,
              isRevoked: false,
              expiresAt: new Date(Date.now() + 300000),
              refreshToken: hashRefreshToken(refreshToken),
            }
          : null,
      ),
    );
    for (const method of Object.values(userService))
      method.mockResolvedValue({ id: 'result' });
    r2Service.createSignedUploadUrl.mockResolvedValue({
      uploadUrl: 'https://example.com/test-upload',
    });
    authService.create.mockResolvedValue({ id: userId });
    authService.loginMobile.mockResolvedValue({ user: storedUser });
    authService.logoutMobile.mockResolvedValue(undefined);
    authService.getRefreshTokenWeb.mockResolvedValue({
      accessToken: 'refreshed-access',
    });
    authService.sendEmailCode.mockResolvedValue(undefined);
    authService.verifyEmailCode.mockImplementation(() => {
      storedUser.isEmailVerified = true;
      return Promise.resolve();
    });
    adminService.findAll.mockResolvedValue([]);
    publicService.getPackages.mockResolvedValue([]);
    publicService.getReviews.mockResolvedValue([]);
  });

  afterAll(async () => {
    await app?.close();
  });

  function callRoute(route: PrivateRoute, token?: string) {
    let call = request(app.getHttpServer())[route.method](route.path);
    if (token) call = call.set('Authorization', `Bearer ${token}`);
    if (route.body) call = call.send(route.body);
    return call;
  }

  it.each(privateRoutes)(
    'blocks $method $path before reaching its service when email is unverified',
    async (route) => {
      const result = await callRoute(route, accessToken).expect(403);
      expect(result.body).toEqual({
        message: 'Verify your email to continue',
        error: 'Forbidden',
        statusCode: 403,
      });
      for (const method of Object.values(userService))
        expect(method).not.toHaveBeenCalled();
      expect(r2Service.createSignedUploadUrl).not.toHaveBeenCalled();
    },
  );

  it.each(privateRoutes)(
    'allows $method $path after email verification',
    async (route) => {
      storedUser.isEmailVerified = true;
      await callRoute(route, accessToken).expect(route.status);
      expect(
        [...Object.values(userService), r2Service.createSignedUploadUrl].some(
          (method) => method.mock.calls.length > 0,
        ),
      ).toBe(true);
    },
  );

  it('returns 401 for a private route without authentication', async () => {
    await request(app.getHttpServer()).get('/api/user/houses').expect(401);
  });

  it('returns 401 for a revoked session even if the email is verified', async () => {
    storedUser.isEmailVerified = true;
    sessionActive = false;
    await request(app.getHttpServer())
      .get('/api/user/houses')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(401);
    expect(userService.getUserHouses).not.toHaveBeenCalled();
  });

  it('returns 401 for an inactive user even if the email is verified', async () => {
    storedUser.isEmailVerified = true;
    storedUser.status = 'SUSPENDED';
    await request(app.getHttpServer())
      .get('/api/user/houses')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(401);
  });

  it('uses the database verification status instead of a token claim', async () => {
    const token = jwt.sign(
      { id: userId, sessionId, isEmailVerified: true },
      { secret: accessSecret, expiresIn: '5m' },
    );
    await request(app.getHttpServer())
      .get('/api/user/houses')
      .set('Authorization', `Bearer ${token}`)
      .expect(403);
  });

  it('also protects requests authenticated with a registration token', async () => {
    const token = jwt.sign(
      { id: userId },
      { secret: accessSecret, expiresIn: '5m' },
    );
    await request(app.getHttpServer())
      .get('/api/user/houses')
      .set('Authorization', `Bearer ${token}`)
      .expect(403);
  });

  it('requires a registered session for private operations after verification', async () => {
    storedUser.isEmailVerified = true;
    const token = jwt.sign(
      { id: userId },
      { secret: accessSecret, expiresIn: '5m' },
    );
    await request(app.getHttpServer())
      .patch('/api/user/password')
      .set('Authorization', `Bearer ${token}`)
      .send(privateRoutes[1].body)
      .expect(401);
    expect(userService.changePassword).not.toHaveBeenCalled();
  });

  it('updates only the authenticated profile and normalizes the submitted names', async () => {
    storedUser.isEmailVerified = true;
    await request(app.getHttpServer())
      .patch('/api/user/profile')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ name: '  José  ', lastname: "  O'Connor  " })
      .expect(200);
    expect(userService.updateProfile).toHaveBeenCalledWith(userId, {
      name: 'José',
      lastname: "O'Connor",
    });
  });

  it.each(['id', 'userId', 'roles', 'email', 'phoneNumber', 'password'])(
    'rejects unexpected profile field %s',
    async (field) => {
      storedUser.isEmailVerified = true;
      await request(app.getHttpServer())
        .patch('/api/user/profile')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ name: 'Test', lastname: 'User', [field]: 'another-user' })
        .expect(400);
      expect(userService.updateProfile).not.toHaveBeenCalled();
    },
  );

  it.each(['', ' ', 'A', 'a'.repeat(51)])(
    'rejects invalid profile name %j',
    async (name) => {
      storedUser.isEmailVerified = true;
      await request(app.getHttpServer())
        .patch('/api/user/profile')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ name, lastname: 'User' })
        .expect(400);
    },
  );

  it.each([
    'short',
    'nocapital123!',
    'NONUMBERpassword!',
    'NoSymbol1234',
    'A'.repeat(73) + 'a1!',
  ])('rejects invalid new password %j', async (newPassword) => {
    storedUser.isEmailVerified = true;
    await request(app.getHttpServer())
      .patch('/api/user/password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        currentPassword: 'legacy',
        newPassword,
        repeatNewPassword: newPassword,
      })
      .expect(400);
    expect(userService.changePassword).not.toHaveBeenCalled();
  });

  it('does not accept another user ID in a password update', async () => {
    storedUser.isEmailVerified = true;
    await request(app.getHttpServer())
      .patch('/api/user/password')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ ...privateRoutes[1].body, userId: 'another-user' })
      .expect(400);
    expect(userService.changePassword).not.toHaveBeenCalled();
  });

  it('keeps account status available before email verification', async () => {
    const result = await request(app.getHttpServer())
      .get('/api/auth/check-status')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(result.body).toMatchObject({ id: userId, isEmailVerified: false });
  });

  it('keeps sending verification codes available', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/send-email-code')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(201);
    expect(authService.sendEmailCode).toHaveBeenCalledTimes(1);
  });

  it('allows private operations with the same token immediately after verifying the code', async () => {
    await request(app.getHttpServer())
      .get('/api/user/houses')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post('/api/auth/verify-email-code')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ code: '123456' })
      .expect(201);
    await request(app.getHttpServer())
      .get('/api/user/houses')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(authService.verifyEmailCode).toHaveBeenCalledTimes(1);
    expect(userService.getUserHouses).toHaveBeenCalledTimes(1);
  });

  it.each(['1234', '12345', '1234567', '12x456', ' 123456', '123456 '])(
    'rejects verification codes that are not six digits: %j',
    async (code) => {
      await request(app.getHttpServer())
        .post('/api/auth/verify-email-code')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ code })
        .expect(400);
      expect(authService.verifyEmailCode).not.toHaveBeenCalled();
    },
  );

  it('keeps refresh and logout available before verification', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/refresh-mobile')
      .send({ refreshToken })
      .expect(201);
    await request(app.getHttpServer())
      .post('/api/auth/logout-mobile')
      .send({ refreshToken })
      .expect(200);
    expect(authService.getRefreshTokenWeb).toHaveBeenCalledTimes(1);
    expect(authService.logoutMobile).toHaveBeenCalledTimes(1);
  });

  it('keeps registration and login available', async () => {
    const credentials = {
      email: 'test@example.com',
      password: 'TestPassword123!',
    };
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ ...credentials, name: 'Test', lastname: 'User' })
      .expect(201);
    await request(app.getHttpServer())
      .post('/api/auth/login-mobile')
      .send({
        ...credentials,
        deviceId: '6431b5b4-18aa-4909-8500-1f8b791b6131',
        deviceInfo: 'test-device-info',
      })
      .expect(201);
  });

  it('preserves access to public packages and reviews', async () => {
    await request(app.getHttpServer()).get('/api/public/packages').expect(200);
    await request(app.getHttpServer())
      .get('/api/public/reviews')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
  });

  it('preserves the existing CRM administrator permissions', async () => {
    storedUser.roles = ['ADMIN'];
    await request(app.getHttpServer())
      .get('/api/admin')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(adminService.findAll).toHaveBeenCalledTimes(1);
  });

  it('continues denying CRM access to users without administrator permissions', async () => {
    storedUser.isEmailVerified = true;
    await request(app.getHttpServer())
      .get('/api/admin')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(403);
    expect(adminService.findAll).not.toHaveBeenCalled();
  });
});
