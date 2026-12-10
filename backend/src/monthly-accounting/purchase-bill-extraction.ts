import { z } from 'zod';
import { SELLER_PROFILE } from '../billing/seller-profile.js';
import { normalizeReceiptDate } from '../receipts/receipt-extraction.js';

// บิลซื้อ / ใบกำกับภาษีซื้อ (ผู้ใช้ 2026-12-09): ช่องที่ AI อ่าน + การตรวจแบบตายตัว (ไม่ใช้ AI) ที่หน้าเว็บใช้ระบายสีแถว
// ช่องเดียวกันนี้ใช้ทั้งผลจาก AI และที่คนกรอกเอง (PurchaseBill.*)
export const PURCHASE_BILL_FIELDS = [
  'sellerName',
  'sellerTaxId',
  'sellerBranch',
  'billNo',
  'billDate',
  'baseAmount',
  'vatAmount',
  'totalAmount',
  'buyerName',
  'buyerTaxId',
] as const;
export type PurchaseBillField = (typeof PURCHASE_BILL_FIELDS)[number];

export const PurchaseBillReadingSchema = z.object({
  // TAX_INVOICE (ใบกำกับภาษี / ใบกำกับภาษี/ใบเสร็จรับเงิน) | RECEIPT (ใบเสร็จไม่มี VAT) | INVOICE (ใบแจ้งหนี้/ใบวางบิล) | OTHER
  documentType: z.string(),
  sellerName: z.string().nullable(),
  sellerTaxId: z.string().nullable(),
  sellerBranch: z.string().nullable(),
  billNo: z.string().nullable(),
  billDate: z.string().nullable(), // ค.ศ. YYYY-MM-DD
  baseAmount: z.number().nullable(),
  vatAmount: z.number().nullable(),
  totalAmount: z.number().nullable(),
  buyerName: z.string().nullable(),
  buyerTaxId: z.string().nullable(),
  // 50 ทวิ เท่านั้น: ภาษีที่หักรวม (เอกสารอื่น = null)
  whtAmount: z.number().nullable(),
  // รับเป็นข้อความอิสระแล้วกรองทีหลัง (บทเรียนจากใบเสร็จขนส่ง: enum ที่ AI ตอบไม่ตรงทำให้ผลทั้งใบหาย)
  uncertainFields: z.array(z.string()),
});
export type PurchaseBillReading = z.infer<typeof PurchaseBillReadingSchema>;

