// กฎว่ารถคันไหนยื่นเอกสารจดทะเบียน (Step 4) ได้ - ผู้ใช้กำหนดเอง ห้ามผ่อนปรน:
// - ทำ Step 1 -> 4 ตามลำดับเท่านั้น: ต้องแจ้งย้าย/ตัดบัญชีเสร็จ (transferDone) และตรวจรถผ่านแล้ว
// - ผลตรวจผ่านมีอายุ 90 วัน (นับจาก inspectionResultDate ถึงวันที่ยื่น) ครบ 90 วันแล้วยังไม่ยื่น = ต้องกลับไป
//   ตรวจรถใหม่ก่อน (รถกลับเข้าคิวส่งตรวจเอง - ดู isReinspectionDue ใน vehicles.service.ts)
// - ได้รับใบเสร็จแล้ว (RECEIPT_RECEIVED) = จดทะเบียนสำเร็จ ยื่นซ้ำไม่ได้เด็ดขาด
// - ยื่นแล้วรอใบเสร็จ (PENDING) ยื่นซ้ำไม่ได้ - ยื่นไม่สำเร็จ (FAILED) ยื่นใหม่ได้ถ้าผลตรวจยังไม่หมดอายุ
// - ตรวจ ณ วันที่ยื่นที่เลือก ไม่ใช่วันนี้ (ผู้ใช้ 2026-09-27): ยกเลิก/ยื่นไม่สำเร็จแล้วยื่นใหม่ด้วยวันที่ยื่นเดิมได้
//   ถ้าวันนั้นยังไม่ครบ 90 วันจากวันที่ตรวจผ่าน - คิวยื่น/ค้นเลขตัวถังก็ใช้วันที่ยื่นของหน้ายื่นเอกสาร

import type { Prisma } from '../generated/prisma/client.js';
import { isSupplierProvince } from './supplier-route.js';
import { afterTransferBlockReason } from '../vehicles/after-transfer.js';

export const INSPECTION_VALID_DAYS = 90;

// สถานะที่ถือว่ารถคันนั้นยื่นเอกสารไปแล้ว (ยื่นซ้ำไม่ได้ และไม่ต้องตรวจรถใหม่แม้ผลตรวจจะเกิน 90 วัน)
export const ACTIVE_SUBMISSION_STATUSES = ['PENDING', 'RECEIPT_RECEIVED'];

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SubmissionEligibilityInput {
  // จังหวัดที่จด - จังหวัดที่ส่งซับจด (ดู supplier-route.ts) ไม่ต้องตรวจรถกับออฟฟิศ: แจ้งย้ายเสร็จแล้วส่งซับได้เลย
  registrationProvince?: string | null;
  // หลังแจ้งย้าย: จดต่อ / ส่งคืนลูกค้า (ผู้ใช้ 2026-12-02, vehicles/after-transfer.ts) - รถแจ้งย้ายต้องเป็น CONTINUE จึงยื่นได้
  // ไม่ส่งมา (undefined) = ผู้เรียกเก่าที่ไม่ได้อ่านช่องนี้ - ถือว่าจดต่อ
  afterTransfer?: string | null;
  transferCompletedDate?: Date | null;
  transferDone: boolean;
  inspectionSentDate: Date | null;
  inspectionResult: string | null;
  inspectionResultDate: Date | null;
  // สถานะของ DocumentSubmission ที่ยัง active (PENDING/RECEIPT_RECEIVED) - ไม่มี = null
  activeSubmissionStatus: string | null;
  // งานสลับเลขที่รถคันนี้รอรับเลขอยู่ (ผู้ใช้ 2026-09-23) - ต้องยืนยันรับเอกสารกลับของงานสลับเลขก่อนจึงยื่นได้
  // ไม่มีงานสลับเลข = undefined/null (รถทั่วไปไม่กระทบ) · ผู้เรียกส่งงานที่ยังเปิดอยู่มาก่อนเสมอ (ดู OPEN_PLATE_SWAP_WHERE)
  plateSwap?: { returnedDate: Date | string | null; vehicleClass?: string | null } | null;
}

// งานสลับเลขที่ "ยังเปิดอยู่" = ยังไม่ยืนยันรับเอกสารกลับ และไม่ได้ยกเลิก - รถใหม่ที่มีงานแบบนี้แม้งานเดียวยื่นเอกสารไม่ได้
// (ผู้ใช้ 2026-09-27: กฎเดียวกับหน้างานสลับเลข/ค้นหารถ/ภาพรวม - เดิมคิวยื่นกับการยื่นดูแค่งานล่าสุดของรถคันนั้น
// งานเก่าที่ยังค้างอยู่จึงไม่ล็อก หน้าจอบอกสถานะไม่ตรงกัน)
export const OPEN_PLATE_SWAP_WHERE = { returnedDate: null, cancelledAt: null } satisfies Prisma.PlateSwapWhereInput;

