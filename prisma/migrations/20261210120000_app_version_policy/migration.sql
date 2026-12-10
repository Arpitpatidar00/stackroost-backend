-- CreateTable
CREATE TABLE "app_version_policies" (
    "platform" TEXT NOT NULL,
    "minimumVersion" TEXT NOT NULL,
    "latestVersion" TEXT,
    "message" TEXT,
    "updatedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "app_version_policies_pkey" PRIMARY KEY ("platform")
);
