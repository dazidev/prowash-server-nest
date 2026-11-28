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
import { JwtAccessStrategy } from '../auth/strategies/jwt-access.strategy';
import type { User } from '../auth/interfaces/user';
import { R2Service } from '../infrastructure/services/r2.service';
import { PrismaService } from '../prisma/prisma.service';
import { UserController } from './user.controller';
import { UserService } from './user.service';

const userId = '5ce4de6e-5308-4d01-8c05-522a21ba08e3';
const sessionId = '7bf9b7dc-7992-4e84-a2b1-8dcab193bca0';
const houseId = 'dc7dc313-5dd9-48d0-a01a-8bf9106b1c31';
const packageId = '1426ab45-8fb4-42f2-aa50-1023f7921339';
const packagePriceId = 'c3160d4d-65aa-48b6-8882-147f0a4deae0';
const otherPackageId = 'e91a0e1d-82a5-4d8c-8f36-4a32170d6b33';
const accessSecret = 'package-order-test-access-secret';
const payload = { packageId, packagePriceId };

type CatalogPrice = {
  id: string;
  packageId: string;
  price: number;
  range: { description: string };
  package: {
    name: string;
    ServiceOnPackage: { amount: number; service: { name: string } }[];
  };
};
type OrderData = {
  name: string;
  initialPrice: number;
  range: number;
  userId: string;
  houseId: string;
  services: { name: string; quantity: number }[];
};

