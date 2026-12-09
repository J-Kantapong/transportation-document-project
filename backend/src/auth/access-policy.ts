import type { UserRole } from '../generated/prisma/enums.js';

// ตารางสิทธิ์ทั้งระบบอยู่ที่นี่ที่เดียว (frontend/src/lib/auth.ts มีสำเนาฝั่งเมนู/หน้า - แก้ให้ตรงกัน)
// กติกา (ผู้ใช้ 2026-09-22):
// - ADMIN ทำได้ทุกอย่าง
// - STAFF_ENTRY ขั้น 1-3 (เพิ่มข้อมูลรถ/แจ้งย้าย/ตรวจรถ + ข้อมูลอ้างอิง ยี่ห้อ/ไฟแนนซ์/เจ้าของรถ/ยามาฮ่า) ทุกประเภทรถ
// - STAFF_CAR / STAFF_MOTO ขั้น 4-8 (ยื่นเอกสาร/ใบเสร็จ/ป้าย/เล่ม/Delivery) - ประเภทรถกรองเพิ่มใน vehicle-scope.ts
//   และอ่านข้อมูลขั้น 1-3 ได้ (read-only) ยกเว้น STAFF_MOTO บันทึกขั้น 2 แจ้งย้าย/ตัดบัญชีของจักรยานยนต์ได้ (ผู้ใช้ 2026-09-24)
// - ACCOUNTANT วางบิล + อ่านข้อมูลงานทุกขั้นได้ (ขั้น 8 อ่านได้เฉพาะรายงานส่งงาน/ใบส่งงาน ไม่ใช่คิว Delivery - ผู้ใช้ 2026-09-27)
// - DELIVERY เฉพาะ /api/delivery | CUSTOMER เฉพาะ /api/portal
// - ฐานข้อมูลลูกค้า: พนักงานทุกกลุ่มอ่านได้ เพิ่มได้เฉพาะ ADMIN
export type Access = 'PUBLIC' | 'ANY_USER' | UserRole[];

const ENTRY: UserRole[] = ['ADMIN', 'STAFF_ENTRY'];
const SUBMIT: UserRole[] = ['ADMIN', 'STAFF_CAR', 'STAFF_MOTO'];
const SUBMIT_READ: UserRole[] = [...SUBMIT, 'ACCOUNTANT'];
const ALL_STAFF_READ: UserRole[] = ['ADMIN', 'STAFF_ENTRY', 'STAFF_CAR', 'STAFF_MOTO', 'ACCOUNTANT'];

interface Rule {
  pattern: RegExp; // ทดสอบกับ path (ไม่มี query string, ตัด / ท้ายแล้ว)
  method?: 'GET' | 'POST' | 'DELETE'; // ไม่ระบุ = ทุก method
  access: Access;
}

