import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { diffChanges, requireRemark, writeAudit, type AuditChanges } from '../audit/audit-log.js';
import { currentUser } from '../auth/request-context.js';
import {
  computeDocumentFees,
  isMotorcycle,
  isSwapPlateOption,
  requestsPlateNumber,
  type DocumentFeeRuleSet,
  type NewPlateOption,
  type PlateNumberOption,
} from '../document-submission/document-fee-calculator.js';
import type { Prisma } from '../generated/prisma/client.js';
import { bangkokToday } from '../overview/overview-calculator.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isReturnedToCustomer } from '../vehicles/after-transfer.js';
import { PROVINCES } from '../vehicles/vehicle-reference-data.js';
import { motorcycleCcMismatch } from '../vehicles/vehicle-validation.js';
import { receiptCcMismatch, receiptCcOf } from '../receipts/receipt-cc.js';
import { expectedPaymentDate, isPayWeekday, PAY_WEEKS_AFTER_MAX, type PaySchedule } from './payment-schedule.js';
import { ACCOUNT_LABEL, accountOn, isBillingAccount, type AccountPeriod } from './billing-account.js';
import {
  computeInvoiceTotals,
  isOutOfProvince,
  ITEM_KINDS,
  nextInvoiceNo,
  provinceRateRow,
  rateAmountExVat,
  RATE_KINDS,
  round2,
  serviceFeeFromRate,
  suggestAddOns,
  suggestRate,
  type BillingTerms,
  type ItemKind,
  type RateRow,
} from './billing-calculator.js';
import {
  feeOf,
  isJobType,
  JOB_LABEL,
  JOB_RATE_VEHICLE_CLASSES,
  JOB_TABLE,
  jobItems,
  matchJobRate,
  TRANSFER_VARIANTS,
  type BillableJob,
  type JobItem,
  type JobPick,
  type JobRateRow,
  suggestedJobServiceFee,
  type JobSnapshot,
  type JobType,
} from './other-jobs.js';
import { dutyAmountOf, type FeeItem } from '../plate-swap/plate-swap-fee.js';

// พื้นที่ทำงานบัญชี: วางบิลในนามบริษัท - รถเข้าคิวเมื่อพนักงานบันทึกส่งงานแล้ว (Vehicle.deliveredDate) และยังไม่อยู่ในบิลที่ยังใช้อยู่
// (บิลที่ VOID ไม่นับ - รถกลับเข้าคิว) เลขที่บิลพิมพ์เอง เพราะช่วงแรกยังรันเลขร่วมกับ Google Sheet ของงานประเภทอื่น
// รถที่ "ปิดงาน - วางบิลนอกระบบ" (Vehicle.billingClosedAt, ผู้ใช้ 2026-09-27) ไม่อยู่ในคิวและลงบิลในระบบไม่ได้จนกว่า ADMIN เปิดกลับ

const NOT_VOID = { invoice: { status: { not: 'VOID' } } } as const;
const VEHICLE_KINDS = ['CAR', 'MOTO', 'ANY'];

// รายการบิลส่งประวัติ (รับเงินแล้ว / ยกเลิก) ทีละ 200 ใบ - บิลรอรับเงินส่งครบทุกใบเสมอ
const INVOICE_HISTORY_PAGE = 200;
// รายการรถที่ปิดงาน (วางบิลนอกระบบ) ใหม่สุดทีละ 100 คัน
const CLOSED_PAGE = 100;

const bad = (error: string) => new BadRequestException({ error });
const conflict = (error: string) => new ConflictException({ error });
const iso = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;
const num = (d: unknown) => (d === null || d === undefined ? null : Number(d));

// ค่าตรวจรถ (ส่งตรวจนอก) ตั้งแต่เท่านี้ขึ้นไป ลูกค้า (เช่น SPI) จ่ายแยก ไม่ใช่ต้นทุนของเรา (ผู้ใช้ 2026-10-07 / ยืนยันใช้กับหน้าวางบิล 2026-10-14)
// หน้าวางบิลเสนอให้เพิ่มเป็นบรรทัดค่าธรรมเนียมในบิล (ไม่มี VAT ไม่หัก ณ ที่จ่าย) เพื่อไม่ให้ตกหล่น - ไม่ได้บวกเองอัตโนมัติ
export const INSPECTION_SEPARATE_FROM = 1000;
const inspectionSeparateOf = (cost: unknown): number | null => {
  const n = num(cost);
  return n !== null && n >= INSPECTION_SEPARATE_FROM ? n : null;
};
const dmy = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const nameOf = (u: { name: string; displayName: string | null } | null) => (u ? u.displayName || u.name : null);
const plateOf = (v: { plateCategory: string | null; plateNumber: string | null }) => (v.plateCategory && v.plateNumber ? `${v.plateCategory} ${v.plateNumber}` : '');

type Extra = { label: string; amount: number };
// งานสลับเลขที่ติดมากับรถคันหนึ่งในคิววางบิล (ผู้ใช้ 2026-09-28)
type PlateSwapBillingRow = {
  id: string;
  oldChassis: string;
  oldPlateText: string;
  oldBrand: string;
  oldOwnerName: string;
  oldEngine: string;
  newPlateText: string; // ทะเบียนใหม่ที่รถเก่าได้รับ (ว่าง = ยังไม่ทราบ)
  receiptNo: string | null;
  receiptImageIds: string[];
  receiptAmount: number | null; // ว่าง = ยังไม่ได้กรอกยอดใบเสร็จ -> หน้าวางบิลไม่ให้ติ๊ก
  receiptEstimate: number | null;
};

type LineAmounts = {
  receiptAmount: number;
  serviceFee: number;
  serviceLabel: string | null;
  deduction: number;
  deductionNote: string | null;
  // งานสลับเลขของรถคันนี้ (ผู้ใช้ 2026-09-28) - ทั้งคู่มีหรือไม่มีพร้อมกันเสมอ
  plateSwapId: string | null;
  swapReceiptAmount: number | null;
  // ไม่เก็บใบเสร็จรถเก่าในบิลนี้ (ผู้ใช้ 2026-11-30) - ตั้งได้ที่หน้าแก้บิลเท่านั้น (swapExclusions)
  swapExcludedAmount: number | null;
  swapExcludedReason: string | null;
  // ส่วนของรถคันนี้ในใบเสร็จแจ้งย้าย (ขั้น 2, ผู้ใช้ 2026-10-08) - ระบบอ่านจาก Vehicle.transferBillCost ตอนออกบิลเอง หน้าจอส่งมาไม่ได้
  // รวมอยู่ในยอดค่าธรรมเนียมของบิล (computeInvoiceTotals) เก็บแยกจาก receiptAmount เพื่อให้ย้อนตรวจได้ · แก้ที่หน้าแก้บิลไม่ได้
  transferReceiptAmount: number | null;
};
const LINE_FIELDS = ['receiptAmount', 'serviceFee', 'serviceLabel', 'deduction', 'deductionNote'] as const;
const SWAP_FIELDS = ['swapReceiptAmount', 'swapExcludedAmount', 'swapExcludedReason'] as const;

// ข้อมูลรถที่บิลเก็บไว้ (snapshot) - ใช้ทั้งตอนออกบิลและตอน "ใช้ข้อมูลรถล่าสุด" ในหน้าแก้บิล (ผู้ใช้ 2026-09-27, F53a)
type LineSnapshot = { chassis: string; brandName: string; body: string | null; plateText: string; receiptNo: string | null; deliveredDate: Date | null };
const SNAPSHOT_FIELDS = ['chassis', 'brandName', 'body', 'plateText', 'receiptNo', 'deliveredDate'] as const;
type SnapshotSource = {
  chassis: string;
  body: string | null;
  plateCategory: string | null;
  plateNumber: string | null;
  deliveredDate: Date | null;
  brand: { name: string };
  documentSubmissions: Array<{ receiptNo: string | null }>; // การยื่นครั้งล่าสุด (QUEUE_VEHICLE_INCLUDE)
};
const lineSnapshotOf = (v: SnapshotSource): LineSnapshot => ({
  chassis: v.chassis,
  brandName: v.brand.name,
  body: v.body,
  plateText: plateOf(v),
  receiptNo: v.documentSubmissions[0]?.receiptNo ?? null,
  deliveredDate: v.deliveredDate,
});
const TOTAL_FIELDS = ['vatRate', 'whtRate', 'feeTotal', 'serviceTotal', 'goodsTotal', 'vatAmount', 'whtAmount', 'netTotal'] as const;

// เลขที่บิลเดียวกันจาก 2 หน้าจอพร้อมกัน ผ่านการตรวจล่วงหน้าทั้งคู่ -> unique index ของ invoiceNo กันไว้อีกชั้น (Prisma P2002)
export function isInvoiceNoConflict(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || (err as { code?: unknown }).code !== 'P2002') return false;
  // ชื่อคอลัมน์อยู่ใน meta.target หรือใน meta.driverAdapterError (แล้วแต่ adapter) - ไม่รู้คอลัมน์ = ถือว่าเป็นของ invoiceNo (unique เดียวของบิล)
  const meta = (err as { meta?: unknown }).meta;
  return meta === undefined || JSON.stringify(meta).includes('invoiceNo');
}

export function parseIsoDate(raw: unknown, label: string): Date {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || !Number.isFinite(Date.parse(raw))) {
    throw bad(`${label}ต้องเป็น ค.ศ. YYYY-MM-DD ที่ถูกต้อง`);
  }
  return new Date(`${raw}T00:00:00.000Z`);
}

export function parseMoney(raw: unknown, label: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 99_999_999) throw bad(`${label}ต้องเป็นจำนวนเงินตั้งแต่ 0 ขึ้นไป`);
  return round2(raw);
}

export function parsePercent(raw: unknown, label: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 100) throw bad(`${label}ต้องอยู่ระหว่าง 0 ถึง 100`);
  return round2(raw);
}

export function optionalText(raw: unknown, label: string): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw bad(`${label}ต้องเป็นข้อความ`);
  return raw.trim() || null;
}

// ยอดรายคันของบิล (ใช้ทั้งออกบิลและแก้บิล) - serviceFee = ค่าดำเนินการหลังหัก deduction แล้ว / ไม่มียอดหัก = ไม่เก็บเหตุผลที่หัก
function parseLineAmounts(l: Record<string, unknown>): LineAmounts {
  const deduction = l.deduction === undefined || l.deduction === null ? 0 : parseMoney(l.deduction, 'ยอดหัก');
  // ค่าใบเสร็จกรมฯ ของรถเก่าในงานสลับเลข - ต้องมาคู่กับ id ของงานเสมอ เพื่อให้ย้อนตรวจได้ว่ายอดนี้มาจากงานไหน
  const plateSwapId = optionalText(l.plateSwapId, 'งานสลับเลข');
  const swapReceiptAmount = l.swapReceiptAmount === undefined || l.swapReceiptAmount === null ? null : parseMoney(l.swapReceiptAmount, 'ค่าใบเสร็จงานสลับเลข');
  if (!plateSwapId !== (swapReceiptAmount === null)) throw bad('ค่าใบเสร็จของงานสลับเลขต้องมาคู่กับงานสลับเลข');
  return {
    receiptAmount: parseMoney(l.receiptAmount, 'ค่าใบเสร็จ'),
    serviceFee: parseMoney(l.serviceFee, 'ค่าดำเนินการ'),
    serviceLabel: optionalText(l.serviceLabel, 'หมายเหตุรายการ'),
    deduction,
    deductionNote: deduction > 0 ? optionalText(l.deductionNote, 'เหตุผลที่หัก') : null,
    plateSwapId,
    swapReceiptAmount,
    swapExcludedAmount: null,
    swapExcludedReason: null,
    transferReceiptAmount: null, // createInvoice ใส่จากข้อมูลรถใต้ล็อก / updateInvoice คงค่าเดิมของบรรทัด
  };
}

// lineId -> เหตุผลที่ไม่เก็บใบเสร็จรถเก่าในบิลนี้ (null = กลับมาเก็บ) - เหตุผลบังคับเพราะพิมพ์ในใบแนบ
function parseSwapExclusions(raw: unknown): Map<string, string | null> {
  if (raw === undefined) return new Map();
  if (!Array.isArray(raw)) throw bad('swapExclusions ต้องเป็นรายการ');
  const out = new Map<string, string | null>();
  for (const x of raw as Array<Record<string, unknown>>) {
    if (typeof x?.lineId !== 'string') throw bad('รายการรถไม่ถูกต้อง');
    if (out.has(x.lineId)) throw bad('มีรถซ้ำในรายการที่แก้');
    const reason = x.reason === null ? null : optionalText(x.reason, 'เหตุผลที่ไม่เก็บใบเสร็จรถเก่า');
    if (x.reason !== null && !reason) throw bad('ต้องใส่เหตุผลที่ไม่เก็บใบเสร็จรถเก่า');
    if (reason && reason.length > 200) throw bad('เหตุผลที่ไม่เก็บใบเสร็จรถเก่ายาวเกิน 200 ตัวอักษร');
    out.set(x.lineId, reason);
  }
  return out;
}

function parseExtras(raw: unknown): Extra[] {
  return (Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []).map((e) => {
    const label = optionalText(e?.label, 'ชื่อค่าใช้จ่ายอื่นๆ');
    if (!label) throw bad('ค่าใช้จ่ายอื่นๆ ต้องมีชื่อรายการ');
    return { label, amount: parseMoney(e.amount, `จำนวนเงินของ "${label}"`) };
  });
}

// บรรทัดกำหนดเอง (ผู้ใช้ 2026-09-29) - amount = quantity x unitPrice คำนวณฝั่ง server เสมอ
// cost = ต้นทุนต่อหน่วย, FEE ไม่เก็บ (= ยอดเสมอ กำไร 0)
export type Item = { kind: ItemKind; description: string; quantity: number; unitPrice: number; amount: number; cost: number | null; sortOrder: number };
const MAX_ITEMS = 200;
const MAX_QUANTITY = 100_000;

export function parseItems(raw: unknown): Item[] {
  if (!Array.isArray(raw)) throw bad('items ต้องเป็นรายการ');
  if (raw.length > MAX_ITEMS) throw bad(`บิลหนึ่งใบมีบรรทัดได้ไม่เกิน ${MAX_ITEMS} บรรทัด`);
  return (raw as Array<Record<string, unknown>>).map((it, i) => {
    const row = `บรรทัดที่ ${i + 1}: `;
    if (!(ITEM_KINDS as readonly unknown[]).includes(it?.kind)) throw bad(`${row}ประเภทต้องเป็นค่าธรรมเนียม ค่าบริการ หรือขายสินค้า`);
    const kind = it.kind as ItemKind;
    const description = optionalText(it.description, `${row}รายละเอียด`);
    if (!description) throw bad(`${row}ต้องใส่รายละเอียดที่จะพิมพ์บนบิล`);
    if (description.length > 300) throw bad(`${row}รายละเอียดยาวเกิน 300 ตัวอักษร`);
    const quantity = it.quantity;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw bad(`${row}จำนวนต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป`);
    }
    const unitPrice = parseMoney(it.unitPrice, `${row}ราคาต่อหน่วย`);
    if (unitPrice <= 0) throw bad(`${row}ราคาต่อหน่วยต้องมากกว่า 0`);
    const cost = kind === 'FEE' || it.cost === null || it.cost === undefined || it.cost === '' ? null : parseMoney(it.cost, `${row}ต้นทุนต่อหน่วย`);
    return { kind, description, quantity, unitPrice, amount: round2(quantity * unitPrice), cost, sortOrder: i };
  });
}

type ItemDbRow = {
  kind: string;
  description: string;
  quantity: number;
  unitPrice: unknown;
  amount: unknown;
  cost: unknown;
  sortOrder: number;
  sourceType?: string | null;
  sourceId?: string | null;
  sourceSnapshot?: unknown;
};
const itemsOf = (rows: ItemDbRow[]): Item[] =>
  [...rows]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((r) => ({
      kind: r.kind as ItemKind,
      description: r.description,
      quantity: r.quantity,
      unitPrice: Number(r.unitPrice),
      amount: Number(r.amount),
      cost: num(r.cost),
      sortOrder: r.sortOrder,
    }));

// taxInvoices = ใบกำกับภาษีในระบบที่ยังใช้อยู่ (ผู้ใช้ 2026-09-28) - มีได้ใบเดียวต่อบิล
// lines.vehicle.documentSubmissions = ใบยื่นล่าสุดของรถแต่ละคัน - ใบแนบเรียงตามใบยื่นก่อนทะเบียน (ผู้ใช้ 2026-10-02)
const INVOICE_INCLUDE = {
  lines: {
    include: {
      // รถเก่าของงานสลับเลข - ใบแนบพิมพ์หมายเหตุ "จดพร้อมสลับเลข" (ผู้ใช้ 2026-10-14)
      plateSwap: { select: { oldChassis: true, oldPlateCategory: true, oldPlateNumber: true, oldBrand: true, oldOwnerName: true, receiptNo: true } },
      vehicle: {
        select: { documentSubmissions: { orderBy: { createdAt: 'desc' as const }, take: 1, select: { submitDate: true, urgent: true, createdAt: true } } },
      },
    },
  },
  items: true,
  taxInvoices: { where: { status: 'ISSUED' }, select: { id: true, taxInvoiceNo: true, issueDate: true, beforePayment: true } } } as const;

// วันครบกำหนดชำระ (= วันที่คาดว่าจะได้รับเงิน) ณ วันออกบิล: รอบวันในสัปดาห์ของลูกค้า (ผู้ใช้ 2026-10-31, SPI = พฤหัสสัปดาห์ถัดไป)
// ไม่ได้ตั้งรอบวัน = วันออกบิล + เครดิตเทอม (ผู้ใช้ 2026-09-28) · ไม่ได้ตั้งทั้งคู่ = ไม่มีวันครบกำหนด - กฎอยู่ใน payment-schedule.ts
const addDays = (d: Date, days: number) => new Date(d.getTime() + days * 86_400_000);
const dueDateOf = (issueDate: Date, customer: PaySchedule) => expectedPaymentDate(issueDate, customer);

// อัตราหัก ณ ที่จ่ายของบิลนี้ (ผู้ใช้ 2026-09-29: 1% / 3% / ตามงาน ต้องปรับได้ทุกบิล) - ไม่ส่ง = ตามเงื่อนไขลูกค้า ณ วันออกบิล
export function parseWhtOverride(raw: unknown): number | null {
  return raw === undefined || raw === null ? null : parsePercent(raw, 'อัตราหัก ณ ที่จ่าย');
}
export const withWht = (terms: BillingTerms, whtRate: number | null): BillingTerms =>
  whtRate === null ? terms : { ...terms, whtRate, whtSpecialRate: null, whtSpecialUntil: null };

const extrasOf = (raw: unknown): Extra[] =>
  (Array.isArray(raw) ? (raw as Array<{ label?: unknown; amount?: unknown }>) : []).map((e) => ({ label: String(e.label ?? ''), amount: Number(e.amount ?? 0) }));

const lineAmountsOf = (l: {
  receiptAmount: unknown;
  serviceFee: unknown;
  serviceLabel: string | null;
  deduction: unknown;
  deductionNote: string | null;
  plateSwapId?: string | null;
  swapReceiptAmount?: unknown;
  swapExcludedAmount?: unknown;
  swapExcludedReason?: string | null;
  transferReceiptAmount?: unknown;
}): LineAmounts => ({
  receiptAmount: Number(l.receiptAmount),
  serviceFee: Number(l.serviceFee),
  serviceLabel: l.serviceLabel,
  deduction: Number(l.deduction),
  deductionNote: l.deductionNote,
  // บรรทัดที่ออกก่อนมีงานสลับเลขในบิลเป็น null ทั้งคู่ คิดเหมือนเดิมทุกประการ
  plateSwapId: l.plateSwapId ?? null,
  swapReceiptAmount: l.swapReceiptAmount === null || l.swapReceiptAmount === undefined ? null : Number(l.swapReceiptAmount),
  swapExcludedAmount: l.swapExcludedAmount === null || l.swapExcludedAmount === undefined ? null : Number(l.swapExcludedAmount),
  swapExcludedReason: l.swapExcludedReason ?? null,
  transferReceiptAmount: l.transferReceiptAmount === null || l.transferReceiptAmount === undefined ? null : Number(l.transferReceiptAmount),
});

type CustomerTermsRow = { billingVat: boolean; billingWhtRate: unknown; billingWhtSpecialRate: unknown; billingWhtSpecialUntil: Date | null };

