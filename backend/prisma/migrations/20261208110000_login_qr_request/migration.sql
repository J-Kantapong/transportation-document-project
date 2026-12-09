-- ล็อกอินด้วย QR จากหน้า login (ผู้ใช้ 2026-12-08) - additive
CREATE TABLE "LoginQrRequest" (
    "id" TEXT NOT NULL,
    "secretHash" TEXT NOT NULL,
    "requestedIp" TEXT,
    "requestedAgent" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "approvedUserId" TEXT,
    "approvedAt" TIMESTAMP(3),
    "claimedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LoginQrRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "LoginQrRequest_expiresAt_idx" ON "LoginQrRequest"("expiresAt");
