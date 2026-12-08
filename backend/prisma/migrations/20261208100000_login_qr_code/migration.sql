-- ล็อกอินมือถือด้วย QR (ผู้ใช้ 2026-12-08) - additive
CREATE TABLE "LoginQrCode" (
    "id" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LoginQrCode_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LoginQrCode_codeHash_key" ON "LoginQrCode"("codeHash");
CREATE INDEX "LoginQrCode_userId_idx" ON "LoginQrCode"("userId");
CREATE INDEX "LoginQrCode_expiresAt_idx" ON "LoginQrCode"("expiresAt");

ALTER TABLE "LoginQrCode" ADD CONSTRAINT "LoginQrCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
