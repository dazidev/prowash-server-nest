import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { Prisma } from '../generated/prisma/client/client';
import { PrismaService } from '../prisma/prisma.service';
import { BrevoService } from '../infrastructure/services/brevo.service';
import { encryptToString } from '../common/helpers/encryp.helper';
import { getTemplatePath } from '../common/helpers/get-template-path.helper';
import type { User } from './interfaces/user';

const CODE_LIFETIME_MS = 15 * 60 * 1000;
const LOCK_DURATION_MS = 15 * 60 * 1000;
const SEND_INTERVAL_MS = 60 * 1000;
const SEND_WINDOW_MS = 60 * 60 * 1000;
const MAX_SENDS = 5;
const MAX_FAILED_ATTEMPTS = 5;

type VerificationResult = { verified: boolean; retryAfterSeconds?: number };

@Injectable()
export class EmailVerificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly brevoService: BrevoService,
  ) {}

  async sendCode(user: User) {
    const template = fs.readFileSync(
      getTemplatePath('auth-email.template.html'),
      'utf8',
    );
    const pending = await this.prisma.$transaction(
      async (tx) => {
        await this.lockUser(tx, user.id);
        const now = new Date();
        const limit = await this.getLimit(tx, user.id, now);
        if (limit.lockedUntil && limit.lockedUntil > now) {
          throw this.rateLimit(
            'Too many verification attempts. Please try again later.',
            limit.lockedUntil,
            now,
          );
        }

        const recentCodes = await tx.emailVerificationCodes.findMany({
          where: {
            userId: user.id,
            purpose: 'EMAIL_VERIFY',
            createdAt: { gt: new Date(now.getTime() - SEND_WINDOW_MS) },
          },
          orderBy: { createdAt: 'desc' },
          take: MAX_SENDS,
        });
        const lastSentAt = recentCodes[0]?.createdAt;
        if (
          lastSentAt &&
          now.getTime() - lastSentAt.getTime() < SEND_INTERVAL_MS
        ) {
          throw this.rateLimit(
            'Please wait before requesting another verification code.',
            new Date(lastSentAt.getTime() + SEND_INTERVAL_MS),
            now,
          );
        }
        if (recentCodes.length >= MAX_SENDS) {
          throw this.rateLimit(
            'Too many verification emails. Please try again later.',
            new Date(
              recentCodes[MAX_SENDS - 1].createdAt.getTime() + SEND_WINDOW_MS,
            ),
            now,
          );
        }

        let code: string | undefined;
        for (let attempt = 0; attempt < 10; attempt++) {
          const candidate = randomInt(0, 1000000).toString().padStart(6, '0');
          if (
            !recentCodes.some((previous) =>
              this.matchesCode(previous, user.id, candidate),
            )
          ) {
            code = candidate;
            break;
          }
        }
        if (!code)
          throw new ServiceUnavailableException(
            'Unable to generate a verification code. Please try again later.',
          );

        await tx.emailVerificationCodes.updateMany({
          where: {
            userId: user.id,
            purpose: 'EMAIL_VERIFY',
            status: 'PENDING',
          },
          data: { status: 'EXPIRED' },
        });
        const id = randomUUID();
        await tx.emailVerificationCodes.create({
          data: {
            id,
            userId: user.id,
            createdAt: now,
            hashedCode: this.hashCode(id, user.id, code),
            expiresAt: new Date(now.getTime() + CODE_LIFETIME_MS),
            purpose: 'EMAIL_VERIFY',
            status: 'PENDING',
          },
        });
        return { id, code };
      },
      { timeout: 15000, maxWait: 15000 },
    );

    let sent = false;
    try {
      sent = await this.brevoService.sendEmail(
        user.email,
        'Verification code',
        template
          .replace('{{name}}', `${user.name} ${user.lastname}`)
          .replace('{{code}}', pending.code),
      );
    } catch {
      sent = false;
    }
    if (!sent) {
      await this.prisma.emailVerificationCodes.updateMany({
        where: { id: pending.id, status: 'PENDING', consumedAt: null },
        data: { status: 'EXPIRED' },
      });
      throw new ServiceUnavailableException(
        'Unable to send the verification code. Please try again later.',
      );
    }
    return { retryAfterSeconds: 60 };
  }

  async verifyCode(user: User, code: string) {
    const result: VerificationResult = await this.prisma.$transaction(
      async (tx) => {
        await this.lockUser(tx, user.id);
        const now = new Date();
        const limit = await this.getLimit(tx, user.id, now);
        if (limit.lockedUntil && limit.lockedUntil > now) {
          return {
            verified: false,
            retryAfterSeconds: this.secondsUntil(limit.lockedUntil, now),
          };
        }

        const storedCode = await tx.emailVerificationCodes.findFirst({
          where: {
            userId: user.id,
            purpose: 'EMAIL_VERIFY',
            status: 'PENDING',
            consumedAt: null,
            expiresAt: { gt: now },
          },
          orderBy: { createdAt: 'desc' },
        });
        if (storedCode && this.matchesCode(storedCode, user.id, code)) {
          const consumed = await tx.emailVerificationCodes.updateMany({
            where: {
              id: storedCode.id,
              status: 'PENDING',
              consumedAt: null,
              expiresAt: { gt: new Date() },
            },
            data: { status: 'USED', consumedAt: new Date() },
          });
          if (consumed.count === 1) {
            await tx.user.update({
              where: { id: user.id },
              data: { isEmailVerified: true },
            });
            await tx.emailVerificationLimit.update({
              where: { userId: user.id },
              data: { failedAttempts: 0, lockedUntil: null },
            });
            return { verified: true };
          }
        }

        const failedAttempts = limit.failedAttempts + 1;
        const lockedUntil =
          failedAttempts >= MAX_FAILED_ATTEMPTS
            ? new Date(now.getTime() + LOCK_DURATION_MS)
            : null;
        await tx.emailVerificationLimit.update({
          where: { userId: user.id },
          data: { failedAttempts, lockedUntil },
        });
        if (lockedUntil) {
          await tx.emailVerificationCodes.updateMany({
            where: {
              userId: user.id,
              purpose: 'EMAIL_VERIFY',
              status: 'PENDING',
            },
            data: { status: 'EXPIRED' },
          });
        }
        return {
          verified: false,
          ...(lockedUntil
            ? { retryAfterSeconds: this.secondsUntil(lockedUntil, now) }
            : {}),
        };
      },
      { timeout: 15000, maxWait: 15000 },
    );

    if (result.retryAfterSeconds) {
      throw this.rateLimit(
        'Too many verification attempts. Please try again later.',
        new Date(Date.now() + result.retryAfterSeconds * 1000),
      );
    }
    if (!result.verified)
      throw new BadRequestException(
        'The verification code is invalid or expired.',
      );
  }

  private async lockUser(tx: Prisma.TransactionClient, userId: string) {
    const locked = await tx.user.updateMany({
      where: { id: userId, isEmailVerified: false, status: 'ACTIVE' },
      data: { isEmailVerified: false },
    });
    if (locked.count !== 1)
      throw new BadRequestException(
        'Email verification is not available for this account.',
      );
  }

  private async getLimit(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
  ) {
    const limit = await tx.emailVerificationLimit.upsert({
      where: { userId },
      create: { userId },
      update: {},
    });
    if (limit.lockedUntil && limit.lockedUntil <= now) {
      return tx.emailVerificationLimit.update({
        where: { userId },
        data: { failedAttempts: 0, lockedUntil: null },
      });
    }
    return limit;
  }

  private hashCode(id: string, userId: string, code: string) {
    return encryptToString(`${id}:${userId}:${code}`);
  }

  private matchesCode(
    stored: { id: string; hashedCode: string },
    userId: string,
    code: string,
  ) {
    const expected = Buffer.from(this.hashCode(stored.id, userId, code));
    const actual = Buffer.from(stored.hashedCode);
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  }

  private secondsUntil(until: Date, now = new Date()) {
    return Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000));
  }

  private rateLimit(message: string, until: Date, now = new Date()) {
    return new HttpException(
      {
        statusCode: 429,
        error: 'Too Many Requests',
        message,
        retryAfterSeconds: this.secondsUntil(until, now),
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
