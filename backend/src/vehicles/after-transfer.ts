// หลังแจ้งย้าย: จดต่อ / ส่งคืนลูกค้าจดเอง (ผู้ใช้ 2026-12-02)
// พบรถ Lexus จดนครราชสีมาที่แจ้งย้ายแล้วส่งคืนลูกค้าไปจดเอง ค้างเงียบในคิวส่งซับและไม่ได้วางบิล - ระบบไม่มีทางจบงานแบบนี้
// กติกา (ผู้ใช้เลือกแบบ ก): รถแจ้งย้ายทุกคัน (registrationProvince ไม่ใช่กรุงเทพมหานคร) ที่ทำขั้น 2 เสร็จ ต้องเลือกที่หน้าแจ้งย้าย (แท็บ แจ้งย้ายแล้ว รอเลือก) ก่อน
// - CONTINUE = จดต่อ: เข้าคิวตรวจรถ (สมุทรปราการ) หรือคิวส่งซับ (จังหวัดอื่น) ตามเดิม
// - RETURN = ส่งคืนลูกค้าจดเอง: ข้ามขั้น 3-7 เข้าคิวส่งงาน (ใบ DL ส่งเอกสารแจ้งย้ายคืน) แล้ววางบิล
//   ใบเสร็จแจ้งย้าย (transferBillCost) + ค่าบริการแจ้งย้ายของลูกค้า (ServiceFeeRate kind TRANSFER_NOTICE, Lexus 95)
// - null = ยังไม่เลือก: ไม่เข้าคิวตรวจรถ / ส่งซับ (กันหล่นเงียบ - ต้องมีคนตัดสินใจทุกคัน)
// รถกรุงเทพฯ (ตัดบัญชี) ไม่ต้องเลือก เดินขั้น 3 ต่อเหมือนเดิม
import type { Prisma } from '../generated/prisma/client.js';

export const AFTER_TRANSFER = ['CONTINUE', 'RETURN'] as const;
export type AfterTransfer = (typeof AFTER_TRANSFER)[number];

export const RETURN_DELIVERY_DETAIL = 'ส่งคืนลูกค้าจดเอง (เอกสารแจ้งย้าย)';
// ชื่อกลุ่มในหน้า Delivery ("ใบเสร็จ" + ชื่อนี้ = ของที่ส่ง)
export const RETURN_JOB_LABEL = 'แจ้งย้าย (ส่งคืนลูกค้าจดเอง)';

export const isAfterTransfer = (raw: unknown): raw is AfterTransfer => AFTER_TRANSFER.includes(raw as AfterTransfer);

// รถคันนี้ต้องเลือกจดต่อ / ส่งคืนหลังแจ้งย้ายไหม = เป็นงานแจ้งย้าย (เงื่อนไขเดียวกับ getTransferStatus / needsTransferReceipt)
export function needsAfterTransferChoice(registrationProvince: string | null | undefined): boolean {
  return !!registrationProvince && registrationProvince !== 'กรุงเทพมหานคร';
}

// เดินขั้น 3-4 ต่อได้ไหม (ตัดบัญชี = ได้เสมอ, แจ้งย้าย = ต้องเลือกจดต่อแล้ว)
export function mayContinueAfterTransfer(v: { registrationProvince?: string | null; afterTransfer?: string | null }): boolean {
  return !needsAfterTransferChoice(v.registrationProvince) || v.afterTransfer === 'CONTINUE';
}

export const isReturnedToCustomer = (v: { afterTransfer?: string | null }) => v.afterTransfer === 'RETURN';

// where: รถที่เดินขั้น 3-4 ต่อได้ (ใช้คู่กับเงื่อนไขอื่นใน AND)
export const MAY_CONTINUE_WHERE = {
  OR: [{ registrationProvince: null }, { registrationProvince: 'กรุงเทพมหานคร' }, { afterTransfer: 'CONTINUE' }],
} satisfies Prisma.VehicleWhereInput;

// ข้อความเหตุผลที่ยังเดินต่อไม่ได้ - null = ได้
export function afterTransferBlockReason(v: { registrationProvince?: string | null; afterTransfer?: string | null }): string | null {
  if (mayContinueAfterTransfer(v)) return null;
  if (v.afterTransfer === 'RETURN') return 'รถคันนี้ส่งคืนลูกค้าจดเองแล้ว (หลังแจ้งย้าย) - ไม่ตรวจรถ / ไม่ยื่นต่อ';
  return 'ยังไม่ได้เลือกว่าจะจดต่อหรือส่งคืนลูกค้าจดเอง - เลือกที่หน้าแจ้งย้าย แท็บ "แจ้งย้ายแล้ว รอเลือก"';
}
