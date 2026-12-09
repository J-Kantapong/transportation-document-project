-- ชุดส่งบัญชีประจำเดือน (ผู้ใช้ 2026-12-09): บิลซื้อ + เอกสารอื่นๆ + ล็อกเดือนที่ส่งแล้ว - เพิ่มตารางใหม่อย่างเดียว

-- CreateTable
CREATE TABLE "AccountingMonth" (
    "month" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3),
    "sentById" TEXT,
    "sentNote" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountingMonth_pkey" PRIMARY KEY ("month")
);

-- CreateTable
CREATE TABLE "PurchaseBill" (
    "id" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'UPLOAD',
    "sellerName" TEXT,
    "sellerTaxId" TEXT,
    "sellerBranch" TEXT,
    "billNo" TEXT,
    "billDate" TIMESTAMP(3),
    "baseAmount" DECIMAL(12,2),
    "vatAmount" DECIMAL(12,2),
    "totalAmount" DECIMAL(12,2),
    "buyerName" TEXT,
    "buyerTaxId" TEXT,
    "note" TEXT,
    "manualFields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "storageKey" TEXT,
    "mimeType" TEXT,
    "sizeBytes" INTEGER,
    "originalName" TEXT,
    "contentHash" TEXT,
    "readStatus" TEXT NOT NULL DEFAULT 'NONE',
    "readError" TEXT,
    "extraction" JSONB,
    "extractionSource" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "cancelledById" TEXT,

    CONSTRAINT "PurchaseBill_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccountingDocument" (
    "id" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "note" TEXT,
    "source" TEXT NOT NULL DEFAULT 'UPLOAD',
    "storageKey" TEXT,
    "mimeType" TEXT,
    "sizeBytes" INTEGER,
    "originalName" TEXT,
    "contentHash" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "cancelledById" TEXT,

    CONSTRAINT "AccountingDocument_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseBill_storageKey_key" ON "PurchaseBill"("storageKey");
CREATE UNIQUE INDEX "PurchaseBill_contentHash_key" ON "PurchaseBill"("contentHash");
CREATE INDEX "PurchaseBill_month_idx" ON "PurchaseBill"("month");
CREATE INDEX "PurchaseBill_sellerTaxId_billNo_idx" ON "PurchaseBill"("sellerTaxId", "billNo");
CREATE INDEX "PurchaseBill_readStatus_idx" ON "PurchaseBill"("readStatus");

CREATE UNIQUE INDEX "AccountingDocument_storageKey_key" ON "AccountingDocument"("storageKey");
CREATE UNIQUE INDEX "AccountingDocument_contentHash_key" ON "AccountingDocument"("contentHash");
CREATE INDEX "AccountingDocument_month_idx" ON "AccountingDocument"("month");
