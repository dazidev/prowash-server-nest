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
import { HttpException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { PrismaClient } from '../generated/prisma/client/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { BrevoService } from '../infrastructure/services/brevo.service';
import type { User } from './interfaces/user';
import { EmailVerificationService } from './email-verification.service';
import { encryptToString } from '../common/helpers/encryp.helper';

const databaseTests =
  process.env.RUN_EMAIL_VERIFICATION_DB_TESTS === '1'
    ? describe
    : describe.skip;

jest.setTimeout(30000);

databaseTests('Email verification with PostgreSQL', () => {
  const schema = `email_verification_test_${crypto.randomUUID().replaceAll('-', '')}`;
  const sendEmail =
    jest.fn<(to: string, subject: string, html: string) => Promise<boolean>>();
  let pool: Pool;
  let db: PrismaClient;
  let service: EmailVerificationService;
  let user: User;
  let migratedLegacyStatus: string;

  function instance() {
    return new EmailVerificationService(
      db as PrismaService,
      { sendEmail } as unknown as BrevoService,
    );
  }
  function lastCode() {
    const html = sendEmail.mock.calls.at(-1)![2];
    const code = html.match(/class="confirmation-code">(\d{6})</)?.[1];
    if (!code) throw new Error('Verification code missing from test email');
    return code;
  }
  function wrongCode(code: string) {
    return code === '999999' ? '888888' : '999999';
  }
  async function ageLastSend() {
    const last = await db.emailVerificationCodes.findFirstOrThrow({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
    });
    await db.emailVerificationCodes.update({
      where: { id: last.id },
      data: { createdAt: new Date(Date.now() - 61000) },
    });
  }
  async function rejectsWithStatus(
    operation: Promise<unknown>,
    status: number,
  ) {
    await expect(operation).rejects.toMatchObject({ status });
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
      await client.query('BEGIN');
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      const migrations = fs
        .readdirSync(path.join(process.cwd(), 'prisma/migrations'))
        .filter((name) => /^\d/.test(name))
        .sort();
      const securityMigrationIndex = migrations.indexOf(
        '20261127180000_secure_email_verification',
      );
      if (securityMigrationIndex < 0)
        throw new Error('Email verification migration missing');
      for (const migration of migrations.slice(0, securityMigrationIndex)) {
        await client.query(
          fs.readFileSync(
            path.join(
              process.cwd(),
              'prisma/migrations',
              migration,
              'migration.sql',
            ),
            'utf8',
          ),
        );
      }
      await client.query('COMMIT');
      db = new PrismaClient({ adapter: new PrismaPg(pool, { schema }) });
      const legacyUser = await db.user.create({
        data: {
          name: 'Legacy',
          lastname: 'User',
          email: 'legacy@example.com',
          password: 'unused',
          roles: ['USER'],
        },
      });
      const legacy = await db.emailVerificationCodes.create({
        data: {
          userId: legacyUser.id,
          hashedCode: encryptToString('1234'),
          expiresAt: new Date(Date.now() + 900000),
        },
      });
      await client.query('BEGIN');
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      for (const migration of migrations.slice(securityMigrationIndex)) {
        await client.query(
          fs.readFileSync(
            path.join(
              process.cwd(),
              'prisma/migrations',
              migration,
              'migration.sql',
            ),
            'utf8',
          ),
        );
      }
      await client.query('COMMIT');
      migratedLegacyStatus = (
        await db.emailVerificationCodes.findUniqueOrThrow({
          where: { id: legacy.id },
        })
      ).status;
      await db.user.delete({ where: { id: legacyUser.id } });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }, 60000);

  beforeEach(async () => {
    sendEmail.mockReset().mockResolvedValue(true);
    user = await db.user.create({
      data: {
        name: 'Test',
        lastname: 'User',
        email: `${crypto.randomUUID()}@example.com`,
        password: 'unused',
        roles: ['USER'],
      },
    });
    service = instance();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db?.user.deleteMany();
  });
  afterAll(async () => {
    await db?.$disconnect();
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  }, 30000);

  it('expires legacy pending codes during migration', () => {
    expect(migratedLegacyStatus).toBe('EXPIRED');
  });

  it('issues six cryptographically generated digits and stores only a scoped hash', async () => {
    const response = await service.sendCode(user);
    const code = lastCode();
    const stored = await db.emailVerificationCodes.findFirstOrThrow({
      where: { userId: user.id },
    });
    expect(response).toEqual({ retryAfterSeconds: 60 });
    expect(code).toMatch(/^\d{6}$/);
    expect(stored.hashedCode).toBe(
      encryptToString(`${stored.id}:${user.id}:${code}`),
    );
    expect(stored.hashedCode).not.toBe(code);
    expect(stored.expiresAt.getTime() - stored.createdAt.getTime()).toBe(
      900000,
    );
    expect(sendEmail).toHaveBeenCalledWith(
      user.email,
      'Verification code',
      expect.any(String),
    );
  });

  it('accepts a code with leading zeroes and atomically consumes it', async () => {
    jest.spyOn(crypto, 'randomInt').mockReturnValue(123 as never);
    await service.sendCode(user);
    expect(lastCode()).toBe('000123');
    await service.verifyCode(user, '000123');
    expect(
      await db.user.findUniqueOrThrow({ where: { id: user.id } }),
    ).toMatchObject({ isEmailVerified: true });
    expect(
      await db.emailVerificationCodes.findFirstOrThrow({
        where: { userId: user.id },
      }),
    ).toMatchObject({ status: 'USED', consumedAt: expect.any(Date) });
  });

  it('keeps the resend cooldown across service instances', async () => {
    await service.sendCode(user);
    await rejectsWithStatus(instance().sendCode(user), 429);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('allows only one send when requests arrive concurrently', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => instance().sendCode(user)),
    );
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      results
        .filter((result) => result.status === 'rejected')
        .every(
          (result) =>
            result.reason instanceof HttpException &&
            result.reason.getStatus() === 429,
        ),
    ).toBe(true);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(
      await db.emailVerificationCodes.count({
        where: { userId: user.id, status: 'PENDING' },
      }),
    ).toBe(1);
  });

  it('enforces a rolling hourly send limit and allows sending after a slot expires', async () => {
    await service.sendCode(user);
    await ageLastSend();
    for (let index = 0; index < 4; index++) {
      await db.emailVerificationCodes.create({
        data: {
          userId: user.id,
          hashedCode: crypto.randomUUID(),
          status: 'EXPIRED',
          createdAt: new Date(Date.now() - (index + 2) * 60000),
          expiresAt: new Date(Date.now() + 600000),
        },
      });
    }
    await rejectsWithStatus(service.sendCode(user), 429);
    const oldest = await db.emailVerificationCodes.findFirstOrThrow({
      where: { userId: user.id },
      orderBy: { createdAt: 'asc' },
    });
    await db.emailVerificationCodes.update({
      where: { id: oldest.id },
      data: { createdAt: new Date(Date.now() - 3601000) },
    });
    await service.sendCode(user);
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('invalidates the previous code on resend and avoids reissuing the same digits', async () => {
    const random = jest.spyOn(crypto, 'randomInt');
    random
      .mockReturnValueOnce(123456 as never)
      .mockReturnValueOnce(123456 as never)
      .mockReturnValueOnce(654321 as never);
    await service.sendCode(user);
    const oldCode = lastCode();
    await ageLastSend();
    await service.sendCode(user);
    const newCode = lastCode();
    expect(newCode).not.toBe(oldCode);
    await rejectsWithStatus(service.verifyCode(user, oldCode), 400);
    await service.verifyCode(user, newCode);
    expect(
      await db.emailVerificationCodes.count({
        where: { userId: user.id, status: 'USED' },
      }),
    ).toBe(1);
    expect(
      await db.emailVerificationCodes.count({
        where: { userId: user.id, status: 'EXPIRED' },
      }),
    ).toBe(1);
  });

  it('persists five failures and blocks confirmation and resend for fifteen minutes', async () => {
    await service.sendCode(user);
    const code = lastCode();
    for (let index = 0; index < 4; index++)
      await rejectsWithStatus(service.verifyCode(user, wrongCode(code)), 400);
    await rejectsWithStatus(service.verifyCode(user, wrongCode(code)), 429);
    const limit = await db.emailVerificationLimit.findUniqueOrThrow({
      where: { userId: user.id },
    });
    expect(limit.failedAttempts).toBe(5);
    expect(limit.lockedUntil!.getTime() - Date.now()).toBeGreaterThan(890000);
    await rejectsWithStatus(instance().verifyCode(user, code), 429);
    await rejectsWithStatus(instance().sendCode(user), 429);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(
      await db.emailVerificationCodes.count({
        where: { userId: user.id, status: 'PENDING' },
      }),
    ).toBe(0);
  });

  it('does not reset failed attempts when a code is resent', async () => {
    await service.sendCode(user);
    const code = lastCode();
    for (let index = 0; index < 4; index++)
      await rejectsWithStatus(service.verifyCode(user, wrongCode(code)), 400);
    await ageLastSend();
    await service.sendCode(user);
    expect(
      await db.emailVerificationLimit.findUniqueOrThrow({
        where: { userId: user.id },
      }),
    ).toMatchObject({ failedAttempts: 4 });
    await rejectsWithStatus(
      service.verifyCode(user, wrongCode(lastCode())),
      429,
    );
  });

  it('resets the attempt counter only after the lock expires', async () => {
    await service.sendCode(user);
    await db.emailVerificationLimit.update({
      where: { userId: user.id },
      data: { failedAttempts: 5, lockedUntil: new Date(Date.now() - 1000) },
    });
    await service.verifyCode(user, lastCode());
    expect(
      await db.emailVerificationLimit.findUniqueOrThrow({
        where: { userId: user.id },
      }),
    ).toMatchObject({ failedAttempts: 0, lockedUntil: null });
  });

  it('cannot bypass the attempt limit with concurrent guesses', async () => {
    await service.sendCode(user);
    const code = wrongCode(lastCode());
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => instance().verifyCode(user, code)),
    );
    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    expect(
      await db.emailVerificationLimit.findUniqueOrThrow({
        where: { userId: user.id },
      }),
    ).toMatchObject({ failedAttempts: 5 });
    expect(
      await db.user.findUniqueOrThrow({ where: { id: user.id } }),
    ).toMatchObject({ isEmailVerified: false });
  });

  it('accepts only one concurrent confirmation of the same code', async () => {
    await service.sendCode(user);
    const code = lastCode();
    const results = await Promise.allSettled([
      service.verifyCode(user, code),
      instance().verifyCode(user, code),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === 'rejected'),
    ).toHaveLength(1);
    expect(
      await db.emailVerificationCodes.count({
        where: { userId: user.id, status: 'USED' },
      }),
    ).toBe(1);
  });

  it.each(['expired', 'used', 'consumed'] as const)(
    'rejects an already %s code',
    async (condition) => {
      await service.sendCode(user);
      const code = lastCode();
      await db.emailVerificationCodes.updateMany({
        where: { userId: user.id },
        data:
          condition === 'expired'
            ? { expiresAt: new Date(Date.now() - 1000) }
            : condition === 'used'
              ? { status: 'USED' }
              : { consumedAt: new Date() },
      });
      await rejectsWithStatus(service.verifyCode(user, code), 400);
      expect(
        await db.user.findUniqueOrThrow({ where: { id: user.id } }),
      ).toMatchObject({ isEmailVerified: false });
    },
  );

  it('cannot use another account code', async () => {
    await service.sendCode(user);
    const other = await db.user.create({
      data: {
        name: 'Other',
        lastname: 'User',
        email: 'other@example.com',
        password: 'unused',
        roles: ['USER'],
      },
    });
    await rejectsWithStatus(service.verifyCode(other, lastCode()), 400);
    expect(
      await db.user.findUniqueOrThrow({ where: { id: other.id } }),
    ).toMatchObject({ isEmailVerified: false });
  });

  it.each(['false', 'throw'])(
    'invalidates an undelivered code when email delivery returns %s',
    async (failure) => {
      if (failure === 'false') sendEmail.mockResolvedValueOnce(false);
      else sendEmail.mockRejectedValueOnce(new Error('SMTP unavailable'));
      await rejectsWithStatus(service.sendCode(user), 503);
      expect(
        await db.emailVerificationCodes.findFirstOrThrow({
          where: { userId: user.id },
        }),
      ).toMatchObject({ status: 'EXPIRED' });
      await rejectsWithStatus(service.verifyCode(user, lastCode()), 400);
      await rejectsWithStatus(service.sendCode(user), 429);
    },
  );

  it('rolls back code consumption if verifying the user fails', async () => {
    await service.sendCode(user);
    const code = lastCode();
    await pool.query(
      `CREATE FUNCTION "${schema}".reject_verification() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."isEmailVerified" THEN RAISE EXCEPTION 'Verification rollback test'; END IF; RETURN NEW; END $$`,
    );
    await pool.query(
      `CREATE TRIGGER reject_verification BEFORE UPDATE ON "${schema}"."users" FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_verification()`,
    );
    try {
      await expect(service.verifyCode(user, code)).rejects.toThrow();
      expect(
        await db.emailVerificationCodes.findFirstOrThrow({
          where: { userId: user.id },
        }),
      ).toMatchObject({ status: 'PENDING', consumedAt: null });
      expect(
        await db.user.findUniqueOrThrow({ where: { id: user.id } }),
      ).toMatchObject({ isEmailVerified: false });
    } finally {
      await pool.query(
        `DROP TRIGGER reject_verification ON "${schema}"."users"`,
      );
      await pool.query(`DROP FUNCTION "${schema}".reject_verification()`);
    }
    await service.verifyCode(user, code);
  });

  it('serializes resend against confirmation of the previous code', async () => {
    await service.sendCode(user);
    const code = lastCode();
    await ageLastSend();
    const results = await Promise.allSettled([
      service.sendCode(user),
      instance().verifyCode(user, code),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === 'rejected'),
    ).toHaveLength(1);
  });
});