export function toTerms(c: CustomerTermsRow): BillingTerms {
  return { vat: c.billingVat, whtRate: Number(c.billingWhtRate), whtSpecialRate: num(c.billingWhtSpecialRate), whtSpecialUntil: iso(c.billingWhtSpecialUntil) };
}
// เงื่อนไขที่ส่งให้หน้าจอ = เงื่อนไขคิดยอด + เครดิตเทอม (ไม่ใช้คิดยอดบิล จึงไม่อยู่ใน BillingTerms)
const termsWithCredit = (
  c: CustomerTermsRow & {
    billingCreditDays: number | null;
    billingPayWeekday?: number | null;
    billingPayWeeksAfter?: number | null;
    billingRequiresQuotation?: boolean;
    billingWhtMethod?: string;
    billingTaxInvoiceBeforePayment?: boolean;
  },
) => ({
  ...toTerms(c),
  creditDays: c.billingCreditDays,
  // รอบจ่ายตามวันในสัปดาห์ (ผู้ใช้ 2026-10-31) - null = ใช้เครดิตวัน
  payWeekday: isPayWeekday(c.billingPayWeekday) ? c.billingPayWeekday : null,
  payWeeksAfter: c.billingPayWeeksAfter ?? 1,
  requiresQuotation: c.billingRequiresQuotation ?? false,
  whtMethod: c.billingWhtMethod === 'EWHT' ? 'EWHT' : 'PAPER',
  taxInvoiceBeforePayment: c.billingTaxInvoiceBeforePayment ?? false,
});

// บิลที่ออกใบกำกับก่อนรับเงินแล้ว (ผู้ใช้ 2026-10-15) ห้ามแก้/ยกเลิก - ยอดต้องตรงกับใบกำกับที่ส่งลูกค้าไปแล้ว ต้องยกเลิกใบกำกับก่อน
function assertNoActiveTaxInvoice(taxInvoices: Array<{ taxInvoiceNo: string }> | undefined, action: string) {
  const tv = taxInvoices?.[0];
  if (tv) throw conflict(`บิลนี้ออกใบกำกับ ${tv.taxInvoiceNo} ไปแล้ว - ${action}ไม่ได้ ต้องยกเลิกใบกำกับก่อน`);
}

// ลูกค้าที่ตั้ง "ต้องมีใบเสนอราคาก่อนวางบิล" (ผู้ใช้ 2026-10-01, YM) ออกบิลได้จากใบเสนอราคาที่อนุมัติแล้วเท่านั้น
export const QUOTATION_REQUIRED_ERROR = 'ลูกค้ารายนี้ต้องมีใบเสนอราคาที่อนุมัติแล้วก่อนวางบิล - ออกใบวางบิลจากหน้าใบเสนอราคา';

// บิลที่ออกจากใบเสนอราคา: รายการคัดลอกจากใบเสนอราคา เลข QT / PO พิมพ์บนบิล · link รันใน transaction เดียวกับการสร้างบิล
export interface QuotationInvoiceRef {
  quotationId: string;
  quotationNo: string;
  poNumber: string | null;
  link: (tx: Prisma.TransactionClient) => Promise<void>;
}

type RateDbRow = {
  id: string;
  label: string;
  vehicleKind: string;
  ccMin: unknown;
  ccMax: unknown;
  chassisPrefix: string | null;
  registrationProvince?: string | null;
  bodyPrefix?: string | null;
  amount: unknown;
  vatInclusive: boolean;
  includesReceipt: boolean;
  kind: string;
  sortOrder: number;
};

export const toPeriods = (rows: Array<{ account: string; effectiveFrom: Date }>): AccountPeriod[] =>
  rows.map((p) => ({ account: p.account, effectiveFrom: iso(p.effectiveFrom)! }));

// บิลบัญชีบุคคลไม่มี VAT เสมอ (ผู้ใช้ 2026-09-27) ไม่ว่าเงื่อนไข VAT ของลูกค้าจะตั้งไว้อย่างไร - หัก ณ ที่จ่ายยังตามลูกค้า (SPI หัก, YMAC ไม่หัก)
// ผู้รับเงินของบิลบัญชีบุคคล (ผู้ใช้ 2026-10-08): เก็บใน customerSnapshot.payee ตอนออกบิล เพื่อให้บิลที่ออกไปแล้วพิมพ์ซ้ำได้เหมือนเดิมแม้เปลี่ยนผู้รับเงินทีหลัง
// ลูกค้าที่ไม่ได้ตั้งผู้รับเงิน (หรือบัญชีบริษัท) ไม่มี payee -> หน้าพิมพ์ใช้ผู้รับเงินตั้งต้น
export const payeeSnapshot = (
  account: string,
  c: { personalPayeeName?: string | null; personalPayeeBank?: string | null; personalPayeeAccountNo?: string | null },
) =>
  account === 'PERSONAL' && c.personalPayeeName && c.personalPayeeAccountNo
    ? { payee: { name: c.personalPayeeName, bank: c.personalPayeeBank ?? null, accountNo: c.personalPayeeAccountNo } }
    : {};

export const termsFor = (account: string, terms: BillingTerms): BillingTerms => (account === 'PERSONAL' ? { ...terms, vat: false } : terms);

const feeRows = (rows: Array<{ key: string; amount: unknown }>) => rows.map((r) => ({ key: r.key, amount: r.amount === null ? null : Number(r.amount) }));

// ยอด Bill ที่ควรเป็นจากข้อมูลรถ "ล่าสุด" + ตัวเลือกตอนยื่น (ผู้ใช้ 2026-09-28): แก้จังหวัดหลังยื่นแล้ว ยอดที่ใช้เทียบใบเสร็จตามไปด้วย
// คำนวณแบบเดียวกับตอนยื่น (computeDocumentFees) + ภาษีที่ยื่นไว้ - คำนวณไม่ได้ (ไม่มีภาษี / ไม่มีตารางอัตรา) = null ให้ใช้ยอดตอนยื่นแทน
// ข้อมูลรถชุดเดียวกันแต่เรื่องขอใช้ (จังหวัดที่จด ≠ จังหวัดเจ้าของรถ) กลับเป็นตรงข้าม - จังหวัดเจ้าของรถใช้ตัดสินแค่เรื่องนี้
// (document-fee-calculator) จึงสลับที่ช่องนั้น ไม่แตะจังหวัดที่จดซึ่งมีผลกับค่าตรวจสภาพ/ซับ · ไม่เขียนกลับฐานข้อมูล
export function flipOtherProvince<T extends { registrationProvince: string | null; ownerProvince: string | null }>(vehicle: T, otherProvince: boolean): T {
  return { ...vehicle, ownerProvince: otherProvince ? vehicle.registrationProvince : `ไม่ใช่ ${vehicle.registrationProvince ?? ''}` };
}

// ตารางกฎค่าธรรมเนียมสำหรับคำนวณ Bill ใหม่ - อ่านไม่ได้ = null (ผู้เรียกใช้ยอดที่เก็บไว้แทน)
export async function loadDocumentFeeRules(prisma: PrismaService): Promise<DocumentFeeRuleSet | null> {
  try {
    const [carBill, carNoBill, motoBill, motoNoBill] = await Promise.all([
      prisma.feeCarBillParam.findMany(),
      prisma.feeCarNoBillParam.findMany(),
      prisma.feeMotorcycleBillParam.findMany(),
      prisma.feeMotorcycleNoBillParam.findMany(),
    ]);
    return { carBill: feeRows(carBill), carNoBill: feeRows(carNoBill), motoBill: feeRows(motoBill), motoNoBill: feeRows(motoNoBill) };
  } catch {
    return null;
  }
}

export function currentBillEstimate(
  vehicle: { body: string | null; registrationProvince: string | null; ownerProvince: string | null },
  sub: {
    taxAmount: unknown;
    plateNumberOption: string;
    includePlateFee: boolean;
    newPlateOption: string | null;
    relocateAddon: boolean;
    stopUseRelocateOut: boolean;
    urgent: boolean;
    taxExempt?: boolean; // รถยกเว้นภาษี - ต้อง select มาด้วย ไม่งั้นยอดประมาณการจะสูงกว่าใบเสร็จ
  } | undefined,
  rules: DocumentFeeRuleSet | null,
): number | null {
  if (!sub || !rules || sub.taxAmount === null) return null;
  try {
    const fee = computeDocumentFees(
      vehicle,
      {
        plateNumberOption: sub.plateNumberOption as PlateNumberOption,
        includePlateFee: sub.includePlateFee,
        newPlateOption: sub.newPlateOption as NewPlateOption | null,
        relocateAddon: sub.relocateAddon,
        stopUseRelocateOut: sub.stopUseRelocateOut,
        urgent: sub.urgent,
        taxExempt: sub.taxExempt === true,
      },
      rules,
      { billOnly: true }, // ใช้แค่ยอด Bill - รถที่ส่งซับจดไม่ต้องโหลดตารางราคาซับ
    );
    return round2(fee.billTotal + Number(sub.taxAmount));
  } catch {
    return null;
  }
}

function toRate(r: RateDbRow): RateRow {
  return {
    id: r.id,
    label: r.label,
    vehicleKind: r.vehicleKind,
    ccMin: num(r.ccMin),
    ccMax: num(r.ccMax),
    chassisPrefix: r.chassisPrefix,
    registrationProvince: r.registrationProvince ?? null,
    bodyPrefix: r.bodyPrefix ?? null,
    amount: Number(r.amount),
    vatInclusive: r.vatInclusive,
    includesReceipt: r.includesReceipt,
    kind: r.kind,
    sortOrder: r.sortOrder,
  };
}

// งานอื่นๆ ที่หน้าจอเลือกมาออกบิล [{ type, id, serviceFee, serviceLabel? }] - ค่าธรรมเนียม server อ่านจากงานเอง ไม่รับจากหน้าจอ
export function parseJobPicks(raw: unknown): JobPick[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw bad('jobs ต้องเป็นรายการ');
  if (raw.length > 300) throw bad('บิลหนึ่งใบเลือกงานอื่นๆ ได้ไม่เกิน 300 งาน');
  const picks = (raw as Array<Record<string, unknown>>).map((j, i): JobPick => {
    if (!isJobType(j?.type) || typeof j.id !== 'string') throw bad(`งานที่ ${i + 1} ไม่ถูกต้อง`);
    const serviceLabel = optionalText(j.serviceLabel, 'ข้อความต่อท้ายค่าบริการ') ?? '';
    if (serviceLabel.length > 100) throw bad('ข้อความต่อท้ายค่าบริการยาวเกิน 100 ตัวอักษร');
    return { type: j.type, id: j.id, serviceFee: parseMoney(j.serviceFee, `ค่าบริการงานที่ ${i + 1}`), serviceLabel };
  });
  if (new Set(picks.map((p) => `${p.type}:${p.id}`)).size !== picks.length) throw bad('มีงานซ้ำในบิล');
  return picks;
}

// ชื่องานตั้งต้นของบิลที่มีแต่งานอื่นๆ เช่น "งานโอน / ต่อภาษี" (ตามลำดับที่เลือก)
const jobTypeLabels = (picks: JobPick[]) => [...new Set(picks.map((p) => p.type))].map((t) => JOB_LABEL[t]).join(' / ');

const toJobRate = (r: { id: string; jobType: string; vehicleClass: string; variant: string | null; label: string; amount: unknown; includesReceipt: boolean; sortOrder: number }): JobRateRow => ({
  id: r.id,
  jobType: r.jobType,
  vehicleClass: r.vehicleClass,
  variant: r.variant,
  label: r.label,
  amount: Number(r.amount),
  includesReceipt: r.includesReceipt,
  sortOrder: r.sortOrder,
});

const QUEUE_VEHICLE_INCLUDE = {
  brand: { select: { name: true } },
  // การยื่นครั้งล่าสุด = ใบเสร็จที่ใช้วางบิล (รถที่ส่งงานแล้วต้องเคยได้รับใบเสร็จ)
  documentSubmissions: {
    orderBy: { createdAt: 'desc' as const },
    take: 1,
    select: {
      id: true, // หน้าวางบิลเรียก apply-receipt-cc ของรายการนี้ (2026-11-09)
      status: true,
      receiptNo: true,
      receiptAmount: true,
      billFeeTotal: true,
      taxAmount: true,
      plateNumberOption: true,
      urgent: true,
      // ตัวเลือกตอนยื่น - ใช้คำนวณยอด Bill ใหม่จากข้อมูลรถล่าสุด (เทียบกับใบเสร็จ)
      includePlateFee: true,
      newPlateOption: true,
      relocateAddon: true,
      stopUseRelocateOut: true,
      taxExempt: true,
      // รูปใบเสร็จของการยื่นล่าสุด - หน้าวางบิลแสดงให้เทียบยอด (ผู้ใช้ 2026-09-28) · extraction = CC ที่ AI อ่าน (2026-11-09)
      receipts: { orderBy: { createdAt: 'desc' as const }, select: { id: true, extraction: true, createdAt: true } },
    },
  },
} as const;

export interface CreateInvoiceDto {
  customerId?: unknown;
  invoiceNo?: unknown;
  issueDate?: unknown;
  jobLabel?: unknown;
  lines?: unknown;
  extras?: unknown;
  items?: unknown; // บรรทัดกำหนดเองในบิลเดียวกับรถ (ผู้ใช้ 2026-09-29) เช่น งานเก่าของลูกค้ารายเดียวกัน
  whtRate?: unknown; // ไม่ส่ง = ตามเงื่อนไขลูกค้า
  jobs?: unknown; // งานอื่นๆ (โอน / ต่อภาษี / ...) ของลูกค้ารายเดียวกันที่พ่วงในบิลเดียวกับรถ (ผู้ใช้ 2026-10-07) - ดู parseJobPicks
}

// บิลกำหนดเอง (ผู้ใช้ 2026-09-29): ไม่มีรถ มีแต่บรรทัดที่พิมพ์เอง - งานเก่าจากระบบเดิม / ขายสินค้า
export interface CreateCustomInvoiceDto {
  customerId?: unknown;
  invoiceNo?: unknown;
  issueDate?: unknown;
  jobLabel?: unknown;
  items?: unknown;
  whtRate?: unknown;
}

// แก้บิลที่ยังไม่รับเงิน (ผู้ใช้ 2026-09-27) - ช่องที่ไม่ส่งมา = ไม่แก้
export interface UpdateInvoiceDto {
  issueDate?: unknown;
  jobLabel?: unknown;
  extras?: unknown; // ส่งมา = แทนที่ทั้งชุด
  lines?: unknown; // [{ id (InvoiceLine.id), receiptAmount, serviceFee, serviceLabel, deduction, deductionNote }] เฉพาะคันที่แก้
  removeLineIds?: unknown; // คันที่เอาออกจากบิล - รถกลับเข้าคิวรอวางบิล
  // คันที่ให้ดึงข้อมูลรถล่าสุดลงบิล (ทะเบียน เลขที่ใบเสร็จ ยี่ห้อ ประเภทรถ เลขตัวถัง วันที่ส่งงาน) - เช่น แก้ทะเบียนที่ AI อ่านผิดหลังออกบิล
  refreshLineIds?: unknown;
  // งานสลับเลข (ผู้ใช้ 2026-11-30): [{ lineId, reason }] reason = ไม่เก็บใบเสร็จรถเก่าในบิลนี้เพราะอะไร · null = กลับมาเก็บตามเดิม
  swapExclusions?: unknown;
  applyCurrentTerms?: unknown; // true = คิด VAT / หัก ณ ที่จ่ายใหม่ตามเงื่อนไขปัจจุบันของลูกค้า ณ วันออกบิล
  items?: unknown; // บรรทัดกำหนดเอง ส่งมา = แทนที่ทั้งชุด
  whtRate?: unknown; // ส่งมา = ใช้อัตรานี้ (มาก่อน applyCurrentTerms)
  expectedUpdatedAt?: unknown; // updatedAt ของบิลตอนเปิดหน้าแก้ - ไม่ตรง = มีคนแก้/เปลี่ยนสถานะไปก่อน (409)
  remark?: unknown;
}

@Injectable()
export class BillingService {
  constructor(private readonly prisma: PrismaService) {}

