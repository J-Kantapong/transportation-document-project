-- หลังแจ้งย้าย: จดต่อ / ส่งคืนลูกค้าจดเอง (ผู้ใช้ 2026-12-02) - additive
ALTER TABLE "Vehicle" ADD COLUMN "afterTransfer" TEXT;
ALTER TABLE "Vehicle" ADD COLUMN "returnedToCustomerDate" TIMESTAMP(3);
ALTER TABLE "Vehicle" ADD COLUMN "returnedToCustomerNote" TEXT;

-- รถแจ้งย้ายที่เดินต่อไปแล้ว (ส่งตรวจ / ยื่นหรือส่งซับ / ส่งงาน) = จดต่อ · คันที่แจ้งย้ายเสร็จแล้วยังไม่ไปไหน ปล่อยว่างให้เลือกที่หน้าตรวจรถ
UPDATE "Vehicle" v SET "afterTransfer" = 'CONTINUE'
WHERE v."registrationProvince" IS NOT NULL
  AND v."registrationProvince" <> 'กรุงเทพมหานคร'
  AND v."transferDone" = true
  AND (
    v."inspectionSentDate" IS NOT NULL
    OR v."deliveredDate" IS NOT NULL
    OR EXISTS (SELECT 1 FROM "DocumentSubmission" s WHERE s."vehicleId" = v.id)
  );
