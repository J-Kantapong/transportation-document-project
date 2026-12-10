-- ยอดใบเสร็จแจ้งย้ายแบบไม่มีใบ (ผู้ใช้ 2026-12-10): ใบเสร็จหาย / ไม่ได้ใบ แต่ยังต้องเก็บเงินลูกค้า
-- แถวที่ไม่มีไฟล์ = storageKey / mimeType / sizeBytes เป็น NULL และต้องมีเหตุผลใน noFileReason (บังคับที่ service)
ALTER TABLE "TransferNoticeReceipt" ALTER COLUMN "storageKey" DROP NOT NULL;
ALTER TABLE "TransferNoticeReceipt" ALTER COLUMN "mimeType" DROP NOT NULL;
ALTER TABLE "TransferNoticeReceipt" ALTER COLUMN "sizeBytes" DROP NOT NULL;
ALTER TABLE "TransferNoticeReceipt" ADD COLUMN "noFileReason" TEXT;