  // คิวรอวางบิล จัดกลุ่มตามลูกค้า พร้อมเงื่อนไขวางบิล ตารางราคา และค่าดำเนินการที่ระบบเสนอให้รายคัน
  // รถที่ถูกลบ (deletedAt) และรถที่ปิดงาน - วางบิลนอกระบบ (billingClosedAt) ไม่อยู่ในคิว
  async queue() {
    const waiting = { deletedAt: null, billingClosedAt: null, deliveredDate: { not: null }, invoiceLines: { none: NOT_VOID } };
    const [customers, lastInvoice, lastPersonal] = await Promise.all([
      this.prisma.customer.findMany({
        where: { vehicles: { some: waiting } },
        orderBy: { name: 'asc' },
        include: {
          serviceFeeRates: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
          accountPeriods: { select: { account: true, effectiveFrom: true } },
          vehicles: {
            where: waiting,
            orderBy: [{ deliveredDate: 'asc' }, { plateCategory: 'asc' }, { plateNumber: 'asc' }],
            include: QUEUE_VEHICLE_INCLUDE,
          },
        },
      }),
      this.prisma.invoice.findFirst({ where: { account: 'COMPANY' }, orderBy: { createdAt: 'desc' }, select: { invoiceNo: true } }),
      this.prisma.invoice.findFirst({ where: { account: 'PERSONAL' }, orderBy: { createdAt: 'desc' }, select: { invoiceNo: true } }),
    ]);

    const today = bangkokToday();
    const feeRules = await this.loadFeeRules();
    const swapByVehicle = await this.plateSwapsOf(customers.flatMap((c) => c.vehicles.map((v) => v.id)));
    return {
      // เลขบิลรันแยกตามบัญชี - บัญชีบุคคลยังไม่เคยออก = ว่าง ให้พิมพ์เลขแรกเอง
      suggestedInvoiceNo: nextInvoiceNo(lastInvoice?.invoiceNo ?? null),
      suggestedPersonalInvoiceNo: nextInvoiceNo(lastPersonal?.invoiceNo ?? null),
      // เลขล่าสุดที่ออกในระบบ (แสดงใต้ช่องเลขที่ให้เทียบก่อนกรอก - ผู้ใช้ 2026-09-28)
      lastInvoiceNo: lastInvoice?.invoiceNo ?? null,
      lastPersonalInvoiceNo: lastPersonal?.invoiceNo ?? null,
      customers: customers.map((c) => {
        const rates = c.serviceFeeRates.map(toRate);
        const periods = toPeriods(c.accountPeriods ?? []);
        return {
          id: c.id,
          name: c.name,
          company: c.company,
          branch: c.branch,
          address: c.address,
          taxId: c.taxId,
          account: accountOn(periods, today),
          terms: termsWithCredit(c),
          rates,
          vehicles: c.vehicles.map((v) => {
            const sub = v.documentSubmissions[0];
            const isMoto = isMotorcycle(v.body);
            const cc = num(v.cc);
            const receiptCc = receiptCcOf(sub?.receipts ?? []);
            const rate = suggestRate(rates, { isMoto, cc, fuel: v.fuel, chassis: v.chassis, registrationProvince: v.registrationProvince, body: v.body });
            // ยอดบนใบเสร็จจริงมาก่อน ถ้าพนักงานไม่ได้กรอกไว้ใช้ยอด Bill ที่ระบบคำนวณ (ค่าธรรมเนียม + ภาษี) แทนและบอกให้บัญชีตรวจ
            const receiptAmount = num(sub?.receiptAmount);
            const estimate = sub && sub.taxAmount !== null ? round2(Number(sub.billFeeTotal) + Number(sub.taxAmount)) : null;
            const requestedPlateNumber = requestsPlateNumber(sub?.plateNumberOption);
            const urgent = sub?.urgent ?? false;
            // ขอใช้ = จดจังหวัดอื่น (จังหวัดที่จดทะเบียน ≠ จังหวัดเจ้าของรถ) เงื่อนไขเดียวกับค่าธรรมเนียมอื่นๆ 20 ตอนยื่น (document-fee-calculator)
            const otherProvince = !!v.registrationProvince && !!v.ownerProvince && v.registrationProvince !== v.ownerProvince;
            // แจ้งย้าย = Step 2 เข้าเงื่อนไข "แจ้งย้าย" จริง (จดต่างจังหวัด ไม่ใช่กรุงเทพฯ) เหมือน getTransferStatus ใน vehicles.service.ts
            // คนละเงื่อนไขกับ otherProvince (จดจังหวัดอื่นจากจังหวัดเจ้าของรถ) - ผู้ใช้ 2026-09-28, Spac EV
            const transferNotice = !!v.registrationProvince && v.registrationProvince !== 'กรุงเทพมหานคร';
            // รถคันนี้เป็น "รถใหม่" ของงานสลับเลข (ผู้ใช้ 2026-09-28) - คิดค่าสลับเลขเพิ่มจากค่าจดทะเบียนปกติ
            // และเก็บค่าใบเสร็จกรมฯ ของรถเก่าอีกยอดหนึ่ง (แยกจากใบเสร็จของคันนี้ เพื่อให้ย้อนตรวจได้)
            const swap = swapByVehicle.get(v.id) ?? null;
            const addOns = suggestAddOns(rates, { isMoto, otherProvince, urgent, requestedPlateNumber, transferNotice, plateSwap: !!swap, plateSwapGiven: isSwapPlateOption(sub?.plateNumberOption) });
            const base = rate ? serviceFeeFromRate(rate, receiptAmount ?? estimate) : null;
            const row = {
              id: v.id,
              chassis: v.chassis,
              brandName: v.brand.name,
              body: v.body,
              isMoto,
              cc,
              weight: num(v.weight),
              plateCategory: v.plateCategory,
              plateNumber: v.plateNumber,
              deliveredDate: iso(v.deliveredDate),
              // บัญชีของงานคันนี้ = บัญชีของลูกค้า ณ วันส่งงาน (ย้ายบัญชีแล้วงานที่ส่งก่อนวันย้ายยังอยู่บัญชีเดิม)
              account: accountOn(periods, iso(v.deliveredDate)!),
              recipient: v.deliveryRecipient,
              plateDelivered: v.plateDeliveredDate !== null,
              receiptNo: sub?.receiptNo ?? null,
              receiptAmount: receiptAmount ?? estimate,
              receiptAmountSource: receiptAmount !== null ? 'RECEIPT' : estimate !== null ? 'BILL_ESTIMATE' : 'NONE',
              // ยอด Bill ที่ระบบคำนวณตอนยื่นจากข้อมูลรถ (ค่าธรรมเนียม + ภาษี) - หน้าวางบิลเทียบกับยอดใบเสร็จจริง ไม่ตรง = เตือน
              // (ผู้ใช้ 2026-09-28: พบรถ 2 คันที่ใบเสร็จเป็นขอใช้แต่จังหวัดในข้อมูลรถบอกไม่ใช่ ค่าบริการเลยผิดคันละ 100)
              receiptEstimate: currentBillEstimate(v, sub, feeRules) ?? estimate,
              // ยอด Bill ถ้าเรื่องขอใช้เป็นตรงข้ามกับข้อมูลรถ (ผู้ใช้ 2026-10-09 "ใบเสร็จถูกเสมอ"): ใบเสร็จจริงตรงกับยอดนี้
              // = ใบเสร็จบอกว่าขอใช้/ไม่ขอใช้ต่างจากข้อมูลรถ หน้าวางบิลเสนอปุ่ม "ใช้ตามใบเสร็จ" · คำนวณไม่ได้ = null (ไม่เสนอ)
              receiptEstimateFlipped: currentBillEstimate(flipOtherProvince(v, otherProvince), sub, feeRules),
              receiptImageIds: sub?.receipts?.map((r) => r.id) ?? [],
              // CC ตรวจกับใบเสร็จ (ผู้ใช้ 2026-11-09 "ในใบเสร็จมี CC อยู่"): ราคาที่เสนอเลือกจาก CC ที่คีย์ ถ้าไม่ตรงใบเสร็จ = ราคาผิดแถวได้
              // ccWarning = ไม่ตรงใบเสร็จ หรือ (ไม่มี CC ในใบเสร็จ) CC ไม่อยู่ในช่วงของประเภทรถ - หน้าวางบิลไม่ให้ติ๊กจนกว่าจะแก้/ยืนยัน
              submissionId: sub?.id ?? null,
              receiptCc,
              ccWarning: receiptCcMismatch(cc, receiptCc) ?? (v.body && cc !== null ? motorcycleCcMismatch(v.body, String(cc)) : null),
              // ขอใช้เลขทะเบียน - เผื่อเคสลูกค้าชำระค่าขอใช้เลขเอง; SWAP_* (มีคนทำสลับเลขมาให้) ไม่ใช่การขอใช้เลข (ผู้ใช้ 2026-09-27)
              requestedPlateNumber,
              urgent,
              otherProvince,
              transferNotice,
              // ส่วนของคันนี้ในใบเสร็จแจ้งย้าย (ขั้น 2) - ระบบบวกเข้าค่าธรรมเนียมของบิลเองตอนออกบิล (ผู้ใช้ 2026-10-08)
              transferReceiptAmount: num(v.transferBillCost),
              transferReceiptId: v.transferReceiptId,
              transferReceiptWaivedReason: v.transferReceiptWaivedReason ?? null,
              // ค่าตรวจที่ลูกค้าจ่ายแยก (ตั้งแต่ INSPECTION_SEPARATE_FROM) - null = ไม่มี · หน้าวางบิลเสนอเพิ่มเป็นบรรทัดค่าธรรมเนียม
              inspectionSeparate: inspectionSeparateOf(v.inspectionSentCost),
              // งานสลับเลขของรถคันนี้ - swapReceiptAmount ว่าง = ยังไม่ได้กรอกยอดใบเสร็จ หน้าจอจะไม่ให้ติ๊กวางบิล
              plateSwap: swap,
              // จับคู่ราคาอัตโนมัติจากข้อมูลรถ (ผู้ใช้ 2026-09-28): ราคาหลักตามชนิดรถ/CC + ค่าเพิ่มขอใช้ (จดจังหวัดอื่น) / ด่วนตามการยื่นล่าสุด
              // หน้าจอเปลี่ยนแถวราคา / ติ๊กค่าเพิ่มเองได้ แล้วคิดค่าดำเนินการใหม่ฝั่งหน้าจอ (บิลเก็บเป็นยอด ไม่ผูกกับแถวราคา)
              suggestedRateId: rate?.id ?? null,
              suggestedAddOnIds: addOns.map((a) => a.id),
              suggestedServiceFee: base === null ? null : round2(base + addOns.reduce((s, a) => s + rateAmountExVat(a), 0)),
              // จดต่างจังหวัดแต่ลูกค้ายังไม่มีราคาจังหวัดนี้ (ผู้ใช้ 2026-12-10) = ชื่อจังหวัด: หน้าจอให้กรอกราคาเอง แล้วส่ง
              // rememberProvinceRate ตอนออกบิลให้ระบบจำ · null = มีราคาแล้ว / จดกรุงเทพฯ
              newProvinceRate: !rate && isOutOfProvince(v.registrationProvince) ? v.registrationProvince : null,
              returnedToCustomer: false,
            };
            // ส่งคืนลูกค้าจดเองหลังแจ้งย้าย (ผู้ใช้ 2026-12-02, vehicles/after-transfer.ts): ไม่มีใบเสร็จจดทะเบียน (0) - ค่าธรรมเนียม
            // = ใบเสร็จแจ้งย้าย (transferReceiptAmount ด้านบน) · ค่าบริการ = ราคาแจ้งย้ายของลูกค้า (TRANSFER_NOTICE เช่น Lexus 95)
            // ไม่จับคู่ราคาจดทะเบียน (ราคาหลักว่าง หน้าจอใช้ยอดกำหนดเอง) - ไม่มีราคาแจ้งย้าย = ว่าง ให้บัญชีพิมพ์เอง
            if (!isReturnedToCustomer(v)) return row;
            const transferRate = suggestAddOns(rates, { isMoto, otherProvince: false, urgent: false, requestedPlateNumber: false, transferNotice: true, plateSwap: false }).find((r) => r.kind === 'TRANSFER_NOTICE');
            return {
              ...row,
              receiptNo: null,
              receiptAmount: 0,
              receiptAmountSource: 'RECEIPT',
              receiptEstimate: null,
              receiptEstimateFlipped: null,
              receiptImageIds: [],
              submissionId: null,
              receiptCc: null,
              ccWarning: null,
              requestedPlateNumber: false,
              urgent: false,
              otherProvince: false,
              inspectionSeparate: null,
              plateSwap: null,
              suggestedRateId: null,
              suggestedAddOnIds: [],
              suggestedServiceFee: transferRate ? rateAmountExVat(transferRate) : null,
              newProvinceRate: null,
              returnedToCustomer: true,
            };
          }),
        };
      }),
    };
  }

  // เงื่อนไขวางบิลปัจจุบันของลูกค้า - หน้าแก้บิลใช้เทียบกับอัตราที่บิลออกไป (ลูกค้าที่ไม่มีรถในคิวไม่อยู่ใน queue())
  async getTerms(customerId: string) {
    const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
    return termsWithCredit(customer);
  }