// งานที่ล็อกการยื่นของรถใหม่ (ผู้ใช้ 2026-10-13): เฉพาะสลับเลขรถยนต์ - มอเตอร์ไซค์ยื่นงานสลับเลขแล้ว รถใหม่ยื่นเอกสารได้เลย
// ไม่ต้องรอรับใบเสร็จรถเก่า (งานมอเตอร์ไซค์ยังนับเป็น "งานที่เปิดอยู่" ตอนผูกรถใหม่ - ใช้ OPEN_PLATE_SWAP_WHERE ตามเดิม)
export const SUBMIT_BLOCKING_SWAP_WHERE = { ...OPEN_PLATE_SWAP_WHERE, vehicleClass: { not: 'MOTO' } } satisfies Prisma.PlateSwapWhereInput;

export const PLATE_SWAP_PENDING_REASON = 'รถคันนี้รับเลขจากงานสลับเลข - ต้องยืนยันรับเอกสารกลับในหน้างานสลับเลขก่อนจึงจะยื่นเอกสารได้';

// วันสุดท้ายที่ยังยื่นได้ (ค.ศ. YYYY-MM-DD) = วันที่ตรวจผ่าน + 89 วัน
export function inspectionValidUntil(resultDate: Date): string {
  return new Date(resultDate.getTime() + (INSPECTION_VALID_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
}

// null = ยื่นได้ - submitDate ต้องเป็นเที่ยงคืน UTC ของวันที่ยื่น (แบบเดียวกับ parseSubmitDate)
export function getSubmitBlockReason(vehicle: SubmissionEligibilityInput, submitDate: Date): string | null {
  if (vehicle.activeSubmissionStatus === 'RECEIPT_RECEIVED') {
    return 'รถคันนี้จดทะเบียนสำเร็จแล้ว (ได้รับใบเสร็จแล้ว) - ยื่นซ้ำไม่ได้';
  }
  if (vehicle.activeSubmissionStatus === 'PENDING') {
    return 'รถคันนี้ยื่นเอกสารไปแล้วและยังรอใบเสร็จอยู่ - ยื่นซ้ำไม่ได้จนกว่าจะได้รับใบเสร็จหรือยื่นไม่สำเร็จ';
  }
  if (!vehicle.transferDone) {
    return 'ยังไม่ผ่านขั้นตอนแจ้งย้าย/ตัดบัญชี';
  }
  if (vehicle.afterTransfer !== undefined) {
    const choiceBlock = afterTransferBlockReason(vehicle);
    if (choiceBlock) return choiceBlock;
  }
  if (vehicle.plateSwap && !vehicle.plateSwap.returnedDate && vehicle.plateSwap.vehicleClass !== 'MOTO') {
    return PLATE_SWAP_PENDING_REASON;
  }
  if (isSupplierProvince(vehicle.registrationProvince)) {
    // ส่งซับจด (ผู้ใช้ 2026-10-08): ซับตรวจรถเอง จึงไม่ดูผลตรวจ/อายุ 90 วัน - วันที่ส่งซับต้องไม่ก่อนวันที่แจ้งย้ายเสร็จ
    if (vehicle.transferCompletedDate && submitDate.getTime() < vehicle.transferCompletedDate.getTime()) {
      return 'วันที่ส่งซับอยู่ก่อนวันที่แจ้งย้ายเสร็จ';
    }
    return null;
  }
  if (vehicle.inspectionResult !== 'ผ่าน' || !vehicle.inspectionResultDate) {
    if (vehicle.inspectionResult === 'ไม่ผ่าน') return 'ตรวจรถไม่ผ่าน - ต้องส่งตรวจใหม่ให้ผ่านก่อน';
    if (vehicle.inspectionSentDate) return 'ส่งตรวจรถแล้ว ยังรอผลตรวจ';
    return 'ยังไม่ได้ตรวจรถ';
  }
  const days = Math.floor((submitDate.getTime() - vehicle.inspectionResultDate.getTime()) / DAY_MS);
  if (days < 0) {
    return 'วันที่ยื่นเอกสารอยู่ก่อนวันที่ตรวจรถผ่าน';
  }
  if (days >= INSPECTION_VALID_DAYS) {
    return `ผลตรวจรถหมดอายุแล้ว (ตรวจผ่านครบ ${INSPECTION_VALID_DAYS} วัน) - ต้องกลับไปตรวจรถใหม่ก่อน`;
  }
  return null;
}