// เรียงจากเจาะจงมากไปน้อย - ใช้กฎแรกที่ตรง
const RULES: Rule[] = [
  { pattern: /^\/api\/auth\/(login|register|qr\/redeem|qr\/request|qr\/poll)$/, access: 'PUBLIC' },
  { pattern: /^\/api\/auth(\/|$)/, access: 'ANY_USER' },
  // เลขาส่วนตัว (ผู้ใช้ 2026-10-07): webhook ของ LINE และ run (ตัวตั้งเวลา GitHub Actions) เปิดสาธารณะเพราะไม่มี token ของระบบ - ตรวจลายเซ็น/กุญแจใน SecretaryController
  // (ไม่ผ่านลายเซ็นตอบ 401 ก่อนแตะข้อมูล) · route อื่นใน /api/secretary ถ้ามีในอนาคต = ADMIN เท่านั้น
  // tax-invoice = ใบกำกับสำหรับลิงก์ปริ้นจากไลน์ (ผู้ใช้ 2026-11-16) ตรวจ token ที่ลงลายเซ็นและมีวันหมดอายุใน SecretaryController
  // mail = เมลแจ้งโอนของยามาฮ่าจากสคริปต์ใน Gmail (ผู้ใช้ 2026-11-16) ตรวจกุญแจ SECRETARY_RUN_KEY เหมือน run
  // invoice = ใบวางบิลสำหรับลิงก์ดาวน์โหลดจากไลน์ (ผู้ใช้ 2026-11-16) ตรวจ token ชนิด iv แบบเดียวกับ tax-invoice
  { pattern: /^\/api\/secretary\/(webhook|run|tax-invoice|invoice|mail)$/, access: 'PUBLIC' },
  { pattern: /^\/api\/secretary(\/|$)/, access: ['ADMIN'] },
  // บอทไลน์ลูกค้า (ผู้ใช้ 2026-10-09): webhook เปิดสาธารณะ ตรวจลายเซ็นใน CustomerLineController · route อื่น = ADMIN
  { pattern: /^\/api\/customer-line\/webhook$/, access: 'PUBLIC' },
  { pattern: /^\/api\/customer-line(\/|$)/, access: ['ADMIN'] },
  { pattern: /^\/api\/admin(\/|$)/, access: ['ADMIN'] },
  // ภาพรวมผู้บริหาร (ยอดเงินทั้งบริษัท) - ADMIN เท่านั้น บทบาทอื่นจะมีภาพรวมของตัวเองตามมาทีหลัง (ผู้ใช้ 2026-09-24)
  { pattern: /^\/api\/overview(\/|$)/, access: ['ADMIN'] },
  { pattern: /^\/api\/activity(\/|$)/, access: ['ADMIN'] },
  // งานของฉัน (ผู้ใช้ 2026-10-13): ภาพรวมงานติดขัดของบทบาทตัวเอง ไม่มีราคา - พนักงานทุกฝ่าย + ส่งของ อ่านอย่างเดียว (service กรองขั้น/ประเภทรถตามบทบาท)
  { pattern: /^\/api\/my-work$/, method: 'GET', access: [...ALL_STAFF_READ, 'DELIVERY'] },
  // ฝ่ายบุคคล / เงินเดือน (ผู้ใช้ 2026-10-05): เลขบัตร วันเกิด เงินเดือน = ADMIN เท่านั้น ทั้งอ่านและเขียน
  // (ไม่มีกฎนี้ กฎ GET ท้ายตารางจะเปิดให้พนักงานทุกกลุ่มอ่านได้)
  { pattern: /^\/api\/hr(\/|$)/, access: ['ADMIN'] },
  // ชุดส่งบัญชีประจำเดือน (ผู้ใช้ 2026-12-09): บิลซื้อ + เอกสาร + เงินเดือนในหน้าเดียว = ADMIN เท่านั้น ทั้งอ่านและเขียน
  { pattern: /^\/api\/monthly-accounting(\/|$)/, access: ['ADMIN'] },
  { pattern: /^\/api\/portal(\/|$)/, access: ['CUSTOMER'] },
  // ราคาซับจดต่างจังหวัด (ผู้ใช้ 2026-10-08): พนักงานทุกฝ่ายอ่านได้ แก้ราคา = ADMIN เท่านั้น
  { pattern: /^\/api\/supplier-rates(\/|$)/, method: 'GET', access: ALL_STAFF_READ },
  { pattern: /^\/api\/supplier-rates(\/|$)/, access: ['ADMIN'] },
  // ลงขันงานโอนรายจังหวัด (ผู้ใช้ 2026-11-18): กลุ่มยื่นเอกสาร + บัญชีอ่านได้ (ฟอร์มงานโอนใช้เติมค่าตั้งต้น) แก้อัตรา = ADMIN เท่านั้น
  { pattern: /^\/api\/transfer-contribution-rates(\/|$)/, method: 'GET', access: SUBMIT_READ },
  { pattern: /^\/api\/transfer-contribution-rates(\/|$)/, access: ['ADMIN'] },
  // วางบิล: ADMIN + ACCOUNTANT (รวมแก้บิล / ยกเลิกการรับเงิน / ปิดงาน - วางบิลนอกระบบ) แต่เปิดงานที่ปิดไว้กลับ = ADMIN เท่านั้น (ผู้ใช้ 2026-09-27)
  { pattern: /^\/api\/billing\/vehicles\/[^/]+\/reopen$/, access: ['ADMIN'] },
  { pattern: /^\/api\/billing\/other-jobs\/reopen$/, access: ['ADMIN'] },
  // ตั้งเลขเริ่มใบกำกับภาษี (= เปิดใช้ใบกำกับในระบบ) ADMIN เท่านั้น (ผู้ใช้ 2026-09-28)
  { pattern: /^\/api\/billing\/tax-invoices\/series\/set$/, access: ['ADMIN'] },
  // ตั้งเลขล่าสุดใบเสนอราคา (ต่อจากระบบเดิม) ADMIN เท่านั้น (ผู้ใช้ 2026-10-30)
  { pattern: /^\/api\/billing\/quotations\/series\/set$/, access: ['ADMIN'] },
  { pattern: /^\/api\/billing(\/|$)/, access: ['ADMIN', 'ACCOUNTANT'] },
  // แก้ / ยกเลิกใบส่งงาน (ผู้ใช้ 2026-09-26): ADMIN / STAFF_CAR / STAFF_MOTO เท่านั้น - DELIVERY อ่านใบได้แต่แก้ไม่ได้
  // ACCOUNTANT อ่านรายงานส่งงานได้ (ใบส่งงาน + ป้ายค้างส่ง) ไว้ตรวจก่อนวางบิล แต่ไม่เห็นคิว Delivery และบันทึก/แก้ไม่ได้ (ผู้ใช้ 2026-09-27)
  { pattern: /^\/api\/delivery\/(slips|plate-pending|sheet)(\/|$)/, method: 'GET', access: [...SUBMIT, 'DELIVERY', 'ACCOUNTANT'] },
  { pattern: /^\/api\/delivery\/slips(\/|$)/, access: SUBMIT },
  // บัญชีลงส่งงานที่พนักงานลืมได้จากหน้าวางบิล (ผู้ใช้ 2026-10-08 ตัวช่วยกันลืม ชั้น 2) - อ่านคิว + บันทึกส่งงานเท่านั้น ไม่แก้/ยกเลิกใบ
  { pattern: /^\/api\/delivery\/queue$/, method: 'GET', access: [...SUBMIT, 'DELIVERY', 'ACCOUNTANT'] },
  { pattern: /^\/api\/delivery$/, method: 'POST', access: [...SUBMIT, 'DELIVERY', 'ACCOUNTANT'] },
  { pattern: /^\/api\/delivery(\/|$)/, access: [...SUBMIT, 'DELIVERY'] },
  // หน้าค้นหารถ + สถานะ (ผู้ใช้ 2026-09-25): พนักงานทุกฝ่าย + บัญชี อ่านอย่างเดียว - ขอบเขตประเภทรถกรองใน service
  { pattern: /^\/api\/vehicle-search(\/|$)/, method: 'GET', access: ALL_STAFF_READ },
  // DELIVERY อ่านรายชื่อลูกค้าได้ด้วย - เป็นคนคีย์รับงานรถเก่า ต้องเลือกเจ้าของงาน (ผู้ใช้ 2026-11-18)
  { pattern: /^\/api\/customers$/, method: 'GET', access: [...ALL_STAFF_READ, 'DELIVERY'] },
  { pattern: /^\/api\/brands$/, method: 'GET', access: [...ALL_STAFF_READ, 'DELIVERY'] },
  // งานรถเก่า (หน้ารวม): คนคีย์รับงาน = ADMIN / STAFF_ENTRY / DELIVERY (ผู้ใช้ 2026-11-18) + กลุ่มยื่นเอกสารทำขั้นถัดไป · ACCOUNTANT อ่าน
  // ใครทำอะไรได้ในแต่ละ action ตรวจใน OldVehicleJobsService (รับงานใหม่ = กลุ่มรับงาน / ตรวจรถ = กลุ่มยื่นเอกสาร)
  { pattern: /^\/api\/old-vehicle-jobs(\/|$)/, method: 'GET', access: [...SUBMIT_READ, 'STAFF_ENTRY', 'DELIVERY'] },
  { pattern: /^\/api\/old-vehicle-jobs(\/|$)/, access: [...SUBMIT, 'STAFF_ENTRY', 'DELIVERY'] },
  { pattern: /^\/api\/customers(\/|$)/, access: ['ADMIN'] },
  // ลบ/กู้คืนข้อมูลรถ และรายการรถที่ถูกลบ: ADMIN เท่านั้น (ผู้ใช้ 2026-09-23) - ต้องมาก่อนกฎขั้น 1-3 ด้านล่าง
  { pattern: /^\/api\/vehicles\/deleted$/, access: ['ADMIN'] },
  { pattern: /^\/api\/vehicles\/[^/]+\/restore$/, access: ['ADMIN'] },
  { pattern: /^\/api\/vehicles\/[^/]+$/, method: 'DELETE', access: ['ADMIN'] },
  // ขั้น 4-8: ยื่นเอกสาร / ภาษี / ใบเสร็จ / ป้าย / เล่ม / คิวรับของ + งานสลับเลข (ยื่น/รับเอกสารกลับ - กลุ่มเดียวกัน, รถยนต์ = STAFF_CAR, มอเตอร์ไซค์ = STAFF_MOTO)
  { pattern: /^\/api\/(receipts|plate-photos|book-photos|tax-calculations|plate-swaps|vehicle-use-cancellations|vehicle-move-outs|vehicle-transfers|plate-copies|tax-renewals|old-vehicle-jobs)(\/|$)/, method: 'GET', access: SUBMIT_READ },
  { pattern: /^\/api\/(receipts|plate-photos|book-photos|tax-calculations|plate-swaps|vehicle-use-cancellations|vehicle-move-outs|vehicle-transfers|plate-copies|tax-renewals|old-vehicle-jobs)(\/|$)/, access: SUBMIT },
  { pattern: /^\/api\/vehicles\/(submission-queue|search|document-submission|receiving)(\/|$)/, method: 'GET', access: SUBMIT_READ },
  { pattern: /^\/api\/vehicles\/(submission-queue|search|lookup-by-chassis|document-submission|receiving)(\/|$)/, access: SUBMIT },
  // route ต่อคันของขั้น 4 เหลือแค่ GET :id/tax-calculations (:id/document-submission, :id/tax-input, :id/receiving/:step ถูกถอดแล้ว - พบ 2026-09-27)
  { pattern: /^\/api\/vehicles\/[^/]+\/tax-calculations(\/|$)/, method: 'GET', access: SUBMIT_READ },
  { pattern: /^\/api\/vehicles\/[^/]+\/tax-calculations(\/|$)/, access: SUBMIT },
  // ขั้น 2 แจ้งย้าย/ตัดบัญชี: STAFF_MOTO บันทึกได้ด้วย เฉพาะจักรยานยนต์ (ผู้ใช้ 2026-09-24) - service กรองประเภทรถอีกชั้น
  // /correct = แก้/ยกเลิกสถานะคันที่ดำเนินการแล้ว (ต้องมีเหตุผล - ผู้ใช้ 2026-09-27) สิทธิ์เดียวกัน
  { pattern: /^\/api\/vehicles\/[^/]+\/transfer-notice(\/correct)?$/, access: [...ENTRY, 'STAFF_MOTO'] },
  // หลังแจ้งย้าย จดต่อ / ส่งคืนลูกค้า (ผู้ใช้ 2026-12-02): สิทธิ์เดียวกับหน้าแจ้งย้าย - STAFF_MOTO จำกัดที่มอเตอร์ไซค์ใน after-transfer.service.ts
  { pattern: /^\/api\/vehicles\/(transfer-notice\/after-transfer|[^/]+\/after-transfer\/(undo|change))$/, method: 'GET', access: ALL_STAFF_READ },
  { pattern: /^\/api\/vehicles\/(transfer-notice\/after-transfer|[^/]+\/after-transfer\/(undo|change))$/, access: [...ENTRY, 'STAFF_MOTO'] },
  // ใบเสร็จแจ้งย้าย (ผู้ใช้ 2026-10-08): แนบ/แก้/ถอด = สิทธิ์เดียวกับการบันทึกแจ้งย้าย - อ่านไฟล์ได้ทุกฝ่าย (กฎ GET ด้านล่าง)
  { pattern: /^\/api\/transfer-notice-receipts(\/|$)/, method: 'GET', access: ALL_STAFF_READ },
  { pattern: /^\/api\/transfer-notice-receipts(\/|$)/, access: [...ENTRY, 'STAFF_MOTO'] },
  // ขั้น 1-3 + ข้อมูลอ้างอิง: ทุกกลุ่มอ่านได้ เขียนได้เฉพาะ STAFF_ENTRY
  { pattern: /^\/api(\/|$)/, method: 'GET', access: ALL_STAFF_READ },
  { pattern: /^\/api(\/|$)/, access: ENTRY },
];