  // เงื่อนไขวางบิลเป็นข้อมูลลูกค้า -> ต้องมีเหตุผลและเก็บค่าก่อน/หลังลง AuditLog เหมือนหน้าแก้ไขลูกค้า (ผู้ใช้ 2026-09-27, F25)
  // ประวัติแสดงรวมกับการแก้ข้อมูลลูกค้าในหน้าลูกค้า (entity Customer) · บิลที่ออกไปแล้วไม่เปลี่ยน
  async updateTerms(
    customerId: string,
    dto: {
      vat?: unknown;
      whtRate?: unknown;
      whtSpecialRate?: unknown;
      whtSpecialUntil?: unknown;
      creditDays?: unknown;
      payWeekday?: unknown;
      payWeeksAfter?: unknown;
      requiresQuotation?: unknown;
      whtMethod?: unknown;
      taxInvoiceBeforePayment?: unknown;
      remark?: unknown;
    },
  ) {
    const remark = requireRemark(dto?.remark, 'กรุณาระบุเหตุผลที่แก้เงื่อนไขวางบิล');
    if (remark.length > 500) throw bad('เหตุผลยาวเกิน 500 ตัวอักษร');
    if (typeof dto?.vat !== 'boolean') throw bad('ต้องระบุว่ามี VAT หรือไม่');
    const whtRate = parsePercent(dto.whtRate, 'อัตราหัก ณ ที่จ่าย');
    const hasSpecial = dto.whtSpecialRate !== null && dto.whtSpecialRate !== undefined;
    const whtSpecialRate = hasSpecial ? parsePercent(dto.whtSpecialRate, 'อัตราหัก ณ ที่จ่ายพิเศษ') : null;
    if (hasSpecial && !dto.whtSpecialUntil) throw bad('อัตราพิเศษต้องระบุวันสุดท้ายที่ใช้');
    const whtSpecialUntil = hasSpecial ? parseIsoDate(dto.whtSpecialUntil, 'วันสุดท้ายของอัตราพิเศษ') : null;
    const data: Prisma.CustomerUpdateInput = { billingVat: dto.vat, billingWhtRate: whtRate, billingWhtSpecialRate: whtSpecialRate, billingWhtSpecialUntil: whtSpecialUntil };
    // เครดิตเทอม (ผู้ใช้ 2026-09-28): ไม่ส่ง = คงเดิม, null = ไม่ตั้ง, 0-365 วัน
    if (dto.creditDays !== undefined) {
      const c = dto.creditDays;
      if (c !== null && (typeof c !== 'number' || !Number.isInteger(c) || c < 0 || c > 365)) throw bad('เครดิตเทอมต้องเป็นจำนวนวันเต็ม 0 ถึง 365');
      data.billingCreditDays = c;
    }
    // รอบจ่ายตามวันในสัปดาห์ (ผู้ใช้ 2026-10-31, SPI: พฤหัสสัปดาห์ถัดไป): ไม่ส่ง = คงเดิม, null = ใช้เครดิตวัน, 1-5 = จันทร์-ศุกร์
    if (dto.payWeekday !== undefined) {
      if (dto.payWeekday !== null && !isPayWeekday(dto.payWeekday)) throw bad('วันรับเงินต้องเป็นจันทร์ถึงศุกร์ (1-5)');
      data.billingPayWeekday = dto.payWeekday;
    }
    if (dto.payWeeksAfter !== undefined) {
      const w = dto.payWeeksAfter;
      if (typeof w !== 'number' || !Number.isInteger(w) || w < 0 || w > PAY_WEEKS_AFTER_MAX) throw bad(`สัปดาห์ที่ได้เงินต้องเป็น 0 ถึง ${PAY_WEEKS_AFTER_MAX}`);
      data.billingPayWeeksAfter = w;
    }
    // ประเภท 50 ทวิ ตั้งต้นของลูกค้า (ผู้ใช้ 2026-10-06): ไม่ส่ง = คงเดิม
    if (dto.whtMethod !== undefined) {
      if (dto.whtMethod !== 'PAPER' && dto.whtMethod !== 'EWHT') throw bad('ประเภท 50 ทวิ ต้องเป็นกระดาษหรือ e-WHT');
      data.billingWhtMethod = dto.whtMethod;
    }
    // ต้องมีใบเสนอราคาก่อนวางบิล (ผู้ใช้ 2026-10-01): ไม่ส่ง = คงเดิม
    if (dto.requiresQuotation !== undefined) {
      if (typeof dto.requiresQuotation !== 'boolean') throw bad('ต้องระบุว่าต้องมีใบเสนอราคาก่อนวางบิลหรือไม่');
      data.billingRequiresQuotation = dto.requiresQuotation;
    }
    // ออกใบกำกับก่อนรับเงินได้ (ผู้ใช้ 2026-10-15, ยามาฮ่า): ไม่ส่ง = คงเดิม
    if (dto.taxInvoiceBeforePayment !== undefined) {
      if (typeof dto.taxInvoiceBeforePayment !== 'boolean') throw bad('ต้องระบุว่าออกใบกำกับก่อนรับเงินได้หรือไม่');
      data.billingTaxInvoiceBeforePayment = dto.taxInvoiceBeforePayment;
    }

    return this.prisma.$transaction(async (tx) => {
      // ล็อกแถวก่อนอ่านค่าเดิม เหมือน CustomersService.update: แก้พร้อมกัน 2 หน้าจอ ประวัติต้องมีค่า "ก่อนแก้" ที่ถูกต้อง
      await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} FOR UPDATE`;
      const current = await tx.customer.findUnique({ where: { id: customerId } });
      if (!current) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
      const changes = diffChanges(current, data);
      if (!Object.keys(changes).length) throw bad('เงื่อนไขวางบิลเหมือนเดิม - ไม่มีอะไรต้องแก้');
      const updated = await tx.customer.update({ where: { id: customerId }, data });
      // รอบจ่ายเปลี่ยน -> คำนวณวันครบกำหนดของบิลที่ยังรอรับเงินใหม่ (ผู้ใช้ 2026-10-31: บิล SPI ที่ค้างอยู่ต้องถูกเตือนทันที ไม่ใช่แค่บิลใหม่)
      // บิลที่รับเงินแล้ว/ยกเลิกไม่แตะ · จำนวนที่แก้ลงประวัติไว้ด้วย
      const scheduleChanged = ['billingCreditDays', 'billingPayWeekday', 'billingPayWeeksAfter'].some((k) => k in changes);
      if (scheduleChanged) {
        const open = await tx.invoice.findMany({ where: { customerId, status: 'ISSUED' }, select: { id: true, issueDate: true, dueDate: true } });
        let recomputed = 0;
        for (const inv of open) {
          const next = dueDateOf(inv.issueDate, updated);
          if ((next?.getTime() ?? null) === (inv.dueDate?.getTime() ?? null)) continue;
          await tx.invoice.update({ where: { id: inv.id }, data: { dueDate: next } });
          recomputed += 1;
        }
        if (recomputed) changes.dueDatesRecomputed = { from: null, to: recomputed };
      }
      await writeAudit(tx, { entity: 'Customer', entityId: customerId, action: 'update-terms', remark, changes });
      return termsWithCredit(updated);
    });
  }

  // ---------- บัญชีรับเงินของลูกค้า (ผู้ใช้ 2026-09-26/27) ----------
  // ประวัติบัญชีเรียงวันเริ่มใช้ + บัญชีที่ใช้วันนี้
  async accountPeriods(customerId: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        accountPeriods: { orderBy: { effectiveFrom: 'asc' }, include: { createdBy: { select: { name: true, displayName: true } } } },
        personalPayeeName: true,
        personalPayeeBank: true,
        personalPayeeAccountNo: true,
      },
    });
    if (!customer) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
    const rows = customer.accountPeriods;
    return {
      payee: { name: customer.personalPayeeName, bank: customer.personalPayeeBank, accountNo: customer.personalPayeeAccountNo },
      current: accountOn(toPeriods(rows), bangkokToday()),
      periods: rows.map((p) => ({
        id: p.id,
        account: p.account,
        effectiveFrom: iso(p.effectiveFrom),
        remark: p.remark,
        createdBy: nameOf(p.createdBy),
        createdAt: p.createdAt.toISOString(),
      })),
    };
  }

  // ตั้ง/ย้ายบัญชีตั้งแต่วันที่ effectiveFrom (เหตุผลบังคับ + AuditLog ของลูกค้า) - วันเดียวกับแถวเดิม = แก้แถวนั้น
  // งานก่อนวันนั้นยังอยู่บัญชีเดิม · บัญชีที่ใช้อยู่แล้ว ณ วันนั้นตั้งซ้ำไม่ได้
  async setAccount(customerId: string, dto: { account?: unknown; effectiveFrom?: unknown; remark?: unknown }) {
    const remark = requireRemark(dto?.remark, 'กรุณาระบุเหตุผลที่ตั้ง/ย้ายบัญชี');
    if (remark.length > 500) throw bad('เหตุผลยาวเกิน 500 ตัวอักษร');
    if (!isBillingAccount(dto.account)) throw bad('บัญชีต้องเป็น COMPANY หรือ PERSONAL');
    const account = dto.account;
    const effectiveFrom = parseIsoDate(dto.effectiveFrom, 'วันที่เริ่มใช้');
    const fromIso = iso(effectiveFrom)!;

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} FOR UPDATE`;
      const customer = await tx.customer.findUnique({ where: { id: customerId }, select: { id: true, accountPeriods: true } });
      if (!customer) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
      const sameDay = customer.accountPeriods.find((p) => iso(p.effectiveFrom) === fromIso);
      const others = toPeriods(customer.accountPeriods.filter((p) => p !== sameDay));
      // บัญชีที่มีผลก่อนวันนี้ (ไม่นับแถววันเดียวกัน) - ตั้งบัญชีเดิมซ้ำ = ไม่มีอะไรเปลี่ยน
      const before = accountOn(others, fromIso);
      if (sameDay?.account === account || (!sameDay && before === account)) {
        throw bad(`ตั้งแต่ ${dmy(fromIso)} ลูกค้ารายนี้ใช้${ACCOUNT_LABEL[account]}อยู่แล้ว`);
      }
      const createdById = currentUser()?.id ?? null;
      if (sameDay) {
        await tx.customerAccountPeriod.update({ where: { id: sameDay.id }, data: { account, remark, createdById } });
      } else {
        await tx.customerAccountPeriod.create({ data: { customerId, account, effectiveFrom, remark, createdById } });
      }
      await writeAudit(tx, {
        entity: 'Customer',
        entityId: customerId,
        action: 'set-account',
        remark,
        changes: { [`บัญชีรับเงิน ตั้งแต่ ${fromIso}`]: { from: sameDay?.account ?? before, to: account } },
      });
    });
    return this.accountPeriods(customerId);
  }

  // ตั้งผู้รับเงินของบิลบัญชีบุคคลของลูกค้า (ผู้ใช้ 2026-10-08) - ชื่อ + เลขบัญชีต้องมีคู่กัน, ล้างทั้งสามช่อง = กลับไปใช้ผู้รับเงินตั้งต้น
  // เหตุผลบังคับ + AuditLog · บิล/ใบเสนอราคาที่ออกไปแล้วไม่เปลี่ยน
  async setPersonalPayee(customerId: string, dto: { name?: unknown; bank?: unknown; accountNo?: unknown; remark?: unknown }) {
    const remark = requireRemark(dto?.remark, 'กรุณาระบุเหตุผลที่ตั้งผู้รับเงิน');
    if (remark.length > 500) throw bad('เหตุผลยาวเกิน 500 ตัวอักษร');
    const text = (v: unknown, label: string, max: number) => {
      if (v === undefined || v === null || v === '') return null;
      if (typeof v !== 'string') throw bad(`${label}ไม่ถูกต้อง`);
      const t = v.trim();
      if (t.length > max) throw bad(`${label}ยาวเกิน ${max} ตัวอักษร`);
      return t || null;
    };
    const name = text(dto.name, 'ชื่อผู้รับเงิน', 120);
    const bank = text(dto.bank, 'ธนาคาร', 80);
    const accountNo = text(dto.accountNo, 'เลขที่บัญชี', 40);
    if (accountNo && !/^[0-9-]+$/.test(accountNo)) throw bad('เลขที่บัญชีใช้ได้เฉพาะตัวเลขและขีด');
    if (Boolean(name) !== Boolean(accountNo)) throw bad('ต้องกรอกชื่อผู้รับเงินและเลขที่บัญชีคู่กัน (หรือเว้นว่างทั้งหมดเพื่อใช้ค่าตั้งต้น)');
    if (!name && bank) throw bad('ธนาคารต้องกรอกพร้อมชื่อและเลขที่บัญชี');
    const data = { personalPayeeName: name, personalPayeeBank: bank, personalPayeeAccountNo: accountNo };

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} FOR UPDATE`;
      const current = await tx.customer.findUnique({ where: { id: customerId } });
      if (!current) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
      const changes = diffChanges(current, data);
      if (!Object.keys(changes).length) throw bad('ผู้รับเงินเหมือนเดิม - ไม่มีอะไรต้องแก้');
      await tx.customer.update({ where: { id: customerId }, data });
      await writeAudit(tx, { entity: 'Customer', entityId: customerId, action: 'set-personal-payee', remark, changes });
    });
    return this.accountPeriods(customerId);
  }

  // ตารางค่าดำเนินการปัจจุบันของลูกค้า - ใช้ตั้งราคาล่วงหน้าให้ลูกค้าที่ยังไม่มีรถในคิววางบิล (ผู้ใช้ 2026-09-28)
  async getRates(customerId: string) {
    const customer = await this.prisma.customer.findUnique({ where: { id: customerId }, select: { id: true } });
    if (!customer) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
    const rows = await this.prisma.serviceFeeRate.findMany({ where: { customerId }, orderBy: { sortOrder: 'asc' } });
    return rows.map(toRate);
  }

  // บันทึกตารางค่าดำเนินการของลูกค้าทั้งชุด (แทนที่ของเดิม) - ลำดับในรายการ = ลำดับที่ใช้จับคู่
  async replaceRates(customerId: string, dto: { rates?: unknown }) {
    if (!Array.isArray(dto?.rates)) throw bad('rates ต้องเป็นรายการ');
    const rows = (dto.rates as Array<Record<string, unknown>>).map((r, i) => {
      // ชื่อรายการเว้นว่างได้ (ผู้ใช้ 2026-10-07, MC Superbike ML: ไม่ต้องมีข้อความต่อท้ายบนบิล) - เก็บเป็น '' ไม่ใช่ null เพราะคอลัมน์ NOT NULL
      const label = optionalText(r?.label, `แถวที่ ${i + 1}: ชื่อรายการ`) ?? '';
      const kind = r.kind === undefined || r.kind === null ? 'BASE' : (RATE_KINDS as readonly unknown[]).includes(r.kind) ? (r.kind as string) : null;
      if (!kind) throw bad(`แถวที่ ${i + 1}: ประเภทราคาต้องเป็น BASE, OTHER_PROVINCE, URGENT, PLATE_REQUEST, TRANSFER_NOTICE, PLATE_SWAP หรือ PLATE_SWAP_GIVEN`);
      const vehicleKind = typeof r.vehicleKind === 'string' && VEHICLE_KINDS.includes(r.vehicleKind) ? r.vehicleKind : null;
      if (!vehicleKind) throw bad(`แถวที่ ${i + 1}: ชนิดรถต้องเป็น CAR, MOTO หรือ ANY`);
      const ccMin = r.ccMin === null || r.ccMin === undefined ? null : parseMoney(r.ccMin, `แถวที่ ${i + 1}: CC ตั้งแต่`);
      const ccMax = r.ccMax === null || r.ccMax === undefined ? null : parseMoney(r.ccMax, `แถวที่ ${i + 1}: CC น้อยกว่า`);
      if (ccMin !== null && ccMax !== null && ccMin >= ccMax) throw bad(`แถวที่ ${i + 1}: ช่วง CC ไม่ถูกต้อง`);
      // ราคาแยกตามเลขตัวถังขึ้นต้น (ผู้ใช้ 2026-09-28, MC Superbike) - เว้นว่างได้ ไม่จำกัดชนิด/ความยาว
      const chassisPrefix = optionalText(r.chassisPrefix, `แถวที่ ${i + 1}: เลขตัวถังขึ้นต้น`);
      // ราคาแยกตามจังหวัดที่จดทะเบียน / ประเภทรถ (ผู้ใช้ 2026-10-09) - จังหวัดต้องเป็นชื่อในรายการ 77 จังหวัด, ประเภทรถ = body ขึ้นต้น เช่น "รย.17-"
      const registrationProvince = optionalText(r.registrationProvince, `แถวที่ ${i + 1}: จังหวัดที่จดทะเบียน`);
      if (registrationProvince && !(PROVINCES as readonly string[]).includes(registrationProvince)) throw bad(`แถวที่ ${i + 1}: ไม่รู้จักจังหวัด ${registrationProvince}`);
      const bodyPrefix = optionalText(r.bodyPrefix, `แถวที่ ${i + 1}: ประเภทรถ`);
      return {
        customerId,
        label,
        vehicleKind,
        ccMin,
        ccMax,
        chassisPrefix,
        registrationProvince,
        bodyPrefix,
        amount: parseMoney(r.amount, `แถวที่ ${i + 1}: ราคา`),
        vatInclusive: r.vatInclusive === true,
        includesReceipt: r.includesReceipt === true,
        kind,
        sortOrder: i,
      };
    });

    const exists = await this.prisma.customer.findUnique({ where: { id: customerId }, select: { id: true } });
    if (!exists) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
    await this.prisma.$transaction([this.prisma.serviceFeeRate.deleteMany({ where: { customerId } }), this.prisma.serviceFeeRate.createMany({ data: rows })]);
    const saved = await this.prisma.serviceFeeRate.findMany({ where: { customerId }, orderBy: { sortOrder: 'asc' } });
    return saved.map(toRate);
  }

  async createInvoice(dto: CreateInvoiceDto) {
    const invoiceNo = optionalText(dto?.invoiceNo, 'เลขที่บิล');
    if (!invoiceNo) throw bad('ต้องใส่เลขที่บิล');
    const issueDate = parseIsoDate(dto.issueDate, 'วันที่ออกบิล');
    const jobLabel = optionalText(dto.jobLabel, 'ชื่องาน');
    if (!jobLabel) throw bad('ต้องใส่ชื่องานที่จะแสดงบนบิล');
    if (typeof dto.customerId !== 'string') throw bad('ต้องระบุลูกค้า');
    if (dto.lines !== undefined && !Array.isArray(dto.lines)) throw bad('รายการรถไม่ถูกต้อง');

    // rememberProvinceRate (ผู้ใช้ 2026-12-10) = ราคาหลักก่อน VAT ที่กรอกให้รถจดต่างจังหวัดที่ลูกค้ายังไม่มีราคาจังหวัดนั้น - จำเป็นแถวราคา
    const remember = new Map<string, number>();
    const lineInputs = ((dto.lines ?? []) as Array<Record<string, unknown>>).map((l) => {
      if (typeof l?.vehicleId !== 'string') throw bad('รายการรถไม่ถูกต้อง');
      if (l.rememberProvinceRate !== undefined && l.rememberProvinceRate !== null) {
        remember.set(l.vehicleId, parseMoney(l.rememberProvinceRate, 'ราคาจดต่างจังหวัดที่จะจำ'));
      }
      return { vehicleId: l.vehicleId, ...parseLineAmounts(l) };
    });
    if (new Set(lineInputs.map((l) => l.vehicleId)).size !== lineInputs.length) throw bad('มีรถซ้ำในบิล');

    const extras = parseExtras(dto.extras);
    const customItems = dto.items === undefined ? [] : parseItems(dto.items);
    const picks = parseJobPicks(dto.jobs);
    // หน้าวางบิลรวม (ผู้ใช้ 2026-11-11): บิลเดียวมีรถ งานอื่นๆ หรือทั้งสองอย่างก็ได้ - ต้องมีอย่างใดอย่างหนึ่ง
    if (lineInputs.length === 0 && picks.length === 0) throw bad('ต้องเลือกรถหรืองานอย่างน้อย 1 รายการ');
    const whtOverride = parseWhtOverride(dto.whtRate);

    const customer = await this.prisma.customer.findUnique({ where: { id: dto.customerId }, include: { accountPeriods: { select: { account: true, effectiveFrom: true } } } });
    if (!customer) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
    if (customer.billingRequiresQuotation) throw bad(QUOTATION_REQUIRED_ERROR);
    const periods = toPeriods(customer.accountPeriods ?? []);
    if (await this.prisma.invoice.findUnique({ where: { invoiceNo }, select: { id: true } })) throw bad(`เลขที่บิล ${invoiceNo} ถูกใช้ไปแล้ว`);

    // ออกบิลพร้อมกัน 2 หน้าจอด้วยรถคันเดียวกัน (พบ 2026-09-27): ล็อกแถวรถในบิลก่อน แล้วค่อยอ่าน/ตรวจรถใน transaction เดียวกัน
    // อีกคำขอต้องรอจนบิลนี้บันทึกเสร็จ แล้วจะเห็นว่ารถอยู่ในบิลแล้ว - กันรถคันเดียวอยู่ใน 2 บิลที่ยังใช้อยู่ (ล็อกเรียงตาม id กัน deadlock)
    const vehicleIds = lineInputs.map((l) => l.vehicleId);
    let invoice;
    try {
      invoice = await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "Vehicle" WHERE "id" = ANY(${vehicleIds}::text[]) ORDER BY "id" FOR UPDATE`;
          const vehicles = await tx.vehicle.findMany({
            where: { id: { in: vehicleIds } },
            include: { ...QUEUE_VEHICLE_INCLUDE, invoiceLines: { where: NOT_VOID, select: { invoice: { select: { invoiceNo: true } } } } },
          });
          const byId = new Map(vehicles.map((v) => [v.id, v]));
          // งานสลับเลขที่จะขึ้นบิลรอบนี้ - อ่านในทรานแซกชันเดียวกันเพื่อกันวางบิลซ้ำจากสองเครื่องพร้อมกัน
          const swaps = await this.billableSwaps(
            tx,
            lineInputs.map((l) => l.plateSwapId).filter((id): id is string => !!id),
          );
          const lines = lineInputs.map((l) => {
            const v = byId.get(l.vehicleId);
            if (!v) throw bad('ไม่พบข้อมูลรถบางคันในบิล');
            if (v.customerId !== customer.id) throw bad(`รถ ${v.chassis} ไม่ใช่ของลูกค้ารายนี้`);
            if (!v.deliveredDate) throw bad(`รถ ${v.chassis} ยังไม่ได้บันทึกส่งงาน`);
            if (v.invoiceLines.length > 0) throw bad(`รถ ${v.chassis} อยู่ในบิล ${v.invoiceLines[0].invoice.invoiceNo} แล้ว`);
            // ปิดงาน - วางบิลนอกระบบแล้ว (ผู้ใช้ 2026-09-27): ลงบิลซ้ำในระบบไม่ได้ ต้องให้ ADMIN เปิดกลับก่อน
            if (v.billingClosedAt) throw bad(`รถ ${v.chassis} ปิดงาน (วางบิลนอกระบบ) ไปแล้ว`);
            if (l.plateSwapId) {
              const swap = swaps.get(l.plateSwapId);
              if (!swap || swap.newVehicleId !== v.id) throw bad(`งานสลับเลขของรถ ${v.chassis} ไม่ถูกต้อง กรุณาโหลดรายการใหม่`);
              if (swap.invoiceNo) throw bad(`งานสลับเลขของรถ ${v.chassis} อยู่ในบิล ${swap.invoiceNo} แล้ว`);
            }
            // ใบเสร็จแจ้งย้ายของคันนี้ (ขั้น 2) รวมเข้าค่าธรรมเนียมของบิล - อ่านจากรถใต้ล็อก ไม่รับจากหน้าจอ
            const transferReceiptAmount = num(v.transferBillCost);
            return { ...l, transferReceiptAmount, ...lineSnapshotOf(v), deliveredDate: v.deliveredDate };
          });

          // บัญชีของบิล = บัญชีของลูกค้า ณ วันส่งงานของรถ - บิลเดียวต้องอยู่บัญชีเดียว (ช่วงย้ายบัญชีต้องแยกบิล)
          const accounts = new Set(lines.map((l) => accountOn(periods, iso(l.deliveredDate)!)));
          if (accounts.size > 1) throw bad('รถในบิลนี้ส่งงานคนละช่วงบัญชี (บริษัท/บุคคล) - แยกออกเป็นบิลละบัญชี');
          const issueIso = issueDate.toISOString().slice(0, 10);
          // ไม่มีรถในบิล (มีแต่งานอื่นๆ) = บัญชีของลูกค้า ณ วันออกบิล เหมือน createJobInvoice
          const account = accounts.size ? [...accounts][0] : accountOn(periods, issueIso);
          // งานอื่นๆ ที่พ่วงมา (ผู้ใช้ 2026-10-07): บัญชีของงานยึดวันออกบิล (ไม่มีวันส่งงาน) ต้องตรงกับบัญชีของรถ · ล็อกหลังรถเสมอ
          if (picks.length && accountOn(periods, issueIso) !== account) {
            throw bad('งานอื่นๆ ที่เลือกอยู่คนละบัญชี (บริษัท/บุคคล) กับรถในบิลนี้ ณ วันออกบิล - แยกออกเป็นบิลละบัญชี');
          }
          if (remember.size) await this.rememberProvinceRates(tx, customer.id, invoiceNo, vehicles, remember);
          const jobItemsBuilt = await this.lockAndBuildJobItems(tx, customer.id, picks, 0);
          const items = [...jobItemsBuilt, ...customItems.map((it) => ({ ...it, sortOrder: jobItemsBuilt.length + it.sortOrder }))];
          const totals = computeInvoiceTotals({ lines, extras, items, terms: withWht(termsFor(account, toTerms(customer)), whtOverride), issueDate: issueIso });

          return tx.invoice.create({
            data: {
              createdById: currentUser()?.id ?? null, // ผู้ทำ (ผู้ใช้ 2026-10-15)
              invoiceNo,
              issueDate,
              dueDate: dueDateOf(issueDate, customer),
              account,
              customerId: customer.id,
              customerSnapshot: { name: customer.company || customer.name, branch: customer.branch, address: customer.address, taxId: customer.taxId, ...payeeSnapshot(account, customer) },
              jobLabel,
              extras,
              vatRate: totals.vatRate,
              whtRate: totals.whtRate,
              feeTotal: totals.feeTotal,
              serviceTotal: totals.serviceTotal,
              goodsTotal: totals.goodsTotal,
              vatAmount: totals.vatAmount,
              whtAmount: totals.whtAmount,
              netTotal: totals.netTotal,
              // createMany = คำสั่งเดียว บิลหลายสิบคันไม่ชน timeout ของ transaction
              ...(lines.length ? { lines: { createMany: { data: lines } } } : {}),
              ...(items.length ? { items: { createMany: { data: items } } } : {}),
            },
            include: INVOICE_INCLUDE,
          });
        },
        { timeout: 20_000 },
      );
    } catch (err) {
      if (isInvoiceNoConflict(err)) throw bad(`เลขที่บิล ${invoiceNo} ถูกใช้ไปแล้ว`);
      throw err;
    }
    return this.mapInvoice(invoice);
  }

  // จำราคาจดต่างจังหวัดที่กรอกตอนออกบิล (ผู้ใช้ 2026-12-10: "ให้ระบบช่วยจำว่าราคาเท่าไหร่ ในจังหวัดและลูกค้านั้นๆ")
  // สร้างแถวราคา BASE ของลูกค้า + จังหวัดนั้น ครั้งหน้าระบบเสนอราคานี้ให้เอง (แก้ได้ที่หน้าตั้งราคาลูกค้า)
  // มีแถวที่ตรงอยู่แล้ว (เช่น รถ 2 คันจังหวัดเดียวกันในบิลนี้ หรืออีกเครื่องเพิ่งบันทึก) = ไม่สร้างซ้ำ ใช้แถวแรก
  private async rememberProvinceRates(
    tx: Prisma.TransactionClient,
    customerId: string,
    invoiceNo: string,
    vehicles: Array<{ id: string; chassis: string; body: string | null; cc: unknown; fuel: string | null; registrationProvince: string | null }>,
    remember: Map<string, number>,
  ) {
    const rates = (await tx.serviceFeeRate.findMany({ where: { customerId }, orderBy: { sortOrder: 'asc' } })).map(toRate);
    let sortOrder = rates.reduce((max, r) => Math.max(max, r.sortOrder), -1);
    for (const v of vehicles) {
      const amount = remember.get(v.id);
      if (amount === undefined) continue;
      const province = v.registrationProvince;
      if (!province || !isOutOfProvince(province)) throw bad(`รถ ${v.chassis} จดกรุงเทพฯ - ไม่ต้องจำราคาจดต่างจังหวัด`);
      const vehicle = { isMoto: isMotorcycle(v.body), cc: num(v.cc as Prisma.Decimal | null), fuel: v.fuel, chassis: v.chassis, registrationProvince: province, body: v.body };
      if (suggestRate(rates, vehicle)) continue;
      const row = provinceRateRow(rates, vehicle, amount);
      sortOrder += 1;
      const created = await tx.serviceFeeRate.create({ data: { customerId, ...row, sortOrder } });
      rates.push(toRate(created));
      await writeAudit(tx, {
        entity: 'Customer',
        entityId: customerId,
        action: 'remember-province-rate',
        remark: `จำราคาจดจังหวัด${province} จากบิล ${invoiceNo} (รถ ${v.chassis})`,
        changes: { serviceFeeRate: { from: null, to: `${row.label} · ${province} · ${row.vehicleKind} · ${row.amount}` } },
      });
    }
  }

  // บิลกำหนดเอง (ผู้ใช้ 2026-09-29): งานเก่าที่ย้ายมาจากระบบเดิมซึ่งไม่มีข้อมูลรถในระบบนี้ / ขายสินค้า เช่น ขายรถออกจากบริษัท
  // บัญชีของบิล = บัญชีของลูกค้า ณ วันออกบิล (ไม่มีวันส่งงานของรถให้อิง) · เลขบิลรันชุดเดียวกับบิลรถของบัญชีนั้น
  async createCustomInvoice(dto: CreateCustomInvoiceDto, quotation?: QuotationInvoiceRef) {
    const invoiceNo = optionalText(dto?.invoiceNo, 'เลขที่บิล');
    if (!invoiceNo) throw bad('ต้องใส่เลขที่บิล');
    const issueDate = parseIsoDate(dto.issueDate, 'วันที่ออกบิล');
    const jobLabel = optionalText(dto.jobLabel, 'ชื่องาน') ?? '';
    if (typeof dto.customerId !== 'string') throw bad('ต้องระบุลูกค้า');
    const items = parseItems(dto.items);
    if (items.length === 0) throw bad('ต้องมีอย่างน้อย 1 บรรทัด');
    const whtOverride = parseWhtOverride(dto.whtRate);

    const customer = await this.prisma.customer.findUnique({ where: { id: dto.customerId }, include: { accountPeriods: { select: { account: true, effectiveFrom: true } } } });
    if (!customer) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
    if (customer.billingRequiresQuotation && !quotation) throw bad(QUOTATION_REQUIRED_ERROR);
    const issueIso = issueDate.toISOString().slice(0, 10);
    const account = accountOn(toPeriods(customer.accountPeriods ?? []), issueIso);
    const totals = computeInvoiceTotals({ lines: [], extras: [], items, terms: withWht(termsFor(account, toTerms(customer)), whtOverride), issueDate: issueIso });

    const create = (db: Pick<Prisma.TransactionClient, 'invoice'>) =>
      db.invoice.create({
        data: {
          createdById: currentUser()?.id ?? null, // ผู้ทำ (ผู้ใช้ 2026-10-15)
          invoiceNo,
          issueDate,
          dueDate: dueDateOf(issueDate, customer),
          account,
          customerId: customer.id,
          customerSnapshot: { name: customer.company || customer.name, branch: customer.branch, address: customer.address, taxId: customer.taxId, ...payeeSnapshot(account, customer) },
          jobLabel,
          ...(quotation ? { quotationId: quotation.quotationId, quotationNo: quotation.quotationNo, poNumber: quotation.poNumber } : {}),
          extras: [],
          vatRate: totals.vatRate,
          whtRate: totals.whtRate,
          feeTotal: totals.feeTotal,
          serviceTotal: totals.serviceTotal,
          goodsTotal: totals.goodsTotal,
          vatAmount: totals.vatAmount,
          whtAmount: totals.whtAmount,
          netTotal: totals.netTotal,
          items: { createMany: { data: items } },
        },
        include: INVOICE_INCLUDE,
      });

    let invoice;
    try {
      // ออกจากใบเสนอราคา: ตรวจ/ผูกใบเสนอราคาใน transaction เดียวกับการสร้างบิล (link ล็อกแถวใบเสนอราคาก่อน)
      invoice = quotation
        ? await this.prisma.$transaction(async (tx) => {
            await quotation.link(tx);
            return create(tx);
          })
        : await create(this.prisma);
    } catch (err) {
      if (isInvoiceNoConflict(err)) throw bad(`เลขที่บิล ${invoiceNo} ถูกใช้ไปแล้ว`);
      throw err;
    }
    return this.mapInvoice(invoice);
  }

  // --- งานอื่นๆ ในใบวางบิล (ผู้ใช้ 2026-10-07) ---------------------------------------------------------------
  // งานที่พร้อมวางบิล: งานโอน / ยกเลิกการใช้รถ / คัดแผ่นป้าย / ย้ายออก เมื่อรับใบเสร็จกลับแล้ว (returnedDate) และส่งงานลูกค้าแล้ว (deliveredDate -
  // ใบ DL จากหน้า Delivery ผู้ใช้ 2026-10-08: ทุกงานต้องส่งใบเสร็จให้ลูกค้าเซ็นรับก่อนวางบิล) และต่อภาษีเมื่อคืนเอกสารให้ลูกค้าแล้ว
  // (deliveredDate) - ต้องมีเจ้าของงาน (customerId) ไม่ถูกยกเลิก และไม่อยู่ในบิลที่ยังไม่ VOID (บิลที่ VOID แล้วงานกลับเข้าคิวเอง)
  // ใบเสนอราคา (ผู้ใช้ 2026-11-18): งานอื่นๆ ทุกแบบของลูกค้าที่เสร็จแล้ว (รับใบเสร็จ / ต่อภาษีชำระแล้ว) - เสนอราคาได้ก่อนส่งงาน
  // requireDelivered = ตอนออกใบวางบิลจากใบเสนอราคา ใช้กติกาเดียวกับคิววางบิล (ต้องมีใบ DL แล้ว)
  jobsForQuotation(customerId: string, opts: { ids?: Map<JobType, string[]>; requireDelivered?: boolean } = {}) {
    return this.loadJobs(this.prisma, { customerId, ids: opts.ids, allowUndelivered: !opts.requireDelivered });
  }

  private async loadJobs(db: Prisma.TransactionClient, opts: { customerId?: string; ids?: Map<JobType, string[]>; allowUndelivered?: boolean }) {
    const idsOf = (t: JobType) => (opts.ids ? { id: { in: opts.ids.get(t) ?? [] } } : {});
    const owner = opts.customerId ? { customerId: opts.customerId } : { customerId: { not: null } };
    const delivered = opts.allowUndelivered ? {} : { deliveredDate: { not: null } };
    const done = { ...owner, cancelledAt: null, returnedDate: { not: null }, ...delivered };
    const shape = {
      id: true,
      customerId: true,
      vehicleClass: true,
      chassis: true,
      brand: true,
      plateCategory: true,
      plateNumber: true,
      returnedDate: true,
      deliveredDate: true,
      receiptNo: true,
      receiptAmount: true,
      billTotal: true,
      noBillTotal: true,
      dutyAmount: true,
    } as const;
    type ShapeRow = {
      id: string;
      customerId: string | null;
      vehicleClass: string;
      chassis: string;
      brand: string;
      plateCategory: string;
      plateNumber: string;
      returnedDate: Date | null;
      deliveredDate: Date | null;
      receiptNo: string | null;
      receiptAmount: unknown;
      billTotal: unknown;
      noBillTotal: unknown;
      dutyAmount: unknown;
    };
    const fromShape = (type: JobType, r: ShapeRow, ownerName: string | null, variant: string | null): BillableJob => ({
      type,
      id: r.id,
      customerId: r.customerId!,
      vehicleClass: r.vehicleClass === 'MOTO' ? 'MOTO' : 'CAR',
      variant,
      chassis: r.chassis,
      plateText: plateOf(r),
      brand: r.brand,
      ownerName,
      doneDate: iso(r.returnedDate)!,
      deliveredDate: iso(r.deliveredDate) ?? '', // ว่าง = ยังไม่ส่งงาน (มีได้เฉพาะตอนดึงเข้าใบเสนอราคา)
      receiptNo: r.receiptNo,
      receiptAmount: num(r.receiptAmount),
      billTotal: Number(r.billTotal),
      noBillTotal: Number(r.noBillTotal),
      dutyAmount: Number(r.dutyAmount),
    });
    const [transfers, cancels, copies, moveOuts, renewals, plateChanges] = await Promise.all([
      !opts.ids || opts.ids.has('TRANSFER')
        ? db.vehicleTransfer.findMany({ where: { ...done, ...idsOf('TRANSFER') }, select: { ...shape, transferType: true, transferorName: true, transfereeName: true } })
        : [],
      !opts.ids || opts.ids.has('USE_CANCEL') ? db.vehicleUseCancellation.findMany({ where: { ...done, ...idsOf('USE_CANCEL') }, select: { ...shape, ownerName: true } }) : [],
      !opts.ids || opts.ids.has('PLATE_COPY') ? db.plateCopy.findMany({ where: { ...done, ...idsOf('PLATE_COPY') }, select: { ...shape, ownerName: true } }) : [],
      !opts.ids || opts.ids.has('MOVE_OUT') ? db.vehicleMoveOut.findMany({ where: { ...done, ...idsOf('MOVE_OUT') }, select: { ...shape, ownerName: true } }) : [],
      !opts.ids || opts.ids.has('TAX_RENEWAL')
        ? db.taxRenewal.findMany({
            where: { ...owner, cancelledAt: null, ...delivered, paymentDate: { not: null }, ...idsOf('TAX_RENEWAL') },
            select: { id: true, customerId: true, chassis: true, plateCategory: true, plateNumber: true, vehicleType: true, ownerName: true, deliveredDate: true, paymentDate: true, billTotal: true, noBillTotal: true },
          })
        : [],
      // เปลี่ยนเลขทะเบียน (ผู้ใช้ 2026-11-18): PlateSwap kind CHANGE - ได้ใบเสร็จ (returnedDate) + ส่งงานลูกค้าแล้ว (deliveredDate) เหมือนงานอื่น
      !opts.ids || opts.ids.has('PLATE_CHANGE')
        ? db.plateSwap.findMany({
            where: { ...done, kind: 'CHANGE', ...idsOf('PLATE_CHANGE') },
            select: {
              id: true,
              customerId: true,
              vehicleClass: true,
              oldChassis: true,
              oldBrand: true,
              oldOwnerName: true,
              oldPlateCategory: true,
              oldPlateNumber: true,
              newPlateCategory: true,
              newPlateNumber: true,
              returnedDate: true,
              deliveredDate: true,
              receiptNo: true,
              receiptAmount: true,
              billTotal: true,
              noBillTotal: true,
              noBillItems: true,
            },
          })
        : [],
    ]);
    const jobs: BillableJob[] = [
      ...transfers.map((r) => fromShape('TRANSFER', r, `${r.transferorName} → ${r.transfereeName}`, r.transferType)),
      ...cancels.map((r) => fromShape('USE_CANCEL', r, r.ownerName, null)),
      ...copies.map((r) => fromShape('PLATE_COPY', r, r.ownerName, null)),
      ...moveOuts.map((r) => fromShape('MOVE_OUT', r, r.ownerName, null)),
      ...renewals.map(
        (r): BillableJob => ({
          type: 'TAX_RENEWAL',
          id: r.id,
          customerId: r.customerId!,
          vehicleClass: isMotorcycle(r.vehicleType) ? 'MOTO' : 'CAR',
          variant: null,
          chassis: r.chassis,
          plateText: plateOf(r),
          // ต่อภาษีไม่มียี่ห้อ - ใช้ประเภทรถย่อ (รย.1 / รย.12) ให้พอดีช่องยี่ห้อในใบแนบ
          brand: r.vehicleType.split('-')[0].trim(),
          ownerName: r.ownerName,
          doneDate: iso(r.deliveredDate ?? r.paymentDate)!,
          deliveredDate: iso(r.deliveredDate) ?? '',
          receiptNo: null,
          receiptAmount: null,
          billTotal: Number(r.billTotal ?? 0),
          noBillTotal: Number(r.noBillTotal ?? 0),
          dutyAmount: 0,
        }),
      ),
      ...plateChanges.map((r): BillableJob => {
        // PlateSwap เก็บค่าอากรรวมอยู่ใน noBillTotal - แยกออกให้ตรงกับงานอื่น (ต้นทุน = No Bill + ค่าอากร เท่าเดิม)
        const duty = dutyAmountOf(Array.isArray(r.noBillItems) ? (r.noBillItems as unknown as FeeItem[]) : []);
        const newPlate = r.newPlateCategory && r.newPlateNumber ? `${r.newPlateCategory} ${r.newPlateNumber}` : '';
        return {
          type: 'PLATE_CHANGE',
          id: r.id,
          customerId: r.customerId!,
          vehicleClass: r.vehicleClass === 'MOTO' ? 'MOTO' : 'CAR',
          variant: null,
          chassis: r.oldChassis,
          // ทะเบียนที่ลูกค้าเห็นหลังงานเสร็จคือเลขใหม่ - แสดง "เดิม → ใหม่" ให้ตรวจได้
          plateText: [`${r.oldPlateCategory} ${r.oldPlateNumber}`, newPlate].filter(Boolean).join(' → '),
          brand: r.oldBrand,
          ownerName: r.oldOwnerName,
          doneDate: iso(r.returnedDate)!,
          deliveredDate: iso(r.deliveredDate) ?? '',
          receiptNo: r.receiptNo,
          receiptAmount: num(r.receiptAmount),
          billTotal: Number(r.billTotal),
          noBillTotal: Number(r.noBillTotal) - duty,
          dutyAmount: duty,
        };
      }),
    ];
    // งานที่อยู่ในบิลที่ยังไม่ VOID แล้ว (บอกเลขบิลไว้ให้ข้อความ error)
    const billed = new Map<string, string>();
    if (jobs.length) {
      const rows = await db.invoiceItem.findMany({
        where: { sourceType: { not: null }, sourceId: { in: jobs.map((j) => j.id) }, invoice: { status: { not: 'VOID' } } },
        select: { sourceType: true, sourceId: true, invoice: { select: { invoiceNo: true } } },
      });
      for (const r of rows) billed.set(`${r.sourceType}:${r.sourceId}`, r.invoice.invoiceNo);
      // งานที่ผูกกับใบเสนอราคาที่ออกเลขแล้ว (ผู้ใช้ 2026-11-18): วางบิลผ่านใบเสนอราคาใบนั้น ไม่อยู่ในคิวนี้ - บิลจากใบเสนอราคาเป็นบรรทัดกำหนดเอง
      // (ไม่มี sourceType บน InvoiceItem) จึงต้องดูจาก QuotationItem · ใบเสนอราคาถูกยกเลิก / ไม่อนุมัติ / ถูกแทนที่ = งานกลับเข้าคิวเอง
      const quoted = await db.quotationItem.findMany({
        where: { sourceType: { not: null }, sourceId: { in: jobs.map((j) => j.id) }, quotation: { status: { in: ['ISSUED', 'APPROVED'] } } },
        select: { sourceType: true, sourceId: true, quotation: { select: { quotationNo: true, invoices: { where: { status: { not: 'VOID' } }, select: { invoiceNo: true }, take: 1 } } } },
      });
      for (const r of quoted) {
        const key = `${r.sourceType}:${r.sourceId}`;
        if (!billed.has(key)) billed.set(key, r.quotation.invoices[0]?.invoiceNo ?? `ใบเสนอราคา ${r.quotation.quotationNo ?? ''}`.trim());
      }
    }
    // งานที่ปิดงาน - วางบิลนอกระบบแล้ว (JobBillingClosure) ไม่อยู่ในคิวและลงบิลในระบบไม่ได้จนกว่า ADMIN เปิดกลับ
    const closed = new Map<string, string>();
    if (jobs.length) {
      const rows = await db.jobBillingClosure.findMany({ where: { jobId: { in: jobs.map((j) => j.id) } }, select: { jobType: true, jobId: true, note: true } });
      for (const r of rows) closed.set(`${r.jobType}:${r.jobId}`, r.note);
    }
    return jobs.map((j) => ({ ...j, billedInvoiceNo: billed.get(`${j.type}:${j.id}`) ?? null, closedNote: closed.get(`${j.type}:${j.id}`) ?? null }));
  }

  // คิวงานอื่นๆ รอวางบิล จัดกลุ่มตามลูกค้า พร้อมราคาค่าบริการที่ระบบเสนอ (จากตารางราคาของลูกค้า) - ไม่มีราคาที่ตรง = เสนอ null ให้บัญชีกรอกเอง
  async otherJobsQueue() {
    const [all, numbers] = await Promise.all([this.loadJobs(this.prisma, {}), this.nextInvoiceNumbers()]);
    const waiting = all.filter((j) => !j.billedInvoiceNo && j.closedNote === null);
    const customerIds = [...new Set(waiting.map((j) => j.customerId))];
    const customers = await this.prisma.customer.findMany({
      where: { id: { in: customerIds } },
      orderBy: { name: 'asc' },
      include: { jobFeeRates: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }, accountPeriods: { select: { account: true, effectiveFrom: true } } },
    });
    const today = bangkokToday();
    return {
      ...numbers,
      customers: customers.map((c) => {
        const rates = c.jobFeeRates.map(toJobRate);
        return {
          id: c.id,
          name: c.name,
          company: c.company,
          branch: c.branch,
          address: c.address,
          taxId: c.taxId,
          account: accountOn(toPeriods(c.accountPeriods ?? []), today),
          terms: termsWithCredit(c),
          rates,
          jobs: waiting
            .filter((j) => j.customerId === c.id)
            .sort((a, b) => a.doneDate.localeCompare(b.doneDate) || a.plateText.localeCompare(b.plateText))
            .map((j) => {
              const fee = feeOf(j);
              const rate = matchJobRate(rates, { jobType: j.type, vehicleClass: j.vehicleClass, variant: j.variant });
              const warnings: string[] = [];
              if (fee.source === 'ESTIMATE') warnings.push('ยังไม่มียอดใบเสร็จจริง ใช้ยอด Bill ที่ระบบคิดไว้ตอนยื่นแทน');
              if (fee.source === 'RECEIPT' && round2(j.billTotal) !== fee.amount && j.billTotal > 0) {
                warnings.push(`ใบเสร็จ ${fee.amount} ไม่ตรงกับยอด Bill ที่ระบบคิดไว้ ${round2(j.billTotal)}`);
              }
              if (!rate) warnings.push(`ยังไม่ได้ตั้งราคาค่าบริการ${JOB_LABEL[j.type]}ของลูกค้ารายนี้`);
              const suggestedServiceFee = rate ? suggestedJobServiceFee(rate, fee.amount) : null;
              if (rate?.includesReceipt && suggestedServiceFee === null) {
                warnings.push(`ราคาเหมา ${rate.amount} ต่ำกว่าค่าธรรมเนียม ${fee.amount} คิดค่าบริการไม่ได้ กรุณากรอกเอง`);
              }
              if (fee.amount <= 0 && !rate) warnings.push('ไม่มียอดให้วางบิล');
              return {
                ...j,
                billedInvoiceNo: undefined,
                typeLabel: JOB_LABEL[j.type],
                fee: fee.amount,
                feeSource: fee.source,
                suggestedRateId: rate?.id ?? null,
                suggestedServiceFee,
                suggestedServiceLabel: rate?.label ?? '',
                warnings,
              };
            }),
        };
      }),
    };
  }

  // ตารางราคาค่าบริการงานอื่นๆ ของลูกค้า (ใช้ตั้งราคาล่วงหน้าได้แม้ยังไม่มีงานค้าง)
  async getJobRates(customerId: string) {
    const customer = await this.prisma.customer.findUnique({ where: { id: customerId }, select: { id: true } });
    if (!customer) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
    return (await this.prisma.jobFeeRate.findMany({ where: { customerId }, orderBy: { sortOrder: 'asc' } })).map(toJobRate);
  }

  // บันทึกตารางราคาทั้งชุด (แทนที่ของเดิม ลำดับในรายการ = ลำดับที่ใช้จับคู่) - เปลี่ยนราคาไม่กระทบบิลที่ออกไปแล้ว (บิลเก็บเป็นยอด)
  async replaceJobRates(customerId: string, dto: { rates?: unknown; remark?: unknown }) {
    if (!Array.isArray(dto?.rates)) throw bad('rates ต้องเป็นรายการ');
    const remark = requireRemark(dto?.remark, 'กรุณาระบุเหตุผลที่แก้ตารางราคา');
    const rows = (dto.rates as Array<Record<string, unknown>>).map((r, i) => {
      const row = `แถวที่ ${i + 1}: `;
      if (!isJobType(r?.jobType)) throw bad(`${row}ประเภทงานไม่ถูกต้อง`);
      const vehicleClass = typeof r.vehicleClass === 'string' && (JOB_RATE_VEHICLE_CLASSES as readonly string[]).includes(r.vehicleClass) ? r.vehicleClass : null;
      if (!vehicleClass) throw bad(`${row}ชนิดรถต้องเป็น CAR, MOTO หรือ ANY`);
      const variant = r.variant === null || r.variant === undefined || r.variant === '' ? null : r.variant;
      if (variant !== null && (r.jobType !== 'TRANSFER' || !(TRANSFER_VARIANTS as readonly unknown[]).includes(variant))) {
        throw bad(`${row}แบบงานระบุได้เฉพาะงานโอน (OWNER, INSPECTION หรือ MOVE_IN)`);
      }
      const amount = parseMoney(r.amount, `${row}ราคา`);
      if (amount <= 0) throw bad(`${row}ราคาต้องมากกว่า 0`);
      return {
        customerId,
        jobType: r.jobType,
        vehicleClass,
        variant: variant as string | null,
        label: optionalText(r.label, `${row}ข้อความต่อท้าย`) ?? '',
        amount,
        includesReceipt: r.includesReceipt === true,
        sortOrder: i,
      };
    });
    const exists = await this.prisma.customer.findUnique({ where: { id: customerId }, select: { id: true } });
    if (!exists) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.jobFeeRate.findMany({ where: { customerId }, orderBy: { sortOrder: 'asc' }, select: { jobType: true, vehicleClass: true, variant: true, label: true, amount: true, includesReceipt: true } });
      await tx.jobFeeRate.deleteMany({ where: { customerId } });
      if (rows.length) await tx.jobFeeRate.createMany({ data: rows });
      await writeAudit(tx, {
        entity: 'Customer',
        entityId: customerId,
        action: 'job-rates',
        remark,
        changes: { 'ราคาค่าบริการงานอื่นๆ': { from: before.map((b) => ({ ...b, amount: Number(b.amount) })), to: rows.map(({ customerId: _c, sortOrder: _s, ...rest }) => rest) } },
      });
    });
    return this.getJobRates(customerId);
  }

  // ล็อกแถวงานที่เลือก (เรียงชื่อตารางกัน deadlock) อ่านใต้ล็อก ตรวจว่าเป็นของลูกค้านี้ พร้อมวางบิล และยังไม่อยู่ในบิลที่ใช้อยู่
  // แล้วสร้างบรรทัดบิล - ใช้ทั้งบิลงานอื่นอย่างเดียว (createJobInvoice) และบิลรถที่พ่วงงานอื่น (createInvoice, ผู้ใช้ 2026-10-07)
  // ผู้เรียกที่ล็อกแถวรถด้วยต้องล็อกรถก่อนเรียกเสมอ (ลำดับล็อกคงที่: Vehicle -> ตารางงานตามชื่อ)
  private async lockAndBuildJobItems(tx: Prisma.TransactionClient, customerId: string, picks: JobPick[], firstSortOrder: number): Promise<JobItem[]> {
    if (picks.length === 0) return [];
    const ids = new Map<JobType, string[]>();
    for (const p of picks) ids.set(p.type, [...(ids.get(p.type) ?? []), p.id]);
    for (const [type, list] of [...ids.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      // ชื่อตารางมาจาก JOB_TABLE (ค่าคงที่) ไม่ใช่ข้อมูลจากผู้ใช้
      await tx.$queryRawUnsafe(`SELECT "id" FROM "${JOB_TABLE[type]}" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, list);
    }
    const loaded = await this.loadJobs(tx, { customerId, ids });
    const byKey = new Map(loaded.map((j) => [`${j.type}:${j.id}`, j]));
    const items: JobItem[] = [];
    for (const p of picks) {
      const job = byKey.get(`${p.type}:${p.id}`);
      if (!job) throw bad(`${JOB_LABEL[p.type]}บางงานไม่พร้อมวางบิล (ถูกยกเลิก ยังไม่รับใบเสร็จกลับ หรือไม่ใช่ของลูกค้ารายนี้) กรุณาโหลดรายการใหม่`);
      const target = job.plateText || job.chassis;
      if (job.billedInvoiceNo) throw bad(`${JOB_LABEL[job.type]} ${target} อยู่ในบิล ${job.billedInvoiceNo} แล้ว`);
      if (job.closedNote !== null) throw bad(`${JOB_LABEL[job.type]} ${target} ปิดงาน (วางบิลนอกระบบ) ไปแล้ว`);
      const fee = feeOf(job).amount;
      if (fee <= 0 && p.serviceFee <= 0) throw bad(`${JOB_LABEL[job.type]} ${target} ไม่มียอดให้วางบิล`);
      items.push(...jobItems(job, p.serviceFee, fee, p.serviceLabel, firstSortOrder + items.length));
    }
    return items;
  }

  // ออกบิลจากงานอื่นๆ (ผู้ใช้ 2026-10-07): server คิดค่าธรรมเนียมจากใบเสร็จของงานเอง รับเฉพาะค่าบริการจากหน้าจอ (บัญชีแก้ได้)
  // ล็อกแถวงานก่อนอ่าน แล้วตรวจว่ายังไม่อยู่ในบิลที่ใช้อยู่ - กันงานเดียวขึ้น 2 บิลจากสองเครื่องพร้อมกัน
  async createJobInvoice(dto: {
    customerId?: unknown;
    invoiceNo?: unknown;
    issueDate?: unknown;
    jobLabel?: unknown;
    whtRate?: unknown;
    jobs?: unknown;
  }) {
    const invoiceNo = optionalText(dto?.invoiceNo, 'เลขที่บิล');
    if (!invoiceNo) throw bad('ต้องใส่เลขที่บิล');
    const issueDate = parseIsoDate(dto.issueDate, 'วันที่ออกบิล');
    if (typeof dto.customerId !== 'string') throw bad('ต้องระบุลูกค้า');
    const whtOverride = parseWhtOverride(dto.whtRate);
    const picks = parseJobPicks(dto.jobs);
    if (picks.length === 0) throw bad('ต้องเลือกงานอย่างน้อย 1 งาน');

    const customer = await this.prisma.customer.findUnique({ where: { id: dto.customerId }, include: { accountPeriods: { select: { account: true, effectiveFrom: true } } } });
    if (!customer) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
    if (customer.billingRequiresQuotation) throw bad(QUOTATION_REQUIRED_ERROR);
    if (await this.prisma.invoice.findUnique({ where: { invoiceNo }, select: { id: true } })) throw bad(`เลขที่บิล ${invoiceNo} ถูกใช้ไปแล้ว`);
    const issueIso = issueDate.toISOString().slice(0, 10);
    const account = accountOn(toPeriods(customer.accountPeriods ?? []), issueIso);
    const jobLabel = optionalText(dto.jobLabel, 'ชื่องาน') ?? jobTypeLabels(picks);

    let invoice;
    try {
      invoice = await this.prisma.$transaction(
        async (tx) => {
          const items = await this.lockAndBuildJobItems(tx, customer.id, picks, 0);
          const totals = computeInvoiceTotals({ lines: [], extras: [], items, terms: withWht(termsFor(account, toTerms(customer)), whtOverride), issueDate: issueIso });
          return tx.invoice.create({
            data: {
              createdById: currentUser()?.id ?? null, // ผู้ทำ (ผู้ใช้ 2026-10-15)
              invoiceNo,
              issueDate,
              dueDate: dueDateOf(issueDate, customer),
              account,
              customerId: customer.id,
              customerSnapshot: { name: customer.company || customer.name, branch: customer.branch, address: customer.address, taxId: customer.taxId, ...payeeSnapshot(account, customer) },
              jobLabel,
              extras: [],
              vatRate: totals.vatRate,
              whtRate: totals.whtRate,
              feeTotal: totals.feeTotal,
              serviceTotal: totals.serviceTotal,
              goodsTotal: totals.goodsTotal,
              vatAmount: totals.vatAmount,
              whtAmount: totals.whtAmount,
              netTotal: totals.netTotal,
              items: { createMany: { data: items } },
            },
            include: INVOICE_INCLUDE,
          });
        },
        { timeout: 20_000 },
      );
    } catch (err) {
      if (isInvoiceNoConflict(err)) throw bad(`เลขที่บิล ${invoiceNo} ถูกใช้ไปแล้ว`);
      throw err;
    }
    return this.mapInvoice(invoice);
  }

  // เลขบิลถัดไปของแต่ละบัญชี (หน้าบิลกำหนดเองใช้ ไม่ต้องโหลดคิวรถทั้งหมด)
  async nextInvoiceNumbers() {
    const [lastInvoice, lastPersonal] = await Promise.all([
      this.prisma.invoice.findFirst({ where: { account: 'COMPANY' }, orderBy: { createdAt: 'desc' }, select: { invoiceNo: true } }),
      this.prisma.invoice.findFirst({ where: { account: 'PERSONAL' }, orderBy: { createdAt: 'desc' }, select: { invoiceNo: true } }),
    ]);
    return {
      suggestedInvoiceNo: nextInvoiceNo(lastInvoice?.invoiceNo ?? null),
      suggestedPersonalInvoiceNo: nextInvoiceNo(lastPersonal?.invoiceNo ?? null),
      lastInvoiceNo: lastInvoice?.invoiceNo ?? null,
      lastPersonalInvoiceNo: lastPersonal?.invoiceNo ?? null,
    };
  }

  // บิลใบเดียว (หน้าแก้บิลกำหนดเองโหลดมาใส่ฟอร์ม)
  async getInvoice(id: string) {
    return this.mapInvoice(await this.invoiceWithLines(id));
  }

  // บิลรอรับเงินทุกใบ + ประวัติ (รับเงินแล้ว / ยกเลิก) ใหม่สุดทีละ 200 ใบ (พบ 2026-09-27: เดิมจำกัด 200 ใบรวมทุกสถานะ
  // บิลค้างรับเงินเก่าหลุดจากหน้าจอ กดรับเงิน/ยกเลิกไม่ได้ และยอดรอรับเงินต่ำกว่าหน้าภาพรวม)
  // offset = ข้ามประวัติไปกี่ใบ สำหรับปุ่ม "โหลดเพิ่ม" (ส่งกลับเฉพาะประวัติ), limit = ขนาดหน้าประวัติ สูงสุด 1,000
  // ใช้ตอนโหลดใหม่หลังรับเงิน/ยกเลิกให้ได้เท่าที่เปิดดูอยู่ - outstanding = บิล ISSUED ทั้งหมด ตรงกับหน้าภาพรวม
  // customerId = เฉพาะบิลของเจ้าของงานรายเดียว (ผู้ใช้ 2026-11-30) กรองที่นี่เพราะประวัติโหลดทีละหน้า - outstanding เป็นของรายนั้นด้วย
  async listInvoices(params: { offset?: string; limit?: string; customerId?: string } = {}) {
    const owner = params.customerId ? { customerId: params.customerId } : {};
    const pageSize = Math.min(1000, Math.max(1, Number.parseInt(params.limit ?? String(INVOICE_HISTORY_PAGE), 10) || INVOICE_HISTORY_PAGE));
    const offset = Math.max(0, Number.parseInt(params.offset ?? '0', 10) || 0);
    const orderBy = [{ issueDate: 'desc' as const }, { createdAt: 'desc' as const }];
    // อ่านทั้ง 3 ใน snapshot เดียวกัน (พบ 2026-09-27): อ่านแยกกันแล้วมีคนกดรับเงิน/ยกเลิกบิลระหว่างนั้น บิลใบเดียวมา 2 แถว
    // (รอรับเงิน + ประวัติ) และยอดรอรับเงินไม่ตรงกับรายการ - อ่านอย่างเดียวใน RepeatableRead ไม่มี serialization error
    const { issued, history, outstanding, audits } = await this.prisma.$transaction(
      async (tx) => {
        const issued = offset === 0 ? await tx.invoice.findMany({ where: { status: 'ISSUED', ...owner }, orderBy, include: INVOICE_INCLUDE }) : [];
        const history = await tx.invoice.findMany({
          where: { status: { not: 'ISSUED' }, ...owner },
          orderBy,
          skip: offset,
          take: pageSize + 1, // เกินมา 1 ใบ = ยังมีหน้าถัดไป
          include: INVOICE_INCLUDE,
        });
        const outstanding = await tx.invoice.aggregate({ where: { status: 'ISSUED', ...owner }, _count: { _all: true }, _sum: { netTotal: true } });
        // จำนวนประวัติแก้/ยกเลิก/ย้อนรับเงินของแต่ละใบ (AuditLog) - หน้าจอแสดงปุ่ม "ประวัติ" เฉพาะใบที่มี
        const ids = [...issued, ...history].map((i) => i.id);
        const audits = ids.length
          ? await tx.auditLog.groupBy({ by: ['entityId'], where: { entity: 'Invoice', entityId: { in: ids } }, _count: { _all: true } })
          : [];
        return { issued, history, outstanding, audits };
      },
      { isolationLevel: 'RepeatableRead', timeout: 20_000 }, // บิลรอรับเงินหลายร้อยใบพร้อมรายการรถ เกิน 5 วินาทีตั้งต้นได้
    );
    const historyCount = new Map(audits.map((a) => [a.entityId, a._count._all]));
    // กันไว้อีกชั้น: บิลที่มาทั้ง 2 ชุดใช้แถวประวัติ (สถานะใหม่กว่า) ไม่ให้แถวรอรับเงินเก่ายังมีปุ่มรับเงิน/ยกเลิก
    const page = history.slice(0, pageSize);
    const historyIds = new Set(page.map((i) => i.id));
    const invoices = [...issued.filter((i) => !historyIds.has(i.id)), ...page].sort(
      (a, b) => b.issueDate.getTime() - a.issueDate.getTime() || b.createdAt.getTime() - a.createdAt.getTime(),
    );
    return {
      invoices: invoices.map((i) => this.mapInvoice(i, historyCount.get(i.id) ?? 0)),
      hasMore: history.length > pageSize,
      outstanding: { count: outstanding._count._all, total: round2(Number(outstanding._sum.netTotal ?? 0)) },
    };
  }

  // ลูกค้าที่มีใบวางบิลหรือใบกำกับในระบบ (รวมใบที่ยกเลิก) - ตัวเลือกกรอง "เจ้าของงาน" ของทั้งสองหน้า
  async documentCustomers() {
    const rows = await this.prisma.customer.findMany({
      where: { OR: [{ invoices: { some: {} } }, { taxInvoices: { some: {} } }] },
      select: { id: true, name: true, company: true, branch: true, _count: { select: { invoices: true, taxInvoices: true } } },
    });
    return {
      customers: rows
        .map((c) => ({ id: c.id, name: c.company || c.name, branch: c.branch, invoices: c._count.invoices, taxInvoices: c._count.taxInvoices }))
        .sort((a, b) => a.name.localeCompare(b.name, 'th')),
    };
  }

  // บันทึกรับเงิน: วันที่รับเงินต้องไม่ก่อนวันออกบิลและไม่เกินวันนี้ตามเวลาไทย (พบ 2026-09-27: วันที่ผิดทำให้เงินเข้า/วันเก็บเงิน
  // ของลูกค้าในหน้าภาพรวมเพี้ยน และบิลที่รับเงินแล้วยังแก้ไม่ได้) เปลี่ยนสถานะแบบมีเงื่อนไข ISSUED -> PAID
  // กันกดรับเงินกับยกเลิกบิลใบเดียวกันพร้อมกันจาก 2 หน้าจอ (ใครบันทึกก่อนได้ อีกคนได้ข้อความว่าบิลเปลี่ยนสถานะแล้ว)
  // สถานะไม่ตรงกับที่ต้องการ = หน้าจอเก่า (อีกหน้าจอเปลี่ยนไปก่อน) ตอบ 409 ให้หน้ารายการบิลโหลดใหม่ - ใช้เหมือนกันทั้ง
  // รับเงิน / ยกเลิกบิล / ยกเลิกการรับเงิน / แก้บิล (พบ 2026-09-27: เดิมตอบ 400 หน้าจอไม่โหลดใหม่ บิลค้างสถานะเก่าพร้อมปุ่มเดิม)
  async markPaid(id: string, dto: { paidDate?: unknown; taxInvoiceNo?: unknown }) {
    const paidDate = parseIsoDate(dto?.paidDate, 'วันที่รับเงิน');
    const taxInvoiceNo = optionalText(dto.taxInvoiceNo, 'เลขที่ใบกำกับภาษี');
    const invoice = await this.prisma.invoice.findUnique({
      where: { id },
      select: { status: true, issueDate: true, account: true, vatRate: true, taxInvoices: { where: { status: 'ISSUED' }, select: { taxInvoiceNo: true } } },
    });
    if (!invoice) throw new NotFoundException({ error: 'ไม่พบบิล' });
    if (invoice.status !== 'ISSUED') throw conflict('บันทึกรับเงินได้เฉพาะบิลที่รอรับเงิน');
    // ออกใบกำกับก่อนรับเงินไปแล้ว (ผู้ใช้ 2026-10-15, ยามาฮ่า): บันทึกแค่วันที่รับเงิน เลข TV คงเป็นใบในระบบเสมอ (ไม่รับเลขที่พิมพ์มา)
    const advanceTv = invoice.taxInvoices?.[0] ?? null;
    // เปิดใช้ใบกำกับในระบบแล้ว (ผู้ใช้ 2026-09-28): บิลบัญชีบริษัทที่มี VAT ต้องรับเงินพร้อมออกใบกำกับ - กันเลข TV จาก Google Sheet ชนกับเลขในระบบ
    if (!advanceTv && invoice.account === 'COMPANY' && Number(invoice.vatRate) > 0 && (await this.prisma.taxInvoiceSeries.count()) > 0) {
      throw bad('บิลนี้ต้องใช้ "รับเงิน + ออกใบกำกับ" (เปิดใช้ใบกำกับภาษีในระบบแล้ว)');
    }
    const paidIso = paidDate.toISOString().slice(0, 10);
    const issuedIso = invoice.issueDate.toISOString().slice(0, 10);
    if (paidIso < issuedIso) throw bad(`วันที่รับเงินต้องไม่ก่อนวันที่ออกบิล (${dmy(issuedIso)})`);
    if (paidIso > bangkokToday()) throw bad('วันที่รับเงินต้องไม่เกินวันนี้');
    const { count } = await this.prisma.invoice.updateMany({
      where: { id, status: 'ISSUED' },
      data: { status: 'PAID', paidDate, paidById: currentUser()?.id ?? null, taxInvoiceNo: advanceTv ? advanceTv.taxInvoiceNo : taxInvoiceNo },
    });
    if (count === 0) throw conflict('บันทึกรับเงินได้เฉพาะบิลที่รอรับเงิน');
    return this.mapInvoice(await this.invoiceWithLines(id));
  }

  // ยกเลิกบิล - รถทุกคันในบิลกลับเข้าคิวรอวางบิล ยกเลิกได้เฉพาะบิลที่ยังไม่รับเงิน (เปลี่ยนสถานะแบบมีเงื่อนไขเหมือน markPaid)
  // บันทึกประวัติ (AuditLog) ว่าใครยกเลิก - ช่อง voidReason บนบิลเก็บแค่เหตุผล (ผู้ใช้ 2026-09-27: ทุกการยกเลิกต้องมีประวัติ)
  async voidInvoice(id: string, dto: { reason?: unknown }) {
    const voidReason = optionalText(dto?.reason, 'เหตุผล');
    if (!voidReason) throw bad('ต้องใส่เหตุผลที่ยกเลิกบิล');
    const invoice = await this.prisma.invoice.findUnique({ where: { id }, select: { status: true, taxInvoices: { where: { status: 'ISSUED' }, select: { taxInvoiceNo: true } } } });
    if (!invoice) throw new NotFoundException({ error: 'ไม่พบบิล' });
    if (invoice.status !== 'ISSUED') throw conflict('ยกเลิกได้เฉพาะบิลที่ยังไม่รับเงิน');
    assertNoActiveTaxInvoice(invoice.taxInvoices, 'ยกเลิกบิล');
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.invoice.updateMany({ where: { id, status: 'ISSUED' }, data: { status: 'VOID', voidReason } });
      if (count === 0) throw conflict('ยกเลิกได้เฉพาะบิลที่ยังไม่รับเงิน');
      await writeAudit(tx, { entity: 'Invoice', entityId: id, action: 'void', remark: voidReason, changes: { status: { from: 'ISSUED', to: 'VOID' } } });
    });
    return this.mapInvoice(await this.invoiceWithLines(id));
  }

  // ยกเลิกการรับเงิน (ผู้ใช้ 2026-09-27): ADMIN / ACCOUNTANT (access-policy.ts) ย้อนบิลที่รับเงินแล้วกลับเป็นรอรับเงิน พร้อมเหตุผล
  // ใช้กับกดรับเงินผิดใบ / วันที่รับเงินผิด / เลข TV ผิด - ล้างวันที่รับเงินและเลข TV (ค่าเดิมเก็บในประวัติ) แล้วบันทึกรับเงินใหม่
  // หรือแก้/ยกเลิกบิลต่อได้ตามปกติ · เปลี่ยนสถานะแบบมีเงื่อนไข PAID เหมือน markPaid กันกดพร้อมกัน 2 หน้าจอ
  async unpayInvoice(id: string, dto: { remark?: unknown }) {
    const remark = requireRemark(dto?.remark, 'กรุณาระบุเหตุผลที่ยกเลิกการรับเงิน');
    const invoice = await this.prisma.invoice.findUnique({ where: { id }, select: { status: true, paidDate: true, taxInvoiceNo: true } });
    if (!invoice) throw new NotFoundException({ error: 'ไม่พบบิล' });
    if (invoice.status !== 'PAID') throw conflict('ยกเลิกการรับเงินได้เฉพาะบิลที่รับเงินแล้ว');
    // ใบกำกับที่ออกในระบบแล้วห้ามล้างเลขทิ้ง (เลขต้องไม่หาย) - ต้องยกเลิกใบกำกับพร้อมเหตุผลแทน ซึ่งย้อนบิลกลับเป็นรอรับเงินให้เอง
    // ยกเว้นใบที่ออกก่อนรับเงิน (ผู้ใช้ 2026-10-15): วันที่รับเงินไม่ได้อยู่บนใบกำกับ ย้อนการรับเงินได้ บิลกลับเป็นรอรับเงินโดยใบกำกับยังอยู่
    const activeTv = await this.prisma.taxInvoice.findFirst({ where: { invoiceId: id, status: 'ISSUED' }, select: { taxInvoiceNo: true, beforePayment: true } });
    if (activeTv && !activeTv.beforePayment) throw bad(`บิลนี้มีใบกำกับ ${activeTv.taxInvoiceNo} ในระบบ - ใช้ "ยกเลิกใบกำกับ" แทน`);
    const keepTvNo = activeTv ? invoice.taxInvoiceNo : null;
    await this.prisma.$transaction(async (tx) => {
      // เงื่อนไขรวมวันที่/เลข TV ที่อ่านมา: ประวัติต้องตรงกับค่าที่ถูกล้างจริง
      const { count } = await tx.invoice.updateMany({
        where: { id, status: 'PAID', paidDate: invoice.paidDate, taxInvoiceNo: invoice.taxInvoiceNo },
        data: { status: 'ISSUED', paidDate: null, paidById: null, taxInvoiceNo: keepTvNo },
      });
      if (count === 0) throw conflict('บิลนี้เปลี่ยนสถานะไปแล้ว กรุณาโหลดรายการใหม่');
      await writeAudit(tx, {
        entity: 'Invoice',
        entityId: id,
        action: 'unpay',
        remark,
        changes: {
          status: { from: 'PAID', to: 'ISSUED' },
          paidDate: { from: invoice.paidDate, to: null },
          ...(keepTvNo ? {} : { taxInvoiceNo: { from: invoice.taxInvoiceNo, to: null } }),
        },
      });
    });
    return this.mapInvoice(await this.invoiceWithLines(id));
  }
  // แก้บิลที่ยังไม่รับเงินโดยใช้เลขที่เดิม (ผู้ใช้ 2026-09-27 เลือกแบบนี้แทนยกเลิกแล้วออกเลขใหม่ ซึ่งทำให้เลข IV กระโดด)
  // แก้ได้: วันที่ออกบิล ชื่องาน ค่าใช้จ่ายอื่นๆ ยอดรายคัน (ค่าใบเสร็จ/ค่าดำเนินการ/ข้อความต่อท้าย/ยอดหัก) เอารถออกจากบิล
  // (รถกลับเข้าคิวรอวางบิล ต้องเหลืออย่างน้อย 1 คัน) และดึงข้อมูลรถล่าสุดลงบิลรายคัน (refreshLineIds: ทะเบียน / เลขที่ใบเสร็จ
  // ที่แก้หลังออกบิล พิมพ์ตามจริงได้โดยไม่ต้องยกเลิกบิล) - เพิ่มรถเข้าบิลเดิมไม่ได้ ออกบิลใหม่แทน
  // ยอดคำนวณใหม่ฝั่ง server ด้วยอัตรา VAT / หัก ณ ที่จ่ายเดิมของบิล เว้นแต่ applyCurrentTerms = ใช้เงื่อนไขปัจจุบันของลูกค้า ณ วันออกบิล
  // ข้อมูลลูกค้าบนบิล (customerSnapshot) และเลขที่บิลไม่เปลี่ยน · เหตุผลบังคับ + ค่าก่อน/หลังลง AuditLog
  // ล็อกแถวบิลก่อนอ่าน กันแก้พร้อมรับเงิน/ยกเลิก/แก้จากอีกหน้าจอ - หน้าจอเก่า (updatedAt ไม่ตรง / สถานะเปลี่ยน) ตอบ 409
  async updateInvoice(id: string, dto: UpdateInvoiceDto) {
    const remark = requireRemark(dto?.remark, 'กรุณาระบุเหตุผลที่แก้ไขบิล');
    const issueDate = dto.issueDate === undefined ? undefined : parseIsoDate(dto.issueDate, 'วันที่ออกบิล');
    // ชื่องานว่างได้เฉพาะบิลที่ไม่มีรถ (บิลกำหนดเอง) - ตรวจใน transaction หลังรู้ว่าบิลเหลือรถหรือไม่
    const jobLabel = dto.jobLabel === undefined ? undefined : (optionalText(dto.jobLabel, 'ชื่องาน') ?? '');
    const extras = dto.extras === undefined ? undefined : parseExtras(dto.extras);
    if (dto.lines !== undefined && !Array.isArray(dto.lines)) throw bad('lines ต้องเป็นรายการ');
    const updates = new Map<string, LineAmounts>();
    for (const l of (dto.lines ?? []) as Array<Record<string, unknown>>) {
      if (typeof l?.id !== 'string') throw bad('รายการรถไม่ถูกต้อง');
      if (updates.has(l.id)) throw bad('มีรถซ้ำในรายการที่แก้');
      updates.set(l.id, parseLineAmounts(l));
    }
    if (dto.removeLineIds !== undefined && (!Array.isArray(dto.removeLineIds) || dto.removeLineIds.some((x) => typeof x !== 'string'))) {
      throw bad('removeLineIds ต้องเป็นรายการ id');
    }
    const removeIds = new Set((dto.removeLineIds ?? []) as string[]);
    if ([...removeIds].some((rid) => updates.has(rid))) throw bad('รถคันเดียวกันแก้ยอดและเอาออกจากบิลพร้อมกันไม่ได้');
    if (dto.refreshLineIds !== undefined && (!Array.isArray(dto.refreshLineIds) || dto.refreshLineIds.some((x) => typeof x !== 'string'))) {
      throw bad('refreshLineIds ต้องเป็นรายการ id');
    }
    const refreshIds = new Set((dto.refreshLineIds ?? []) as string[]);
    if ([...refreshIds].some((rid) => removeIds.has(rid))) throw bad('รถคันเดียวกันดึงข้อมูลล่าสุดและเอาออกจากบิลพร้อมกันไม่ได้');
    const swapExclusions = parseSwapExclusions(dto.swapExclusions);
    if ([...swapExclusions.keys()].some((lid) => removeIds.has(lid))) throw bad('รถคันเดียวกันแก้ใบเสร็จรถเก่าและเอาออกจากบิลพร้อมกันไม่ได้');
    const applyCurrentTerms = dto.applyCurrentTerms === true;
    const expectedUpdatedAt = typeof dto.expectedUpdatedAt === 'string' ? dto.expectedUpdatedAt : null;
    const nextItemsInput = dto.items === undefined ? undefined : parseItems(dto.items);
    const whtOverride = parseWhtOverride(dto.whtRate);

    await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${id} FOR UPDATE`;
        const invoice = await tx.invoice.findUnique({ where: { id }, include: INVOICE_INCLUDE });
        if (!invoice) throw new NotFoundException({ error: 'ไม่พบบิล' });
        // เทียบ updatedAt ก่อนสถานะ และสถานะไม่ใช่รอรับเงินก็ตอบ 409 (พบ 2026-09-27: เดิมตอบ 400 หน้ารายการบิลไม่โหลดใหม่
        // บิลที่อีกคนเพิ่งรับเงินยังแสดงรอรับเงินพร้อมปุ่มแก้ไข)
        if (expectedUpdatedAt && invoice.updatedAt.toISOString() !== expectedUpdatedAt) {
          throw conflict('บิลนี้ถูกแก้ไขหรือเปลี่ยนสถานะไปแล้ว กรุณาเปิดหน้าแก้ใหม่');
        }
        if (invoice.status !== 'ISSUED') throw conflict('แก้ไขได้เฉพาะบิลที่ยังไม่รับเงิน');
        assertNoActiveTaxInvoice(invoice.taxInvoices, 'แก้บิล');
        const byId = new Map(invoice.lines.map((l) => [l.id, l]));
        if ([...updates.keys(), ...removeIds, ...refreshIds, ...swapExclusions.keys()].some((lid) => !byId.has(lid))) throw bad('รถบางคันไม่อยู่ในบิลนี้แล้ว กรุณาเปิดหน้าแก้ใหม่');
        const kept = invoice.lines.filter((l) => !removeIds.has(l.id));
        // บรรทัดที่มาจากงานอื่นๆ (sourceType) แก้ที่นี่ไม่ได้ - คงไว้เสมอ ส่วน items ที่ส่งมาแทนที่เฉพาะบรรทัดที่พิมพ์เอง
        // เอางานออกจากบิล / แก้ราคา = ยกเลิกบิลแล้วออกใหม่ (งานกลับเข้าคิวเอง) เพราะบรรทัดนี้ผูกกับงานที่ต้องกันวางบิลซ้ำ
        const sourceRows = invoice.items.filter((it) => it.sourceType);
        const sourceItems = itemsOf(sourceRows);
        const beforeItems = itemsOf(invoice.items.filter((it) => !it.sourceType)).map((it, i) => ({ ...it, sortOrder: i }));
        const editableItems = nextItemsInput ?? beforeItems;
        const nextItems = [...sourceItems, ...editableItems];
        if (kept.length === 0 && nextItems.length === 0) {
          throw bad(invoice.lines.length ? 'บิลต้องเหลือรถอย่างน้อย 1 คัน - ถ้าจะเอาออกทั้งหมดให้ยกเลิกบิล' : 'บิลต้องมีอย่างน้อย 1 บรรทัด - ถ้าจะเอาออกทั้งหมดให้ยกเลิกบิล');
        }
        if (kept.length > 0 && (jobLabel ?? invoice.jobLabel) === '') throw bad('ต้องใส่ชื่องานที่จะแสดงบนบิล');

        // ข้อมูลรถปัจจุบันของคันที่ขอดึงล่าสุด - อ่านใต้ล็อกบิล ค่าที่เขียนลงบิลกับค่าในประวัติจึงตรงกัน
        const refreshVehicleIds = kept.filter((l) => refreshIds.has(l.id)).map((l) => l.vehicleId);
        const live = new Map(
          refreshVehicleIds.length
            ? (await tx.vehicle.findMany({ where: { id: { in: refreshVehicleIds } }, include: QUEUE_VEHICLE_INCLUDE })).map((v) => [v.id, v])
            : [],
        );

        const lineLabel = (l: { plateText: string; chassis: string }) => `รถ ${l.plateText || l.chassis}`;
        const changes: AuditChanges = diffChanges(invoice, { issueDate, jobLabel, extras });
        const lineWrites = new Map<string, Partial<LineAmounts> & Partial<Omit<LineSnapshot, 'deliveredDate'>> & { deliveredDate?: Date }>();
        const nextLines = kept.map((l) => {
          const before = lineAmountsOf(l);
          const after = updates.get(l.id);
          if (after) {
            // งานสลับเลขที่ผูกไว้ตอนออกบิลและยอดใบเสร็จของรถเก่า แก้เป็นยอดอื่นไม่ได้ (ผู้ใช้ 2026-09-28) - คงค่าเดิมเสมอ
            // ทำได้แค่เอายอดออกจากบิลพร้อมเหตุผล / ใส่กลับ (swapExclusions ด้านล่าง, ผู้ใช้ 2026-11-30)
            after.plateSwapId = before.plateSwapId;
            after.swapReceiptAmount = before.swapReceiptAmount;
            after.swapExcludedAmount = before.swapExcludedAmount;
            after.swapExcludedReason = before.swapExcludedReason;
            after.transferReceiptAmount = before.transferReceiptAmount; // ใบเสร็จแจ้งย้ายก็เช่นกัน - ผิดต้องยกเลิกบิลแล้วออกใหม่
            const diff = diffChanges(before, after, LINE_FIELDS);
            if (Object.keys(diff).length) {
              for (const [field, change] of Object.entries(diff)) changes[`${lineLabel(l)} · ${field}`] = change;
              // ไม่เขียนสองช่องของงานสลับเลขซ้ำ - ค่าเท่าเดิมเสมอ (บรรทัดเก่าก่อนมีฟีเจอร์นี้จะได้ไม่ถูกแตะ)
              const {
                plateSwapId: _swapId,
                swapReceiptAmount: _swapAmount,
                swapExcludedAmount: _exAmount,
                swapExcludedReason: _exReason,
                transferReceiptAmount: _transferAmount,
                ...writable
              } = after;
              lineWrites.set(l.id, writable);
            }
          }
          const next = { ...(after ?? before) };
          if (swapExclusions.has(l.id)) {
            const total = before.swapReceiptAmount ?? before.swapExcludedAmount;
            if (!before.plateSwapId || total === null) throw bad(`${lineLabel(l)} ไม่มีใบเสร็จรถเก่าของงานสลับเลขในบิลนี้`);
            // plateSwapId คงไว้เสมอ - งานสลับเลขนี้ถือว่าจบกับบิลนี้แล้ว ไม่กลับเข้าคิววางบิล
            const reason = swapExclusions.get(l.id) ?? null;
            const swapValues = reason
              ? { swapReceiptAmount: null, swapExcludedAmount: total, swapExcludedReason: reason }
              : { swapReceiptAmount: total, swapExcludedAmount: null, swapExcludedReason: null };
            const diff = diffChanges(before, swapValues, SWAP_FIELDS);
            if (Object.keys(diff).length) {
              for (const [field, change] of Object.entries(diff)) changes[`${lineLabel(l)} · ${field}`] = change;
              Object.assign(next, swapValues);
              lineWrites.set(l.id, { ...lineWrites.get(l.id), ...swapValues });
            }
          }
          if (refreshIds.has(l.id)) {
            const v = live.get(l.vehicleId);
            if (!v) throw bad(`ไม่พบข้อมูลรถ ${l.chassis}`);
            const snap = lineSnapshotOf(v);
            // รถที่วางบิลแล้วยกเลิกการส่งเล่มไม่ได้ (delivery.service) - ถ้าไม่มีวันที่ส่งงานก็เก็บวันที่เดิมของบิลไว้
            const fresh = { ...snap, deliveredDate: snap.deliveredDate ?? l.deliveredDate };
            const diff = diffChanges(l, fresh, SNAPSHOT_FIELDS);
            if (Object.keys(diff).length) {
              for (const [field, change] of Object.entries(diff)) changes[`${lineLabel(l)} · ${field}`] = change;
              lineWrites.set(l.id, { ...lineWrites.get(l.id), ...fresh });
            }
          }
          return next;
        });
        for (const l of invoice.lines.filter((x) => removeIds.has(x.id))) {
          changes[`${lineLabel(l)} · เอาออกจากบิล`] = { from: { chassis: l.chassis, ...lineAmountsOf(l) }, to: null };
        }

        const nextIssue = issueDate ?? invoice.issueDate;
        const nextIssueIso = nextIssue.toISOString().slice(0, 10);
        let terms: BillingTerms = { vat: Number(invoice.vatRate) > 0, whtRate: Number(invoice.whtRate), whtSpecialRate: null, whtSpecialUntil: null };
        const customerNow = applyCurrentTerms || issueDate ? await tx.customer.findUnique({ where: { id: invoice.customerId } }) : null;
        if (applyCurrentTerms) {
          if (!customerNow) throw new NotFoundException({ error: 'ไม่พบข้อมูลลูกค้า' });
          terms = termsFor(invoice.account, toTerms(customerNow));
        }
        // เลื่อนวันออกบิล = เลื่อนวันครบกำหนด: ลูกค้าที่ตั้งรอบวันในสัปดาห์คำนวณใหม่จากวันออกบิลใหม่ (ผู้ใช้ 2026-10-31) ที่เหลือเลื่อนตามจำนวนวันเดิม
        const nextDueDate =
          issueDate && customerNow && isPayWeekday(customerNow.billingPayWeekday)
            ? dueDateOf(nextIssue, customerNow)
            : invoice.dueDate
              ? addDays(invoice.dueDate, (nextIssue.getTime() - invoice.issueDate.getTime()) / 86_400_000)
              : null;
        terms = withWht(terms, whtOverride);
        const nextExtras = extras ?? extrasOf(invoice.extras);
        const totals = computeInvoiceTotals({ lines: nextLines, extras: nextExtras, items: nextItems, terms, issueDate: nextIssueIso });
        const itemsChanged = nextItemsInput !== undefined && JSON.stringify(editableItems) !== JSON.stringify(beforeItems);
        if (itemsChanged) changes['บรรทัดกำหนดเอง'] = { from: beforeItems, to: editableItems };
        Object.assign(changes, diffChanges(invoice, totals, TOTAL_FIELDS));
        if (Object.keys(changes).length === 0) {
          throw bad(refreshIds.size ? 'ไม่มีข้อมูลที่เปลี่ยน - ข้อมูลรถในบิลตรงกับข้อมูลล่าสุดอยู่แล้ว' : 'ไม่มีข้อมูลที่เปลี่ยน');
        }

        for (const [lineId, data] of lineWrites) await tx.invoiceLine.update({ where: { id: lineId }, data });
        if (removeIds.size) await tx.invoiceLine.deleteMany({ where: { invoiceId: id, id: { in: [...removeIds] } } });
        if (itemsChanged) {
          await tx.invoiceItem.deleteMany({ where: { invoiceId: id, sourceType: null } });
          if (editableItems.length) {
            await tx.invoiceItem.createMany({ data: editableItems.map((it) => ({ ...it, sortOrder: sourceRows.length + it.sortOrder, invoiceId: id })) });
          }
        }
        await tx.invoice.update({
          where: { id },
          data: {
            issueDate: nextIssue,
            dueDate: nextDueDate,
            jobLabel: jobLabel ?? invoice.jobLabel,
            extras: nextExtras,
            vatRate: totals.vatRate,
            whtRate: totals.whtRate,
            feeTotal: totals.feeTotal,
            serviceTotal: totals.serviceTotal,
            goodsTotal: totals.goodsTotal,
            vatAmount: totals.vatAmount,
            whtAmount: totals.whtAmount,
            netTotal: totals.netTotal,
          },
        });
        await writeAudit(tx, { entity: 'Invoice', entityId: id, action: 'update', remark, changes });
      },
      { timeout: 20_000 },
    );
    return this.mapInvoice(await this.invoiceWithLines(id));
  }

  // ประวัติแก้ไข / ยกเลิก / ย้อนรับเงินของบิล ใหม่สุดก่อน
  async invoiceHistory(id: string) {
    const entries = await this.prisma.auditLog.findMany({
      where: { entity: 'Invoice', entityId: id },
      orderBy: { createdAt: 'desc' },
      include: { editedBy: { select: { name: true, displayName: true } } },
    });
    return entries.map((e) => ({ id: e.id, action: e.action, remark: e.remark, changes: e.changes, editedBy: nameOf(e.editedBy), createdAt: e.createdAt.toISOString() }));
  }

  // ข้อมูลรถปัจจุบันของแต่ละคันในบิล (ผู้ใช้ 2026-09-27, F53a) - หน้าแก้บิลเทียบกับข้อมูลที่บิลเก็บไว้ แล้วให้ติ๊ก
  // "ใช้ข้อมูลล่าสุด" เฉพาะคันที่ต่าง (เช่น ทะเบียน / เลขที่ใบเสร็จที่แก้หลังออกบิล) · ค่าที่ลงบิลจริงอ่านใหม่ตอนบันทึก (updateInvoice)
  // receiptAmount = ยอดบนใบเสร็จที่พนักงานกรอกไว้ในการยื่นล่าสุด (ไม่มี = null) ใช้แสดงเป็นคำแนะนำเท่านั้น ยอดในบิลยังแก้เอง
  async invoiceLiveLines(id: string) {
    const invoice = await this.prisma.invoice.findUnique({ where: { id }, select: { lines: { select: { id: true, vehicleId: true } } } });
    if (!invoice) throw new NotFoundException({ error: 'ไม่พบบิล' });
    const vehicles = await this.prisma.vehicle.findMany({ where: { id: { in: invoice.lines.map((l) => l.vehicleId) } }, include: QUEUE_VEHICLE_INCLUDE });
    const byId = new Map(vehicles.map((v) => [v.id, v]));
    return invoice.lines.flatMap((l) => {
      const v = byId.get(l.vehicleId);
      if (!v) return [];
      const snap = lineSnapshotOf(v);
      return [{ id: l.id, ...snap, deliveredDate: iso(snap.deliveredDate), receiptAmount: num(v.documentSubmissions[0]?.receiptAmount) }];
    });
  }

  // ---------- ปิดงาน - วางบิลนอกระบบ (ผู้ใช้ 2026-09-27) ----------
  // รถที่ส่งงานแล้วแต่วางบิลที่อื่น (บัญชีส่วนตัว / Google Sheet / เหมาจ่าย): ADMIN / ACCOUNTANT ปิดพร้อมหมายเหตุ
  // -> ออกจากคิวรอวางบิล ยอดส่งงานแล้วยังไม่วางบิลในภาพรวม และสถานะรอ "วางบิล" ในหน้าค้นหารถ
  // เปิดกลับได้เฉพาะ ADMIN พร้อมเหตุผล (access-policy.ts) · ทุกครั้งบันทึกลง VehicleEditLog เหมือนการแก้ข้อมูลรถอื่นๆ
  async closeVehicleBilling(vehicleId: string, dto: { note?: unknown }) {
    const note = requireRemark(dto?.note, 'กรุณาระบุหมายเหตุการปิดงาน เช่น วางบิลที่ไหน เลขที่อะไร');
    await this.prisma.$transaction(async (tx) => {
      // ล็อกแถวรถเหมือนตอนออกบิล - ปิดงานพร้อมกับออกบิลคันเดียวกันจากอีกหน้าจอ อย่างใดอย่างหนึ่งต้องรอแล้วเห็นอีกฝั่ง
      await tx.$queryRaw`SELECT "id" FROM "Vehicle" WHERE "id" = ${vehicleId} FOR UPDATE`;
      const v = await tx.vehicle.findUnique({
        where: { id: vehicleId },
        select: {
          chassis: true,
          deletedAt: true,
          deliveredDate: true,
          billingClosedAt: true,
          invoiceLines: { where: NOT_VOID, take: 1, select: { invoice: { select: { invoiceNo: true } } } },
        },
      });
      if (!v || v.deletedAt) throw new NotFoundException({ error: 'ไม่พบข้อมูลรถ' });
      if (!v.deliveredDate) throw bad(`รถ ${v.chassis} ยังไม่ได้บันทึกส่งงาน`);
      if (v.invoiceLines.length > 0) throw bad(`รถ ${v.chassis} อยู่ในบิล ${v.invoiceLines[0].invoice.invoiceNo} แล้ว`);
      if (v.billingClosedAt) throw bad(`รถ ${v.chassis} ปิดงานไปแล้ว`);
      const closedAt = new Date();
      const { count } = await tx.vehicle.updateMany({
        where: { id: vehicleId, billingClosedAt: null },
        data: { billingClosedAt: closedAt, billingClosedNote: note, billingClosedById: currentUser()?.id ?? null },
      });
      if (count !== 1) throw conflict(`รถ ${v.chassis} เพิ่งถูกปิดงาน กรุณาโหลดรายการใหม่`);
      await this.editLog(tx, vehicleId, `ปิดงาน - วางบิลนอกระบบ: ${note}`, {
        billingClosed: { from: null, to: 'ปิดงาน - วางบิลนอกระบบ' },
        billingClosedNote: { from: null, to: note },
      });
    });
    const [row] = await this.closedRows({ id: vehicleId });
    return row;
  }

  async reopenVehicleBilling(vehicleId: string, dto: { remark?: unknown }) {
    const remark = requireRemark(dto?.remark, 'กรุณาระบุเหตุผลที่เปิดงานกลับ');
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Vehicle" WHERE "id" = ${vehicleId} FOR UPDATE`;
      const v = await tx.vehicle.findUnique({ where: { id: vehicleId }, select: { chassis: true, deletedAt: true, billingClosedAt: true, billingClosedNote: true } });
      if (!v || v.deletedAt) throw new NotFoundException({ error: 'ไม่พบข้อมูลรถ' });
      if (!v.billingClosedAt) throw bad(`รถ ${v.chassis} ไม่ได้ปิดงานไว้`);
      const { count } = await tx.vehicle.updateMany({
        where: { id: vehicleId, billingClosedAt: v.billingClosedAt },
        data: { billingClosedAt: null, billingClosedNote: null, billingClosedById: null },
      });
      if (count !== 1) throw conflict(`รถ ${v.chassis} ถูกเปิดงานกลับไปแล้ว กรุณาโหลดรายการใหม่`);
      await this.editLog(tx, vehicleId, `เปิดงานกลับ (ยกเลิกปิดงาน - วางบิลนอกระบบ): ${remark}`, {
        billingClosed: { from: 'ปิดงาน - วางบิลนอกระบบ', to: null },
        billingClosedNote: { from: v.billingClosedNote, to: null },
      });
    });
    return { id: vehicleId, reopened: true };
  }

  // รถที่ปิดงานไว้ ใหม่สุดก่อนทีละ 100 คัน
  async listClosedVehicles(params: { offset?: string } = {}) {
    const offset = Math.max(0, Number.parseInt(params.offset ?? '0', 10) || 0);
    const rows = await this.closedRows({}, offset, CLOSED_PAGE + 1);
    return { vehicles: rows.slice(0, CLOSED_PAGE), hasMore: rows.length > CLOSED_PAGE };
  }

  // ---------- ปิดงาน - วางบิลนอกระบบ ของงานอื่นๆ (ผู้ใช้ 2026-10-13, เหมือนของรถ) ----------
  // งานที่ส่งงานลูกค้าแล้ว (พร้อมวางบิล) แต่วางบิลที่อื่น: ADMIN / ACCOUNTANT ปิดพร้อมหมายเหตุ -> ออกจากคิววางบิลงานอื่นๆ และลงบิลในระบบไม่ได้
  // เปิดกลับได้เฉพาะ ADMIN พร้อมเหตุผล (access-policy.ts) · ทุกครั้งบันทึกลง AuditLog ของงานนั้น (entity = ชื่อโมเดลงาน)
  private async lockJobRow(tx: Prisma.TransactionClient, type: JobType, id: string) {
    // ชื่อตารางมาจาก JOB_TABLE (ค่าคงที่) ไม่ใช่ข้อมูลจากผู้ใช้ - ล็อกแถวเหมือนตอนออกบิล กันปิดงานพร้อมกับออกบิลงานเดียวกัน
    await tx.$queryRawUnsafe(`SELECT "id" FROM "${JOB_TABLE[type]}" WHERE "id" = $1 FOR UPDATE`, id);
  }

  async closeJobBilling(dto: { type?: unknown; id?: unknown; note?: unknown }) {
    if (!isJobType(dto?.type) || typeof dto.id !== 'string' || !dto.id) throw bad('ต้องระบุประเภทงานและงานที่จะปิด');
    const type = dto.type;
    const id = dto.id;
    const note = requireRemark(dto.note, 'กรุณาระบุหมายเหตุการปิดงาน เช่น วางบิลที่ไหน เลขที่อะไร');
    await this.prisma.$transaction(async (tx) => {
      await this.lockJobRow(tx, type, id);
      const [job] = await this.loadJobs(tx, { ids: new Map([[type, [id]]]) });
      if (!job) throw bad(`${JOB_LABEL[type]}นี้ยังไม่พร้อมวางบิล (ยังไม่ได้ส่งงานลูกค้า ถูกยกเลิก หรือไม่มีเจ้าของงาน) กรุณาโหลดรายการใหม่`);
      const target = job.plateText || job.chassis;
      if (job.billedInvoiceNo) throw bad(`${JOB_LABEL[type]} ${target} อยู่ในบิล ${job.billedInvoiceNo} แล้ว`);
      if (job.closedNote !== null) throw bad(`${JOB_LABEL[type]} ${target} ปิดงานไปแล้ว`);
      try {
        await tx.jobBillingClosure.create({ data: { jobType: type, jobId: id, note, closedById: currentUser()?.id ?? null } });
      } catch (err) {
        if ((err as { code?: string }).code === 'P2002') throw conflict(`${JOB_LABEL[type]} ${target} เพิ่งถูกปิดงาน กรุณาโหลดรายการใหม่`);
        throw err;
      }
      await writeAudit(tx, {
        entity: JOB_TABLE[type],
        entityId: id,
        action: 'billing-close',
        remark: note,
        changes: { 'ปิดงาน - วางบิลนอกระบบ': { from: null, to: note } },
      });
    });
    return { type, id, closed: true };
  }

  async reopenJobBilling(dto: { type?: unknown; id?: unknown; remark?: unknown }) {
    if (!isJobType(dto?.type) || typeof dto.id !== 'string' || !dto.id) throw bad('ต้องระบุประเภทงานและงานที่จะเปิดกลับ');
    const type = dto.type;
    const id = dto.id;
    const remark = requireRemark(dto.remark, 'กรุณาระบุเหตุผลที่เปิดงานกลับ');
    await this.prisma.$transaction(async (tx) => {
      await this.lockJobRow(tx, type, id);
      const closure = await tx.jobBillingClosure.findUnique({ where: { jobType_jobId: { jobType: type, jobId: id } } });
      if (!closure) throw bad(`${JOB_LABEL[type]}นี้ไม่ได้ปิดงานไว้ (อาจถูกเปิดกลับไปแล้ว) กรุณาโหลดรายการใหม่`);
      const { count } = await tx.jobBillingClosure.deleteMany({ where: { id: closure.id } });
      if (count !== 1) throw conflict(`${JOB_LABEL[type]}นี้ถูกเปิดงานกลับไปแล้ว กรุณาโหลดรายการใหม่`);
      await writeAudit(tx, {
        entity: JOB_TABLE[type],
        entityId: id,
        action: 'billing-reopen',
        remark,
        changes: { 'ปิดงาน - วางบิลนอกระบบ': { from: closure.note, to: null } },
      });
    });
    return { type, id, reopened: true };
  }

  // งานอื่นๆ ที่ปิดงานไว้ ใหม่สุดก่อนทีละ 100 งาน (งานที่ถูกยกเลิก/แก้จนไม่พร้อมวางบิลแล้วยังแสดง เพื่อให้ ADMIN เปิดกลับได้)
  async listClosedJobs(params: { offset?: string } = {}) {
    const offset = Math.max(0, Number.parseInt(params.offset ?? '0', 10) || 0);
    const closures = await this.prisma.jobBillingClosure.findMany({
      orderBy: [{ closedAt: 'desc' }, { id: 'desc' }],
      skip: offset,
      take: CLOSED_PAGE + 1,
      include: { closedBy: { select: { name: true, displayName: true } } },
    });
    const page = closures.slice(0, CLOSED_PAGE);
    const ids = new Map<JobType, string[]>();
    for (const c of page) if (isJobType(c.jobType)) ids.set(c.jobType, [...(ids.get(c.jobType) ?? []), c.jobId]);
    const jobs = ids.size ? await this.loadJobs(this.prisma, { ids }) : [];
    const byKey = new Map(jobs.map((j) => [`${j.type}:${j.id}`, j]));
    const customers = await this.prisma.customer.findMany({
      where: { id: { in: [...new Set(jobs.map((j) => j.customerId))] } },
      select: { id: true, name: true, company: true },
    });
    const customerName = new Map(customers.map((c) => [c.id, c.company || c.name]));
    return {
      jobs: page.map((c) => {
        const job = byKey.get(`${c.jobType}:${c.jobId}`);
        const type = isJobType(c.jobType) ? c.jobType : null;
        return {
          type: c.jobType,
          typeLabel: type ? JOB_LABEL[type] : c.jobType,
          id: c.jobId,
          chassis: job?.chassis ?? null,
          plateText: job?.plateText ?? '',
          brand: job?.brand ?? null,
          customerName: job ? (customerName.get(job.customerId) ?? null) : null,
          deliveredDate: job?.deliveredDate ?? null,
          closedAt: c.closedAt.toISOString(),
          note: c.note,
          closedBy: nameOf(c.closedBy),
        };
      }),
      hasMore: closures.length > CLOSED_PAGE,
    };
  }

  private async closedRows(where: { id?: string }, skip = 0, take?: number) {
    const vehicles = await this.prisma.vehicle.findMany({
      where: { ...where, deletedAt: null, billingClosedAt: { not: null } },
      orderBy: [{ billingClosedAt: 'desc' }, { id: 'desc' }],
      skip,
      take,
      select: {
        id: true,
        chassis: true,
        body: true,
        plateCategory: true,
        plateNumber: true,
        deliveredDate: true,
        billingClosedAt: true,
        billingClosedNote: true,
        brand: { select: { name: true } },
        customer: { select: { id: true, name: true, company: true } },
        billingClosedBy: { select: { name: true, displayName: true } },
      },
    });
    return vehicles.map((v) => ({
      id: v.id,
      chassis: v.chassis,
      brandName: v.brand.name,
      body: v.body,
      plateText: plateOf(v),
      customerId: v.customer.id,
      customerName: v.customer.company || v.customer.name,
      deliveredDate: iso(v.deliveredDate),
      closedAt: v.billingClosedAt!.toISOString(),
      note: v.billingClosedNote,
      closedBy: nameOf(v.billingClosedBy),
    }));
  }

  // งานสลับเลขของรถที่อยู่ในคิววางบิล (ผู้ใช้ 2026-09-28) - อ่านแยกจาก query รถ เหมือน Vehicle.plateSwap ที่อื่น
  // เอาเฉพาะงานที่ยังไม่ถูกยกเลิกและยังไม่เคยขึ้นบิล · billTotal = ยอด Bill ที่ระบบคิดไว้ ใช้เตือนเมื่อใบเสร็จไม่ตรง
  private async plateSwapsOf(vehicleIds: string[]) {
    if (vehicleIds.length === 0) return new Map<string, PlateSwapBillingRow>();
    const swaps = await this.prisma.plateSwap.findMany({
      where: { newVehicleId: { in: vehicleIds }, cancelledAt: null, invoiceLines: { none: NOT_VOID } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        newVehicleId: true,
        oldChassis: true,
        oldPlateCategory: true,
        oldPlateNumber: true,
        oldBrand: true,
        oldOwnerName: true,
        oldEngine: true,
        newPlateCategory: true,
        newPlateNumber: true,
        receiptNo: true,
        receiptAmount: true,
        billTotal: true,
        receipts: { select: { id: true }, orderBy: { createdAt: 'asc' } },
      },
    });
    const byVehicle = new Map<string, PlateSwapBillingRow>();
    for (const s of swaps) {
      if (!s.newVehicleId || byVehicle.has(s.newVehicleId)) continue;
      byVehicle.set(s.newVehicleId, {
        id: s.id,
        oldChassis: s.oldChassis,
        oldPlateText: [s.oldPlateCategory, s.oldPlateNumber].filter(Boolean).join(' '),
        oldBrand: s.oldBrand,
        oldOwnerName: s.oldOwnerName,
        oldEngine: s.oldEngine,
        newPlateText: [s.newPlateCategory, s.newPlateNumber].filter(Boolean).join(' '),
        receiptNo: s.receiptNo,
        receiptImageIds: s.receipts.map((r) => r.id),
        receiptAmount: num(s.receiptAmount),
        // ยอด Bill ตอนคิดค่าใช้จ่ายของงานสลับเลข - หน้าวางบิลเทียบกับใบเสร็จจริงเหมือนรถจดใหม่
        receiptEstimate: num(s.billTotal),
      });
    }
    return byVehicle;
  }

  // อ่านงานสลับเลขที่กำลังจะขึ้นบิลในทรานแซกชันเดียวกับการสร้างบิล - กันสองเครื่องวางบิลงานเดียวกันพร้อมกัน
  private async billableSwaps(tx: Prisma.TransactionClient, ids: string[]) {
    if (ids.length === 0) return new Map<string, { newVehicleId: string | null; invoiceNo: string | null }>();
    await tx.$queryRaw`SELECT "id" FROM "PlateSwap" WHERE "id" = ANY(${ids}::text[]) ORDER BY "id" FOR UPDATE`;
    const rows = await tx.plateSwap.findMany({
      where: { id: { in: ids }, cancelledAt: null },
      select: { id: true, newVehicleId: true, invoiceLines: { where: NOT_VOID, select: { invoice: { select: { invoiceNo: true } } } } },
    });
    return new Map(rows.map((r) => [r.id, { newVehicleId: r.newVehicleId, invoiceNo: r.invoiceLines[0]?.invoice.invoiceNo ?? null }]));
  }

  // ตารางอัตราค่าธรรมเนียมขั้นยื่นเอกสาร (ชุดเดียวกับ DocumentSubmissionService.loadRuleSet) - โหลดไม่ได้ = null (ใช้ยอดตอนยื่น)
  private loadFeeRules(): Promise<DocumentFeeRuleSet | null> {
    return loadDocumentFeeRules(this.prisma);
  }

  private editLog(tx:Pick<Prisma.TransactionClient, 'vehicleEditLog'>, vehicleId: string, remark: string, changes: Record<string, unknown>) {
    return tx.vehicleEditLog.create({ data: { vehicleId, remark, changes: JSON.stringify(changes), editedById: currentUser()?.id ?? null } });
  }

  private async invoiceWithLines(id: string) {
    const invoice = await this.prisma.invoice.findUnique({ where: { id }, include: INVOICE_INCLUDE });
    if (!invoice) throw new NotFoundException({ error: 'ไม่พบบิล' });
    return invoice;
  }

  private mapInvoice(i: {
    id: string;
    invoiceNo: string;
    issueDate: Date;
    customerId: string;
    customerSnapshot: unknown;
    jobLabel: string;
    extras: unknown;
    vatRate: unknown;
    whtRate: unknown;
    feeTotal: unknown;
    serviceTotal: unknown;
    goodsTotal: unknown;
    vatAmount: unknown;
    whtAmount: unknown;
    netTotal: unknown;
    status: string;
    paidDate: Date | null;
    taxInvoiceNo: string | null;
    voidReason: string | null;
    account?: string;
    dueDate?: Date | null;
    quotationId?: string | null;
    quotationNo?: string | null;
    poNumber?: string | null;
    updatedAt?: Date;
    faceLayout?: string;
    taxInvoices?: Array<{ id: string; taxInvoiceNo: string; issueDate?: Date; beforePayment?: boolean }>;
    items: Array<ItemDbRow & { id: string }>;
    lines: Array<{
      id: string;
      vehicleId: string;
      chassis: string;
      brandName: string;
      body: string | null;
      plateText: string;
      receiptNo: string | null;
      deliveredDate: Date;
      receiptAmount: unknown;
      serviceFee: unknown;
      serviceLabel: string | null;
      deduction: unknown;
      deductionNote: string | null;
      plateSwapId: string | null;
      swapReceiptAmount: unknown;
      swapExcludedAmount?: unknown;
      swapExcludedReason?: string | null;
      transferReceiptAmount: unknown;
      plateSwap?: { oldChassis: string; oldPlateCategory: string | null; oldPlateNumber: string | null; oldBrand: string; oldOwnerName: string; receiptNo: string | null } | null;
      vehicle?: { documentSubmissions: Array<{ submitDate: Date; urgent: boolean; createdAt: Date }> } | null;
    }>;
  }, historyCount?: number) {
    return {
      id: i.id,
      invoiceNo: i.invoiceNo,
      issueDate: iso(i.issueDate),
      customerId: i.customerId,
      customer: i.customerSnapshot as { name: string; branch: string | null; address: string | null; taxId: string | null; payee?: { name: string; bank: string | null; accountNo: string } },
      jobLabel: i.jobLabel,
      extras: i.extras as Array<{ label: string; amount: number }>,
      vatRate: Number(i.vatRate),
      whtRate: Number(i.whtRate),
      feeTotal: Number(i.feeTotal),
      serviceTotal: Number(i.serviceTotal),
      goodsTotal: Number(i.goodsTotal),
      vatAmount: Number(i.vatAmount),
      whtAmount: Number(i.whtAmount),
      netTotal: Number(i.netTotal),
      status: i.status,
      items: [...i.items]
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((it) => ({
          id: it.id,
          kind: it.kind,
          description: it.description,
          quantity: it.quantity,
          unitPrice: Number(it.unitPrice),
          amount: Number(it.amount),
          cost: num(it.cost),
          // งานอื่นๆ ที่ดึงเข้าบิล (ผู้ใช้ 2026-10-07) - หน้าแก้บิลแสดงอ่านอย่างเดียว ไม่ส่งกลับมาใน items · snapshot ไว้พิมพ์ตารางในใบแนบ
          sourceType: it.sourceType ?? null,
          sourceId: it.sourceId ?? null,
          sourceSnapshot: (it.sourceSnapshot as JobSnapshot | null | undefined) ?? null,
        })),
      // รูปแบบหน้าบิล (ผู้ใช้ 2026-10-07): บิลเก่า GROUPED พิมพ์แบบเดิม บิลใหม่ SUMMARY (ค่าธรรมเนียมรวม + ค่าบริการรวม)
      faceLayout: i.faceLayout ?? 'SUMMARY',
      paidDate: iso(i.paidDate),
      taxInvoiceNo: i.taxInvoiceNo,
      voidReason: i.voidReason,
      account: i.account,
      dueDate: iso(i.dueDate ?? null),
      // บิลที่ออกจากใบเสนอราคา (ผู้ใช้ 2026-10-01) - พิมพ์อ้างอิงบนบิล
      quotationId: i.quotationId ?? null,
      quotationNo: i.quotationNo ?? null,
      poNumber: i.poNumber ?? null,
      // ใบกำกับภาษีในระบบที่ยังใช้อยู่ของบิลนี้ (null = ยังไม่ออก / ออกจาก Google Sheet ซึ่งเห็นแค่เลขใน taxInvoiceNo)
      // beforePayment = ออกก่อนรับเงิน (ผู้ใช้ 2026-10-15) บิลอาจยังรอรับเงินอยู่
      taxInvoice: i.taxInvoices?.[0]
        ? { id: i.taxInvoices[0].id, taxInvoiceNo: i.taxInvoices[0].taxInvoiceNo, issueDate: iso(i.taxInvoices[0].issueDate ?? null), beforePayment: i.taxInvoices[0].beforePayment ?? false }
        : null,
      // หน้าแก้บิลส่งกลับมาเทียบ (expectedUpdatedAt) - รับเงิน/ยกเลิก/แก้ ทำให้ค่านี้เปลี่ยน
      updatedAt: i.updatedAt?.toISOString() ?? null,
      // จำนวนประวัติใน AuditLog - ส่งเฉพาะรายการบิล (listInvoices) หน้าจอโหลดรายการใหม่หลังทุกการกระทำอยู่แล้ว
      ...(historyCount === undefined ? {} : { historyCount }),
      lines: i.lines.map((l) => ({
        id: l.id,
        vehicleId: l.vehicleId,
        chassis: l.chassis,
        brandName: l.brandName,
        body: l.body,
        plateText: l.plateText,
        receiptNo: l.receiptNo,
        deliveredDate: iso(l.deliveredDate),
        receiptAmount: Number(l.receiptAmount),
        serviceFee: Number(l.serviceFee),
        serviceLabel: l.serviceLabel,
        deduction: Number(l.deduction),
        deductionNote: l.deductionNote,
        plateSwapId: l.plateSwapId,
        swapReceiptAmount: l.swapReceiptAmount === null ? null : Number(l.swapReceiptAmount),
        swapExcludedAmount: num(l.swapExcludedAmount),
        swapExcludedReason: l.swapExcludedReason ?? null,
        transferReceiptAmount: l.transferReceiptAmount === null ? null : Number(l.transferReceiptAmount),
        swap: l.plateSwap
          ? {
              oldChassis: l.plateSwap.oldChassis,
              oldPlateText: [l.plateSwap.oldPlateCategory, l.plateSwap.oldPlateNumber].filter(Boolean).join(" "),
              oldBrand: l.plateSwap.oldBrand,
              oldOwnerName: l.plateSwap.oldOwnerName,
              receiptNo: l.plateSwap.receiptNo,
            }
          : null,
        // ใบยื่นของรถคันนี้ (อ่านสด) - ใบแนบเรียงตาม วันที่ยื่น > กลุ่มใบส่งงาน > ทะเบียน
        submitDate: iso(l.vehicle?.documentSubmissions[0]?.submitDate ?? null),
        submitUrgent: l.vehicle?.documentSubmissions[0]?.urgent ?? null,
      })),
    };
  }
}
