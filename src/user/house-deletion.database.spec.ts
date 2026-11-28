import 'dotenv/config';
import {
  afterAll,
  afterEach,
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
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { Pool } from 'pg';
import request from 'supertest';
import {
  PackageOrderPurchaseStatus,
  PrismaClient,
} from '../generated/prisma/client/client';
import { JwtAccessStrategy } from '../auth/strategies/jwt-access.strategy';
import { PrismaExceptionFilter } from '../common/filters/prisma-exception.filter';
import { R2Service } from '../infrastructure/services/r2.service';
import { PrismaService } from '../prisma/prisma.service';
import { UserController } from './user.controller';
import { UserService } from './user.service';

const databaseTests =
  process.env.RUN_HOUSE_DELETION_DB_TESTS === '1' ? describe : describe.skip;
const conflictMessage = 'This house has quotes and cannot be deleted.';
const accessSecret = 'house-deletion-test-access-secret';
jest.setTimeout(30000);

databaseTests('House deletion with PostgreSQL', () => {
  const schema = `house_deletion_test_${randomUUID().replaceAll('-', '')}`;
  const deleteByKey = jest.fn<(key: string) => Promise<void>>();
  let pool: Pool;
  let db: PrismaClient;
  let app: INestApplication<Server>;
  let userId: string;
  let houseId: string;
  let imageKey: string;
  let token: string;
  let catalog: { packageId: string; packagePriceId: string };
  let migratedHistory: {
    house: boolean;
    quote: boolean;
    notification: boolean;
  };

  async function createUser() {
    return db.user.create({
      data: {
        name: 'Test',
        lastname: 'User',
        email: `${randomUUID()}@example.com`,
        password: 'unused',
        roles: ['USER'],
        isEmailVerified: true,
      },
    });
  }
  async function createHouse(ownerId: string) {
    return db.userHouse.create({
      data: {
        userId: ownerId,
        name: 'Home',
        street: 'Main Street',
        city: 'Greenville',
        state: 'SC',
        zipcode: '29601',
        imageUrl: `houses/images/${ownerId}/house.jpg`,
      },
    });
  }
  async function createQuote(
    ownerId: string,
    targetHouseId: string,
    status: PackageOrderPurchaseStatus = 'PENDING_REVIEW',
  ) {
    return db.packageOrder.create({
      data: {
        userId: ownerId,
        houseId: targetHouseId,
        name: 'Home cleaning',
        initialPrice: 300,
        finalPrice: status === 'PAID' ? 350 : null,
        range: 3000,
        purchaseStatus: status,
        services: [{ name: 'House wash', quantity: 2 }],
      },
    });
  }
  async function createNotification(ownerId: string, quoteId: string) {
    return db.quoteNotificationOutbox.create({
      data: {
        userId: ownerId,
        quoteId,
        type: 'FINAL_PRICE_ASSIGNED',
        version: 1,
        finalPrice: 350,
      },
    });
  }
  async function clearFixtures() {
    await db.packageOrder.deleteMany();
    await db.user.deleteMany();
  }
  function removeHouse(target = houseId) {
    return request(app.getHttpServer())
      .delete(`/api/user/house/${target}`)
      .set('Authorization', `Bearer ${token}`);
  }
  function requestQuote() {
    return request(app.getHttpServer())
      .post(`/api/user/order-package/${houseId}`)
      .set('Authorization', `Bearer ${token}`)
      .send(catalog);
  }

  beforeAll(async () => {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 10,
      connectionTimeoutMillis: 15000,
    });
    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      const migrations = fs
        .readdirSync(path.join(process.cwd(), 'prisma/migrations'))
        .filter((name) => /^\d/.test(name))
        .sort();
      const protectionIndex = migrations.indexOf(
        '20261127190000_preserve_house_quote_history',
      );
      if (protectionIndex < 0)
        throw new Error('House deletion migration missing');
      const applyMigrations = async (names: string[]) => {
        await client.query('BEGIN');
        await client.query(`SET LOCAL search_path TO "${schema}"`);
        for (const name of names)
          await client.query(
            fs.readFileSync(
              path.join(
                process.cwd(),
                'prisma/migrations',
                name,
                'migration.sql',
              ),
              'utf8',
            ),
          );
        await client.query('COMMIT');
      };
      await applyMigrations(migrations.slice(0, protectionIndex));
      db = new PrismaClient({ adapter: new PrismaPg(pool, { schema }) });
      const legacyUser = await createUser();
      const legacyHouse = await createHouse(legacyUser.id);
      const legacyQuote = await createQuote(
        legacyUser.id,
        legacyHouse.id,
        'PAID',
      );
      const legacyNotification = await createNotification(
        legacyUser.id,
        legacyQuote.id,
      );
      await applyMigrations(migrations.slice(protectionIndex));
      migratedHistory = {
        house: !!(await db.userHouse.findUnique({
          where: { id: legacyHouse.id },
        })),
        quote: !!(await db.packageOrder.findUnique({
          where: { id: legacyQuote.id },
        })),
        notification: !!(await db.quoteNotificationOutbox.findUnique({
          where: { id: legacyNotification.id },
        })),
      };
      await clearFixtures();
      const packageInfo = await db.package.create({
        data: {
          name: 'Test package',
          PackagePrice: {
            create: {
              price: 300,
              range: { create: { description: '3000', unit: 'ft²' } },
            },
          },
        },
        include: { PackagePrice: true },
      });
      catalog = {
        packageId: packageInfo.id,
        packagePriceId: packageInfo.PackagePrice[0].id,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const module = await Test.createTestingModule({
      controllers: [UserController],
      providers: [
        UserService,
        JwtAccessStrategy,
        { provide: PrismaService, useValue: db },
        { provide: R2Service, useValue: { deleteByKey } },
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
    app.useGlobalFilters(new PrismaExceptionFilter());
    await app.listen(0, '127.0.0.1');
  }, 60000);

  beforeEach(async () => {
    deleteByKey.mockReset().mockResolvedValue(undefined);
    const user = await createUser();
    userId = user.id;
    const house = await createHouse(userId);
    houseId = house.id;
    imageKey = house.imageUrl!;
    const session = await db.userSession.create({
      data: {
        userId,
        refreshToken: 'unused',
        expiresAt: new Date(Date.now() + 300000),
        deviceId: randomUUID(),
        deviceInfo: 'test-device',
        ipAddress: '127.0.0.1',
      },
    });
    token = new JwtService().sign(
      { id: userId, sessionId: session.id },
      { secret: accessSecret, expiresIn: '5m' },
    );
  });
  afterEach(async () => {
    if (db) await clearFixtures();
  });
  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  }, 30000);

  it('preserves existing houses, paid quotes and notifications during migration', () => {
    expect(migratedHistory).toEqual({
      house: true,
      quote: true,
      notification: true,
    });
  });

  it.each(Object.values(PackageOrderPurchaseStatus))(
    'rejects deletion of a house with a %s quote and keeps its photo',
    async (status) => {
      const quote = await createQuote(userId, houseId, status);
      const result = await removeHouse().expect(409);
      expect(result.body).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: conflictMessage,
      });
      expect(
        await db.userHouse.findUnique({ where: { id: houseId } }),
      ).toMatchObject({ id: houseId, imageUrl: imageKey });
      expect(
        await db.packageOrder.findUnique({ where: { id: quote.id } }),
      ).toMatchObject({ purchaseStatus: status });
      expect(deleteByKey).not.toHaveBeenCalled();
    },
  );

  it('preserves the notification history when deleting a quoted house is rejected', async () => {
    const quote = await createQuote(userId, houseId, 'PAID');
    const notification = await createNotification(userId, quote.id);
    await removeHouse().expect(409);
    expect(
      await db.quoteNotificationOutbox.findUnique({
        where: { id: notification.id },
      }),
    ).toMatchObject({ quoteId: quote.id });
  });

  it('also rejects a direct database deletion that bypasses the service', async () => {
    const quote = await createQuote(userId, houseId, 'PAID');
    await expect(
      db.userHouse.delete({ where: { id: houseId } }),
    ).rejects.toMatchObject({ code: 'P2003' });
    expect(
      await db.packageOrder.findUnique({ where: { id: quote.id } }),
    ).not.toBeNull();
    expect(
      await db.userHouse.findUnique({ where: { id: houseId } }),
    ).not.toBeNull();
  });

  it('allows deleting an owned house without quotes and removes its photo', async () => {
    await removeHouse().expect(200);
    expect(
      await db.userHouse.findUnique({ where: { id: houseId } }),
    ).toBeNull();
    expect(deleteByKey).toHaveBeenCalledTimes(1);
    expect(deleteByKey).toHaveBeenCalledWith(imageKey);
  });

  it('allows deleting an owned house without a photo or quotes', async () => {
    await db.userHouse.update({
      where: { id: houseId },
      data: { imageUrl: null },
    });
    await removeHouse().expect(200);
    expect(
      await db.userHouse.findUnique({ where: { id: houseId } }),
    ).toBeNull();
    expect(deleteByKey).not.toHaveBeenCalled();
  });

  it('still allows removing an owner without quote history', async () => {
    await db.user.delete({ where: { id: userId } });
    expect(
      await db.userHouse.findUnique({ where: { id: houseId } }),
    ).toBeNull();
  });

  it('preserves the existing cascade when an owner is explicitly removed', async () => {
    const quote = await createQuote(userId, houseId, 'PAID');
    const notification = await createNotification(userId, quote.id);
    await db.user.delete({ where: { id: userId } });
    expect(
      await db.packageOrder.findUnique({ where: { id: quote.id } }),
    ).toBeNull();
    expect(
      await db.userHouse.findUnique({ where: { id: houseId } }),
    ).toBeNull();
    expect(
      await db.quoteNotificationOutbox.findUnique({
        where: { id: notification.id },
      }),
    ).toBeNull();
  });

  it.each([false, true])(
    'does not expose or delete another user house, with quotes: %j',
    async (withQuote) => {
      const other = await createUser();
      const otherHouse = await createHouse(other.id);
      if (withQuote) await createQuote(other.id, otherHouse.id, 'PAID');
      const result = await removeHouse(otherHouse.id).expect(404);
      expect(result.body).toMatchObject({ message: 'House not found' });
      expect(
        await db.userHouse.findUnique({ where: { id: otherHouse.id } }),
      ).not.toBeNull();
      expect(
        await db.packageOrder.count({ where: { houseId: otherHouse.id } }),
      ).toBe(withQuote ? 1 : 0);
      expect(deleteByKey).not.toHaveBeenCalled();
    },
  );

  it('returns not found for a missing house', async () => {
    await removeHouse(randomUUID()).expect(404);
    expect(deleteByKey).not.toHaveBeenCalled();
  });

  it('requires authentication before deleting a house', async () => {
    await request(app.getHttpServer())
      .delete(`/api/user/house/${houseId}`)
      .expect(401);
    expect(
      await db.userHouse.findUnique({ where: { id: houseId } }),
    ).not.toBeNull();
  });

  it('requires a verified email before deleting a house', async () => {
    await db.user.update({
      where: { id: userId },
      data: { isEmailVerified: false },
    });
    await removeHouse().expect(403);
    expect(
      await db.userHouse.findUnique({ where: { id: houseId } }),
    ).not.toBeNull();
  });

  it('keeps existing history when quote creation and deletion run concurrently', async () => {
    const previous = await createQuote(userId, houseId, 'PAID');
    await Promise.all([removeHouse().expect(409), requestQuote().expect(201)]);
    expect(
      await db.packageOrder.findUnique({ where: { id: previous.id } }),
    ).not.toBeNull();
    expect(await db.packageOrder.count({ where: { houseId } })).toBe(2);
    expect(deleteByKey).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'cannot delete a newly created quote during concurrent requests, quote first: %j',
    async (quoteFirst) => {
      const requests = quoteFirst
        ? [requestQuote(), removeHouse()]
        : [removeHouse(), requestQuote()];
      const results = await Promise.all(requests);
      const [deletion, creation] = quoteFirst
        ? [results[1], results[0]]
        : results;
      if (creation.status === 201) {
        expect(deletion.status).toBe(409);
        expect(await db.packageOrder.count({ where: { houseId } })).toBe(1);
        expect(
          await db.userHouse.findUnique({ where: { id: houseId } }),
        ).not.toBeNull();
        expect(deleteByKey).not.toHaveBeenCalled();
      } else {
        expect(deletion.status).toBe(200);
        expect([400, 404]).toContain(creation.status);
        expect(await db.packageOrder.count({ where: { houseId } })).toBe(0);
        expect(
          await db.userHouse.findUnique({ where: { id: houseId } }),
        ).toBeNull();
      }
    },
  );
});