function matches(rule: Rule, path: string, method: string): boolean {
  if (rule.method && rule.method !== method) return false;
  return rule.pattern.test(path);
}

// Express จับ route แบบไม่สนตัวพิมพ์ (/API/admin/users ไปถึง controller เดียวกับ /api/admin/users) แต่กฎด้านบนเป็นตัวเล็ก
// จึงต้องทำ path ให้เป็นรูปเดียวกันก่อนเทียบ ไม่งั้นพิมพ์ URL ตัวใหญ่แล้วข้ามการเข้าสู่ระบบ/ตรวจสิทธิ์ได้ (พบ 2026-09-27)
export function normalizePath(raw: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return path.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
}

export function accessFor(rawPath: string, method: string): Access {
  const path = normalizePath(rawPath);
  if (path === null) return ['ADMIN'];
  const rule = RULES.find((r) => matches(r, path, method.toUpperCase()));
  if (rule) return rule.access;
  // นอก /api มีแค่ health check ที่ "/" ที่เปิดสาธารณะ - path อื่นที่ไม่มีกฎรองรับให้ ADMIN เท่านั้น (ปิดไว้ก่อนเสมอ)
  return path === '/' ? 'PUBLIC' : ['ADMIN'];
}

export function isAllowed(access: Access, roles: UserRole[] | null): boolean {
  if (access === 'PUBLIC') return true;
  if (!roles) return false;
  if (access === 'ANY_USER') return true;
  return roles.some((r) => access.includes(r));
}
