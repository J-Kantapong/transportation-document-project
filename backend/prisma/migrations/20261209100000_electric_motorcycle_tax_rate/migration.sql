-- ภาษีประจำปีรถจักรยานยนต์ไฟฟ้า (BEV) = 50 บาท/ปี (ผู้ใช้ยืนยัน 2026-12-09; มาตรการลด 80% เหลือ 10 บาท หมดอายุ 2025-11-10)
-- แถว BEV มีอยู่แล้วจาก seed (amount เป็น NULL) - ข้อมูลเท่านั้น ไม่เปลี่ยนโครงสร้าง
INSERT INTO "GovernmentTaxMotorcycleFlat" ("id", "fuelGroup", "amount", "note", "status", "active")
VALUES (gen_random_uuid()::text, 'BEV', 50, 'ผู้ใช้ยืนยัน 2026-12-09: 50 บาท/ปี (ไม่รวมมาตรการลด 80% ที่หมดอายุ 2025-11-10)', 'VERIFIED', true)
ON CONFLICT ("fuelGroup") DO UPDATE
SET "amount" = 50, "status" = 'VERIFIED', "active" = true,
    "note" = 'ผู้ใช้ยืนยัน 2026-12-09: 50 บาท/ปี (ไม่รวมมาตรการลด 80% ที่หมดอายุ 2025-11-10)';
