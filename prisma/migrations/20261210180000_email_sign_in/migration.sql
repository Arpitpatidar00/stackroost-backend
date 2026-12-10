-- CreateTable
CREATE TABLE "email_sign_in_tokens" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "returnTo" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_sign_in_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "email_sign_in_tokens_tokenHash_key" ON "email_sign_in_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "email_sign_in_tokens_email_createdAt_idx" ON "email_sign_in_tokens"("email", "createdAt");

-- CreateIndex
CREATE INDEX "email_sign_in_tokens_expiresAt_idx" ON "email_sign_in_tokens"("expiresAt");