export const PURCHASE_BILL_PROMPT = `คุณอ่านเอกสารการซื้อของบริษัทไทย (ใบกำกับภาษี, ใบเสร็จรับเงิน, ใบแจ้งหนี้) จากรูปหรือ PDF แล้วตอบเป็น JSON ตาม schema

ความหมายของแต่ละช่อง:
- documentType: "TAX_INVOICE" ถ้าเอกสารเขียนว่าเป็นใบกำกับภาษี (รวม "ใบกำกับภาษี/ใบเสร็จรับเงิน", "ใบกำกับภาษีอย่างย่อ" ให้ตอบ "ABBREVIATED"), "RECEIPT" ใบเสร็จที่ไม่ใช่ใบกำกับภาษี, "INVOICE" ใบแจ้งหนี้/ใบวางบิล/ใบแจ้งค่าบริการ, "WHT_CERTIFICATE" หนังสือรับรองการหักภาษี ณ ที่จ่าย (50 ทวิ), "OTHER" อย่างอื่น
- sellerName: ชื่อผู้ขาย/ผู้ให้บริการ (ผู้ออกเอกสาร) ตามที่พิมพ์ เช่น "บริษัท แอดวานซ์ ไวร์เลส เน็ทเวอร์ค จำกัด"
- sellerTaxId: เลขประจำตัวผู้เสียภาษีของผู้ขาย 13 หลัก ตอบเป็นตัวเลขล้วน
- sellerBranch: สาขาของผู้ขาย เช่น "สำนักงานใหญ่" หรือ "สาขาที่ 00012" (ไม่มีระบุ = null)
- billNo: เลขที่เอกสาร/เลขที่ใบกำกับภาษี (ไม่ใช่เลขลูกค้า เลขสัญญา หรือเลขอ้างอิงการชำระ)
- billDate: วันที่ในเอกสาร แปลงเป็น ค.ศ. รูปแบบ YYYY-MM-DD (เอกสารไทยมักเป็น พ.ศ. ให้ลบ 543)
- baseAmount: มูลค่าสินค้า/บริการก่อนภาษีมูลค่าเพิ่ม (ยอดที่คิด VAT)
- vatAmount: ภาษีมูลค่าเพิ่ม (ไม่มี VAT = 0)
- totalAmount: ยอดรวมทั้งสิ้นตามเอกสาร (รวม VAT) ไม่หักภาษี ณ ที่จ่าย
- buyerName: ชื่อผู้ซื้อ/ลูกค้าที่พิมพ์ในเอกสาร
- buyerTaxId: เลขประจำตัวผู้เสียภาษีของผู้ซื้อ ตัวเลขล้วน (ไม่มี = null)
- whtAmount: เฉพาะ 50 ทวิ = ภาษีที่หักและนำส่งรวม (เอกสารอื่นตอบ null)
- uncertainFields: ชื่อช่องที่อ่านไม่ชัดหรือไม่มั่นใจ (ใช้ชื่อช่องตามข้างบน)

กติกา:
- ช่องที่ไม่มีในเอกสารให้ตอบ null อย่าเดา
- ถ้าเป็น 50 ทวิ: sellerName/sellerTaxId = ผู้มีหน้าที่หักภาษี ณ ที่จ่าย (ผู้จ่ายเงิน), buyerName/buyerTaxId = ผู้ถูกหักภาษี, billNo = เลขที่ของหนังสือรับรอง (ไม่ใช่ลำดับที่ในแบบ ภ.ง.ด. หรือ REF), billDate = วันที่จ่ายเงิน (ไม่มีใช้วันที่ออกหนังสือ), baseAmount = totalAmount = จำนวนเงินที่จ่ายรวม, vatAmount = null, whtAmount = ภาษีที่หักรวม
- จำนวนเงินเป็นตัวเลข ไม่มีจุลภาค
- ถ้ามีหลายหน้า ใช้ยอดรวมของทั้งเอกสาร
- ถ้าเอกสารมีทั้งราคารวม VAT และแยก VAT ให้ baseAmount = ยอดก่อน VAT จริง (ถ้าเอกสารบอกแค่ราคารวม VAT 7% ให้คำนวณ base = total / 1.07 แล้วใส่ "baseAmount" ใน uncertainFields)`;

const UNCERTAIN_ALIASES: Record<string, PurchaseBillField> = {
  seller: 'sellerName',
  vendor: 'sellerName',
  sellertax: 'sellerTaxId',
  branch: 'sellerBranch',
  invoiceno: 'billNo',
  documentno: 'billNo',
  number: 'billNo',
  date: 'billDate',
  invoicedate: 'billDate',
  base: 'baseAmount',
  subtotal: 'baseAmount',
  vat: 'vatAmount',
  tax: 'vatAmount',
  total: 'totalAmount',
  grandtotal: 'totalAmount',
  buyer: 'buyerName',
  customer: 'buyerName',
  buyertax: 'buyerTaxId',
};

export function normalizePurchaseUncertain(raw: string[]): PurchaseBillField[] {
  const out = new Set<PurchaseBillField>();
  for (const r of raw) {
    const exact = PURCHASE_BILL_FIELDS.find((f) => f.toLowerCase() === r.trim().toLowerCase());
    const key = r.toLowerCase().replace(/[^a-z]/g, '');
    const alias = exact ?? UNCERTAIN_ALIASES[key];
    if (alias) out.add(alias);
  }
  return [...out];
}

export const digitsOnly = (raw: string | null | undefined): string | null => {
  const d = (raw ?? '').replace(/\D/g, '');
  return d || null;
};

export const cleanText = (raw: string | null | undefined): string | null => {
  const t = (raw ?? '').replace(/\s+/g, ' ').trim();
  return t || null;
};

const money = (n: number | null): number | null => (n === null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);

// ค่าที่จะเขียนลง PurchaseBill จากผลของ AI (ทุกช่อง - ผู้เรียกข้ามช่องที่คนแก้แล้วเอง)
export function readingToFields(r: PurchaseBillReading) {
  const billDate = normalizeReceiptDate(r.billDate);
  return {
    sellerName: cleanText(r.sellerName),
    sellerTaxId: digitsOnly(r.sellerTaxId),
    sellerBranch: cleanText(r.sellerBranch),
    billNo: cleanText(r.billNo),
    billDate: billDate ? new Date(`${billDate}T00:00:00.000Z`) : null,
    baseAmount: money(r.baseAmount),
    vatAmount: money(r.vatAmount),
    totalAmount: money(r.totalAmount),
    buyerName: cleanText(r.buyerName),
    buyerTaxId: digitsOnly(r.buyerTaxId),
  };
}