describe('Mobile package quote pricing', () => {
  let app: INestApplication<Server>;
  let accessToken: string;
  let storedUser: User;
  let houseOwner: string;
  let catalogPrice: CatalogPrice | null;
  const prisma = {
    user: { findUnique: jest.fn<() => Promise<User>>() },
    userSession: {
      findFirst: jest.fn<() => Promise<{ id: string }>>(),
    },
    userHouse: {
      findUnique:
        jest.fn<
          (args: {
            where: { id: string; userId: string };
          }) => Promise<{ id: string } | null>
        >(),
    },
    packagePrice: {
      findFirst:
        jest.fn<
          (args: {
            where: { id: string; packageId: string };
          }) => Promise<CatalogPrice | null>
        >(),
    },
    packageOrder: {
      create:
        jest.fn<
          (args: { data: OrderData }) => Promise<OrderData & { id: string }>
        >(),
    },
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [UserController],
      providers: [
        UserService,
        JwtAccessStrategy,
        { provide: PrismaService, useValue: prisma },
        { provide: R2Service, useValue: {} },
        { provide: ConfigService, useValue: { get: () => accessSecret } },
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
    accessToken = new JwtService().sign(
      { id: userId, sessionId },
      { secret: accessSecret, expiresIn: '5m' },
    );
  });

  beforeEach(() => {
    jest.resetAllMocks();
    storedUser = {
      id: userId,
      name: 'Test',
      lastname: 'User',
      email: 'test@example.com',
      phoneNumber: null,
      isEmailVerified: true,
      isPhoneNumberVerified: false,
      roles: ['USER'],
      status: 'ACTIVE',
      lastLogin: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    houseOwner = userId;
    catalogPrice = {
      id: packagePriceId,
      packageId,
      price: 300,
      range: { description: '3000' },
      package: {
        name: 'Home cleaning',
        ServiceOnPackage: [{ amount: 2, service: { name: 'House wash' } }],
      },
    };
    prisma.user.findUnique.mockImplementation(() =>
      Promise.resolve(storedUser),
    );
    prisma.userSession.findFirst.mockResolvedValue({ id: sessionId });
    prisma.userHouse.findUnique.mockImplementation(({ where }) =>
      Promise.resolve(
        where.id === houseId && where.userId === houseOwner
          ? { id: houseId }
          : null,
      ),
    );
    prisma.packagePrice.findFirst.mockImplementation(({ where }) =>
      Promise.resolve(
        catalogPrice?.id === where.id &&
          catalogPrice.packageId === where.packageId
          ? catalogPrice
          : null,
      ),
    );
    prisma.packageOrder.create.mockImplementation(({ data }) =>
      Promise.resolve({ id: 'quote-a', ...data }),
    );
  });

  afterAll(async () => {
    await app?.close();
  });

  function createQuote(
    body: Record<string, unknown> = payload,
    targetHouse = houseId,
  ) {
    return request(app.getHttpServer())
      .post(`/api/user/order-package/${targetHouse}`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send(body);
  }

  it('creates a quote using the authenticated owner and catalog price, range and services', async () => {
    const result = await createQuote().expect(201);
    expect(result.body).toEqual({
      id: 'quote-a',
      name: 'Home cleaning',
      initialPrice: 300,
      range: 3000,
      userId,
      houseId,
      services: [{ name: 'House wash', quantity: 2 }],
    });
    expect(prisma.packageOrder.create).toHaveBeenCalledTimes(1);
  });

  it('uses the current catalog price when the previously displayed price has changed', async () => {
    catalogPrice!.price = 450;
    const result = await createQuote().expect(201);
    expect(result.body).toMatchObject({ initialPrice: 450 });
  });

  it('accepts a free catalog price', async () => {
    catalogPrice!.price = 0;
    const result = await createQuote().expect(201);
    expect(result.body).toMatchObject({ initialPrice: 0 });
  });

  it.each(['initialPrice', 'range', 'userId', 'houseId', 'name', 'services'])(
    'rejects client-controlled field %s before reaching the database',
    async (field) => {
      await createQuote({ ...payload, [field]: 1 }).expect(400);
      expect(prisma.userHouse.findUnique).not.toHaveBeenCalled();
      expect(prisma.packageOrder.create).not.toHaveBeenCalled();
    },
  );

  it('rejects the previous price-and-range payload', async () => {
    await createQuote({ packageId, initialPrice: 1, range: 99999 }).expect(400);
    expect(prisma.packagePrice.findFirst).not.toHaveBeenCalled();
    expect(prisma.packageOrder.create).not.toHaveBeenCalled();
  });

  it.each([
    { packageId },
    { packagePriceId },
    { packageId, packagePriceId: 'not-a-uuid' },
    { packageId: 'not-a-uuid', packagePriceId },
    { packageId, packagePriceId: null },
    { packageId, packagePriceId: 123 },
  ])('rejects invalid or incomplete price selection %j', async (body) => {
    await createQuote(body).expect(400);
    expect(prisma.packageOrder.create).not.toHaveBeenCalled();
  });

  it('rejects a price belonging to a different package', async () => {
    catalogPrice!.packageId = otherPackageId;
    await createQuote().expect(404);
    expect(prisma.packageOrder.create).not.toHaveBeenCalled();
  });

  it('rejects a removed or unavailable package price', async () => {
    catalogPrice = null;
    const result = await createQuote().expect(404);
    expect(result.body).toMatchObject({
      message:
        'The selected package or price is no longer available. Please choose a package again.',
    });
    expect(prisma.packageOrder.create).not.toHaveBeenCalled();
  });

  it('rejects a house owned by another user', async () => {
    houseOwner = 'another-user';
    await createQuote().expect(404);
    expect(prisma.packagePrice.findFirst).not.toHaveBeenCalled();
    expect(prisma.packageOrder.create).not.toHaveBeenCalled();
  });

  it('rejects a missing house', async () => {
    await createQuote(payload, otherPackageId).expect(404);
    expect(prisma.packageOrder.create).not.toHaveBeenCalled();
  });

  it.each([
    '',
    ' ',
    '3000 ft²',
    '3,000',
    '2e3',
    '0x1000',
    '0',
    '-1000',
    '1.5',
    '2147483648',
  ])(
    'rejects a catalog range incompatible with the stored quote format: %j',
    async (description) => {
      catalogPrice!.range.description = description;
      const result = await createQuote().expect(400);
      expect(result.body).toMatchObject({
        message:
          'The selected package range is not available for mobile quotes.',
      });
      expect(prisma.packageOrder.create).not.toHaveBeenCalled();
    },
  );

  it.each([' 3000 ', '2147483647'])(
    'accepts a catalog range supported by the database: %j',
    async (description) => {
      catalogPrice!.range.description = description;
      const result = await createQuote().expect(201);
      expect(result.body).toMatchObject({ range: Number(description) });
    },
  );

  it('rejects a negative catalog price without storing a quote', async () => {
    catalogPrice!.price = -1;
    await createQuote().expect(400);
    expect(prisma.packageOrder.create).not.toHaveBeenCalled();
  });
});
