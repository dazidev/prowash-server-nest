CREATE TABLE "email_verification_limits" (
    "userId" TEXT NOT NULL,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    CONSTRAINT "email_verification_limits_pkey" PRIMARY KEY ("userId")
);

ALTER TABLE "email_verification_limits" ADD CONSTRAINT "email_verification_limits_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

UPDATE "email_verification_codes"
SET "status" = 'EXPIRED', "updatedAt" = CURRENT_TIMESTAMP
WHERE "purpose" = 'EMAIL_VERIFY' AND "status" = 'PENDING';