// เลขผู้เสียภาษี 13 หลัก: หลักสุดท้าย = (11 - (ผลรวม d[i] * (13 - i), i = 0..11) mod 11) mod 10
export function isValidThaiTaxId(raw: string | null): boolean {
  const d = digitsOnly(raw);
  if (!d || d.length !== 13) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(d[i]) * (13 - i);
  return (11 - (sum % 11)) % 10 === Number(d[12]);
}

// ---------- การตรวจ ----------

export type CheckLevel = 'error' | 'warn' | 'info';
export interface BillIssue {
  code: string;
  level: CheckLevel;
  text: string;
}
export interface BillChecks {
  // error = แดง (ใช้เป็นภาษีซื้อไม่ได้ / ซ้ำ) · warn = เหลือง (ต้องตรวจ) · ok = เขียว
  level: 'error' | 'warn' | 'ok';
  issues: BillIssue[];
  // นับเข้ารายงานภาษีซื้อ (ชื่อบริษัทถูก มี VAT ไม่ซ้ำ ไม่เกิน 6 เดือน)
  inPurchaseTax: boolean;
}

export interface BillForCheck {
  id: string;
  month: string; // YYYY-MM ที่จะส่ง
  sellerName: string | null;
  sellerTaxId: string | null;
  billNo: string | null;
  billDate: string | null; // YYYY-MM-DD
  baseAmount: number | null;
  vatAmount: number | null;
  totalAmount: number | null;
  buyerName: string | null;
  buyerTaxId: string | null;
  readStatus: string;
  readError: string | null;
  uncertainFields: PurchaseBillField[]; // ที่ AI ไม่มั่นใจและคนยังไม่ได้แก้
}

const COMPANY_NAME_KEYS = ['เทรดอินเตอร์', 'เทรด อินเตอร์', 'tradeinter', 'trade inter'];

export function isCompanyName(name: string | null): boolean {
  const n = (name ?? '').toLowerCase();
  return COMPANY_NAME_KEYS.some((k) => n.includes(k));
}

const monthIndex = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;

const LABEL: Record<PurchaseBillField, string> = {
  sellerName: 'ชื่อผู้ขาย',
  sellerTaxId: 'เลขผู้เสียภาษีผู้ขาย',
  sellerBranch: 'สาขา',
  billNo: 'เลขที่',
  billDate: 'วันที่',
  baseAmount: 'ยอดก่อน VAT',
  vatAmount: 'VAT',
  totalAmount: 'ยอดรวม',
  buyerName: 'ชื่อผู้ซื้อ',
  buyerTaxId: 'เลขผู้เสียภาษีผู้ซื้อ',
};
export const purchaseFieldLabel = (f: PurchaseBillField) => LABEL[f];

// duplicates = บิลอื่นที่ยังไม่ยกเลิก ผู้ขายเดียวกัน (เลขผู้เสียภาษี หรือชื่อถ้าไม่มีเลข) + เลขที่เดียวกัน
export function checkPurchaseBill(b: BillForCheck, duplicates: Array<{ id: string; month: string }>, companyTaxId = SELLER_PROFILE.taxId): BillChecks {
  const issues: BillIssue[] = [];
  const add = (code: string, level: CheckLevel, text: string) => issues.push({ code, level, text });

  if (b.readStatus === 'PENDING') add('reading', 'info', 'กำลังอ่านบิล');
  // ยังไม่มีข้อมูลสักช่อง (AI อ่านไม่ได้ / ไม่มี AI): บอกให้กรอก ไม่ตัดสินว่าผิด · กรอกแล้ว = ไม่ต้องบอกว่า AI อ่านไม่ได้อีก
  const empty = [b.sellerName, b.sellerTaxId, b.billNo, b.billDate, b.baseAmount, b.vatAmount, b.totalAmount, b.buyerName, b.buyerTaxId].every((v) => v === null || v === '');
  if (b.readStatus === 'FAILED' && empty) add('read-failed', 'warn', `อ่านบิลไม่ได้${b.readError ? ` (${b.readError})` : ''} - กรอกเอง`);
  if (empty && b.readStatus !== 'PENDING') {
    add('empty', 'warn', 'ยังไม่มีข้อมูลบิล - กด "แก้" แล้วกรอก');
    return { level: 'warn', issues, inPurchaseTax: false };
  }

  // ผู้ซื้อต้องเป็นบริษัท (ผู้ใช้ 2026-12-09): เลขผู้เสียภาษีตรง = ถูก · ไม่มีเลขแต่ชื่อตรง = เหลือง · อย่างอื่น = แดง
  let buyerOk = false;
  const buyerTax = digitsOnly(b.buyerTaxId);
  if (b.readStatus !== 'PENDING') {
    if (buyerTax === companyTaxId) {
      buyerOk = true;
      if (b.buyerName && !isCompanyName(b.buyerName)) add('buyer-name', 'warn', `เลขผู้เสียภาษีตรง แต่ชื่อในบิลเป็น "${b.buyerName}"`);
    } else if (!buyerTax && isCompanyName(b.buyerName)) {
      buyerOk = true;
      add('buyer-taxid-missing', 'warn', 'บิลไม่มีเลขผู้เสียภาษีของบริษัท - ขอใบกำกับเต็มรูปจากร้าน');
    } else if (!buyerTax && !b.buyerName) {
      add('buyer-missing', 'error', 'บิลไม่มีชื่อผู้ซื้อ - ลงภาษีซื้อไม่ได้');
    } else {
      add('buyer-not-company', 'error', `ผู้ซื้อไม่ใช่บริษัทเรา (${b.buyerName ?? buyerTax}) - ลงภาษีซื้อไม่ได้`);
    }
  }

  const hasVat = (b.vatAmount ?? 0) > 0;
  if (b.readStatus !== 'PENDING') {
    if (!hasVat) add('no-vat', 'info', 'บิลนี้ไม่มี VAT - ไม่ลงภาษีซื้อ');
    const missing = (['sellerName', 'sellerTaxId', 'billNo', 'billDate', 'baseAmount', 'totalAmount'] as const).filter((f) => b[f] === null || b[f] === '');
    if (missing.length) add('missing', 'warn', `ยังไม่มี ${missing.map((f) => LABEL[f]).join(', ')}`);
    if (b.sellerTaxId && !isValidThaiTaxId(b.sellerTaxId)) add('seller-taxid', 'warn', `เลขผู้เสียภาษีผู้ขาย ${b.sellerTaxId} ไม่ถูกต้อง - ดูในบิลอีกที`);
    if (hasVat && b.baseAmount !== null && Math.abs(b.baseAmount * 0.07 - (b.vatAmount ?? 0)) > 1) {
      add('vat-rate', 'warn', `VAT ไม่ใช่ 7% (ควรเป็น ${(b.baseAmount * 0.07).toFixed(2)})`);
    }
    if (b.baseAmount !== null && b.totalAmount !== null && Math.abs(b.baseAmount + (b.vatAmount ?? 0) - b.totalAmount) > 0.05) {
      add('total', 'warn', `ก่อน VAT + VAT ไม่เท่ายอดรวม ${b.totalAmount.toFixed(2)}`);
    }
    if (b.uncertainFields.length) add('uncertain', 'warn', `ดูช่องนี้อีกที: ${b.uncertainFields.map((f) => LABEL[f]).join(', ')}`);
  }

  // ภาษีซื้อใช้ได้ในเดือนของบิล หรือภายใน 6 เดือนถัดไป
  let tooOld = false;
  if (b.billDate) {
    const diff = monthIndex(b.month) - monthIndex(b.billDate.slice(0, 7));
    if (diff < 0) add('future', 'warn', `บิลลงวันที่เดือน ${b.billDate.slice(0, 7)} - ย้ายไปเดือนนั้น`);
    else if (diff > 6) {
      tooOld = true;
      add('too-old', 'error', 'บิลเก่าเกิน 6 เดือน - ลงภาษีซื้อไม่ได้แล้ว');
    } else if (diff > 0) add('earlier-month', 'info', `บิลของเดือน ${b.billDate.slice(0, 7)} (ยังลงภาษีซื้อได้)`);
  }

  if (duplicates.length) add('duplicate', 'error', `บิลซ้ำ - เลขนี้ของร้านนี้มีแล้ว เดือน ${[...new Set(duplicates.map((d) => d.month))].join(', ')}`);

  const level = issues.some((i) => i.level === 'error') ? 'error' : issues.some((i) => i.level === 'warn') ? 'warn' : 'ok';
  return { level, issues, inPurchaseTax: hasVat && buyerOk && !duplicates.length && !tooOld && b.readStatus !== 'PENDING' };
}
