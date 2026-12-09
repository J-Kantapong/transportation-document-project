import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, type OnApplicationBootstrap } from '@nestjs/common';
import { requireRemark, writeAudit } from '../audit/audit-log.js';
import { currentUser } from '../auth/request-context.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BackgroundReads } from '../receipts/background-reads.js';
import { RECEIPT_STORAGE, type ReceiptStorage } from '../receipts/receipt-storage.js';
import type { UploadedReceiptFile } from '../receipts/receipts.service.js';
import { contentHashOf, isContentHashConflict } from '../receipts/upload-hash.js';
import { detectAttachmentType } from '../yamaha-relocation/yamaha-relocation.service.js';
import {
  checkPurchaseBill,
  cleanText,
  digitsOnly,
  normalizePurchaseUncertain,
  PURCHASE_BILL_FIELDS,
  readingToFields,
  type PurchaseBillField,
} from './purchase-bill-extraction.js';
import { PURCHASE_BILL_EXTRACTOR, type PurchaseBillExtraction, type PurchaseBillExtractor } from './purchase-bill-extractor.js';
import { PDFDocument } from 'pdf-lib';
import { bangkokToday } from '../overview/overview-calculator.js';
import { monthsBetween, monthText, shiftMonth } from './line-intake.js';
import { isWhtCertificate, WhtIntakeService } from './wht-intake.service.js';

// ชุดส่งบัญชีประจำเดือน (ผู้ใช้ 2026-12-09) - บิลซื้อ + เอกสารอื่นๆ + ล็อกเดือนที่ส่งแล้ว
// ฝั่งขาย / เงินเดือน / 50 ทวิ ดึงจาก API เดิมบนหน้าเว็บ (ไม่ซ้ำที่นี่)

const bad = (error: string) => new BadRequestException({ error });
const conflict = (error: string) => new ConflictException({ error });

export const MAX_ACCOUNTING_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_FILES_PER_UPLOAD = 20;

const isMonth = (m: unknown): m is string => typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
export function parseMonth(m: unknown): string {
  if (!isMonth(m)) throw bad('เดือนต้องเป็น YYYY-MM');
  return m;
}

const num = (d: Prisma.Decimal | null): number | null => (d === null ? null : Number(d));
const iso = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);

type BillRow = Prisma.PurchaseBillGetPayload<object>;

function storedExtractionUncertain(row: BillRow): PurchaseBillField[] {
  const ex = row.extraction as { reading?: { uncertainFields?: string[] } } | null;
  const list = normalizePurchaseUncertain(ex?.reading?.uncertainFields ?? []);
  return list.filter((f) => !row.manualFields.includes(f));
}

function money(raw: unknown, label: string): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'string' ? Number(raw.replace(/,/g, '')) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > 99_999_999) throw bad(`${label}ต้องเป็นตัวเลข`);
  return Math.round(n * 100) / 100;
}

function dateField(raw: unknown, label: string): Date | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw bad(`${label}ต้องเป็น ค.ศ. YYYY-MM-DD`);
  const d = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) throw bad(`${label}ไม่ถูกต้อง`);
  return d;
}

function text(raw: unknown, label: string, max = 300): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw bad(`${label}ต้องเป็นข้อความ`);
  const t = cleanText(raw);
  if (t && t.length > max) throw bad(`${label}ยาวเกิน ${max} ตัวอักษร`);
  return t;
}

// ค่าของแต่ละช่องจาก body (เฉพาะช่องที่ส่งมา)
function parseBillFields(body: Record<string, unknown>): Partial<Record<PurchaseBillField, unknown>> {
  const out: Partial<Record<PurchaseBillField, unknown>> = {};
  for (const f of PURCHASE_BILL_FIELDS) {
    if (!(f in body)) continue;
    const v = body[f];
    switch (f) {
      case 'sellerTaxId':
      case 'buyerTaxId': {
        const t = text(v, f === 'sellerTaxId' ? 'เลขผู้เสียภาษีผู้ขาย' : 'เลขผู้เสียภาษีผู้ซื้อ', 40);
        out[f] = t ? digitsOnly(t) : null;
        break;
      }
      case 'billDate':
        out[f] = dateField(v, 'วันที่บิล');
        break;
      case 'baseAmount':
        out[f] = money(v, 'ยอดก่อน VAT');
        break;
      case 'vatAmount':
        out[f] = money(v, 'VAT');
        break;
      case 'totalAmount':
        out[f] = money(v, 'ยอดรวม');
        break;
      default:
        out[f] = text(v, 'ข้อความ');
    }
  }
  return out;
}

// ค่าที่เปรียบเทียบได้ (Decimal/Date -> number/string) สำหรับหาช่องที่เปลี่ยนจริง + เขียนประวัติ
function comparable(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (v !== null && typeof v === 'object' && 'toNumber' in v) return Number(v as Prisma.Decimal);
  return v ?? null;
}

@Injectable()
export class MonthlyAccountingService implements OnApplicationBootstrap {
  private readonly reads = new BackgroundReads(MonthlyAccountingService.name, (id) => this.readOne(id));

  constructor(
    private readonly prisma: PrismaService,
    @Inject(RECEIPT_STORAGE) private readonly storage: ReceiptStorage,
    @Inject(PURCHASE_BILL_EXTRACTOR) private readonly extractor: PurchaseBillExtractor,
    private readonly wht: WhtIntakeService,
  ) {}

  get aiEnabled() {
    return this.extractor.source !== 'NONE';
  }

  // รีสตาร์ทระหว่างอ่าน -> อ่านต่อ · ปิด AI แล้ว -> เลิกรอ ให้กรอกเอง
  async onApplicationBootstrap() {
    if (!this.aiEnabled) {
      await this.prisma.purchaseBill.updateMany({ where: { readStatus: 'PENDING' }, data: { readStatus: 'NONE' } });
      return;
    }
    const pending = await this.prisma.purchaseBill.findMany({ where: { readStatus: 'PENDING', cancelledAt: null }, orderBy: { createdAt: 'asc' }, select: { id: true } });
    for (const { id } of pending) this.reads.enqueue(id, null);
  }

  // ---------- เดือน ----------

  async getMonth(monthRaw: unknown) {
    const month = parseMonth(monthRaw);
    const [lock, bills, documents] = await Promise.all([
      this.prisma.accountingMonth.findUnique({ where: { month } }),
      this.prisma.purchaseBill.findMany({ where: { month, cancelledAt: null }, orderBy: [{ billDate: 'asc' }, { createdAt: 'asc' }] }),
      this.prisma.accountingDocument.findMany({ where: { month, cancelledAt: null }, orderBy: [{ category: 'asc' }, { createdAt: 'asc' }] }),
    ]);

    // บิลซ้ำ: ผู้ขาย (เลขผู้เสียภาษี หรือชื่อ) + เลขที่เดียวกัน ในบิลอื่นที่ยังไม่ยกเลิก (ทุกเดือน)
    const billNos = [...new Set(bills.map((b) => b.billNo).filter((x): x is string => !!x))];
    const sameNo = billNos.length
      ? await this.prisma.purchaseBill.findMany({ where: { billNo: { in: billNos }, cancelledAt: null }, select: { id: true, month: true, billNo: true, sellerTaxId: true, sellerName: true } })
      : [];
    const sellerKey = (b: { sellerTaxId: string | null; sellerName: string | null }) => b.sellerTaxId ?? (b.sellerName ?? '').replace(/\s+/g, '').toLowerCase();

    const sentBy = lock?.sentById ? await this.prisma.user.findUnique({ where: { id: lock.sentById }, select: { name: true, displayName: true } }) : null;

    return {
      month,
      aiEnabled: this.aiEnabled,
      lock: lock?.sentAt ? { sentAt: lock.sentAt.toISOString(), sentBy: sentBy ? (sentBy.displayName ?? sentBy.name) : null, note: lock.sentNote } : null,
      bills: bills.map((b) => {
        const dups = b.billNo ? sameNo.filter((o) => o.id !== b.id && o.billNo === b.billNo && sellerKey(o) && sellerKey(o) === sellerKey(b)) : [];
        return this.toBillDto(b, dups);
      }),
      documents: documents.map((d) => this.toDocDto(d)),
    };
  }

  async send(monthRaw: unknown, body: { note?: unknown }) {
    const month = parseMonth(monthRaw);
    const note = text(body?.note, 'หมายเหตุ', 500);
    await this.prisma.$transaction(async (tx) => {
      const cur = await tx.accountingMonth.findUnique({ where: { month } });
      if (cur?.sentAt) throw conflict('เดือนนี้กดส่งแล้ว');
      const pending = await tx.purchaseBill.count({ where: { month, cancelledAt: null, readStatus: 'PENDING' } });
      if (pending) throw conflict(`ยังมีบิลที่ AI กำลังอ่าน ${pending} ใบ - รอสักครู่แล้วลองใหม่`);
      const row = { sentAt: new Date(), sentById: currentUser()?.id ?? null, sentNote: note };
      await tx.accountingMonth.upsert({ where: { month }, create: { month, ...row }, update: row });
      await writeAudit(tx, { entity: 'AccountingMonth', entityId: month, action: 'send', remark: note ?? 'ส่งบัญชีแล้ว', changes: { sentAt: { from: null, to: row.sentAt } } });
    });
    return this.getMonth(month);
  }

  async unsend(monthRaw: unknown, body: { remark?: unknown }) {
    const month = parseMonth(monthRaw);
    const remark = requireRemark(body?.remark, 'กรุณาระบุเหตุผลที่ปลดล็อก');
    await this.prisma.$transaction(async (tx) => {
      const cur = await tx.accountingMonth.findUnique({ where: { month } });
      if (!cur?.sentAt) throw conflict('เดือนนี้ยังไม่ได้กดส่ง');
      await tx.accountingMonth.update({ where: { month }, data: { sentAt: null, sentById: null, sentNote: null } });
      await writeAudit(tx, { entity: 'AccountingMonth', entityId: month, action: 'unsend', remark, changes: { sentAt: { from: cur.sentAt, to: null } } });
    });
    return this.getMonth(month);
  }

  private async assertOpen(db: Pick<Prisma.TransactionClient, 'accountingMonth'>, month: string) {
    const lock = await db.accountingMonth.findUnique({ where: { month }, select: { sentAt: true } });
    if (lock?.sentAt) throw conflict(`เดือน ${month} ส่งบัญชีแล้ว (ล็อกอยู่) - ปลดล็อกก่อนถ้าต้องแก้`);
  }

  // ---------- บิลซื้อ ----------

  // อัพหลายไฟล์ทีเดียว: ไฟล์ที่ใช้ไม่ได้/ซ้ำ ข้ามไปพร้อมเหตุผล ไฟล์อื่นยังเข้า
  async uploadBills(monthRaw: unknown, files: UploadedReceiptFile[] | undefined) {
    const month = parseMonth(monthRaw);
    if (!files?.length) throw bad('ยังไม่ได้เลือกไฟล์');
    await this.assertOpen(this.prisma, month);
    const created: string[] = [];
    const skipped: Array<{ name: string; reason: string }> = [];
    for (const file of files) {
      const name = file.originalname || 'ไฟล์';
      const stored = await this.storeFile('purchase-bills', file, async (contentHash) => {
        const dup = await this.prisma.purchaseBill.findUnique({ where: { contentHash }, select: { month: true } });
        return dup ? `ไฟล์นี้อัพไปแล้ว (เดือน ${dup.month})` : null;
      });
      if ('reason' in stored) {
        skipped.push({ name, reason: stored.reason });
        continue;
      }
      try {
        const row = await this.prisma.$transaction(async (tx) => {
          const bill = await tx.purchaseBill.create({
            data: { month, source: 'UPLOAD', ...stored.meta, readStatus: this.aiEnabled ? 'PENDING' : 'NONE', createdById: currentUser()?.id ?? null },
          });
          return bill;
        });
        created.push(row.id);
        if (this.aiEnabled) this.reads.enqueue(row.id);
      } catch (err) {
        await this.storage.delete(stored.meta.storageKey).catch(() => undefined);
        if (isContentHashConflict(err)) skipped.push({ name, reason: 'ไฟล์นี้อัพไปแล้ว' });
        else throw err;
      }
    }
    return { created: created.length, skipped, aiEnabled: this.aiEnabled };
  }

  // กรอกเอง (ไม่มีไฟล์ หรือแนบไฟล์แต่ไม่ให้ AI อ่าน)
  async createManualBill(monthRaw: unknown, body: Record<string, unknown>, file: UploadedReceiptFile | undefined) {
    const month = parseMonth(monthRaw);
    const fields = parseBillFields(body ?? {});
    const note = text(body?.note, 'หมายเหตุ', 500);
    await this.assertOpen(this.prisma, month);
    let meta: Awaited<ReturnType<MonthlyAccountingService['storeFile']>> | null = null;
    if (file) {
      meta = await this.storeFile('purchase-bills', file, async (h) => ((await this.prisma.purchaseBill.findUnique({ where: { contentHash: h }, select: { id: true } })) ? 'ไฟล์นี้อัพไปแล้ว' : null));
      if ('reason' in meta) throw conflict(meta.reason);
    }
    const fileMeta = meta && 'meta' in meta ? meta.meta : null;
    try {
      const bill = await this.prisma.purchaseBill.create({
        data: {
          ...(fields as Partial<Prisma.PurchaseBillCreateInput>),
          month,
          source: 'MANUAL',
          note,
          manualFields: Object.keys(fields),
          ...(fileMeta ?? {}),
          readStatus: 'NONE',
          createdById: currentUser()?.id ?? null,
        },
      });
      return { id: bill.id };
    } catch (err) {
      if (fileMeta) await this.storage.delete(fileMeta.storageKey).catch(() => undefined);
      if (isContentHashConflict(err)) throw conflict('ไฟล์นี้อัพไปแล้ว');
      throw err;
    }
  }

  // แก้ช่องข้อมูล / หมายเหตุ / ย้ายเดือน - ส่ง expectedUpdatedAt ที่เห็นบนหน้าจอ (เปลี่ยนไปแล้ว = 409)
  // ช่องที่คนแก้จดใน manualFields - AI อ่านซ้ำไม่ทับ · ไม่บังคับเหตุผล (ยังเป็นข้อมูลร่างจนกว่าจะกดส่งเดือน) แต่เขียนประวัติทุกครั้ง
  async updateBill(id: string, body: Record<string, unknown>) {
    const fields = parseBillFields(body ?? {});
    const note = 'note' in (body ?? {}) ? text(body.note, 'หมายเหตุ', 500) : undefined;
    const month = 'month' in (body ?? {}) ? parseMonth(body.month) : undefined;
    const expected = body?.expectedUpdatedAt;
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "PurchaseBill" WHERE "id" = ${id} FOR UPDATE`;
      const cur = await tx.purchaseBill.findUnique({ where: { id } });
      if (!cur || cur.cancelledAt) throw new NotFoundException({ error: 'ไม่พบบิลนี้ หรือถูกยกเลิกแล้ว' });
      if (typeof expected === 'string' && cur.updatedAt.toISOString() !== expected) throw conflict('บิลนี้ถูกแก้จากที่อื่นไปแล้ว - โหลดใหม่แล้วลองอีกครั้ง');
      await this.assertOpen(tx, cur.month);
      if (month && month !== cur.month) await this.assertOpen(tx, month);

      const changes: Record<string, { from: unknown; to: unknown }> = {};
      const changedFields: PurchaseBillField[] = [];
      for (const [k, v] of Object.entries(fields) as Array<[PurchaseBillField, unknown]>) {
        const from = comparable(cur[k]);
        const to = comparable(v);
        if (from !== to) {
          changes[k] = { from, to };
          changedFields.push(k);
        }
      }
      if (note !== undefined && note !== cur.note) changes.note = { from: cur.note, to: note };
      if (month && month !== cur.month) changes.month = { from: cur.month, to: month };
      if (!Object.keys(changes).length) return;
      const data: Prisma.PurchaseBillUpdateInput = {};
      for (const k of changedFields) (data as Record<string, unknown>)[k] = fields[k];
      if ('note' in changes) data.note = note;
      if ('month' in changes) data.month = month;
      data.manualFields = [...new Set([...cur.manualFields, ...changedFields])];
      await tx.purchaseBill.update({ where: { id }, data });
      await writeAudit(tx, { entity: 'PurchaseBill', entityId: id, action: 'update', remark: 'month' in changes ? `ย้ายไปเดือน ${month}` : 'แก้ข้อมูลบิลซื้อ', changes });
    });
    return { ok: true };
  }

  async cancelBill(id: string, body: { remark?: unknown }) {
    const remark = requireRemark(body?.remark, 'กรุณาระบุเหตุผลที่ยกเลิก');
    await this.prisma.$transaction(async (tx) => {
      const cur = await tx.purchaseBill.findUnique({ where: { id } });
      if (!cur || cur.cancelledAt) throw new NotFoundException({ error: 'ไม่พบบิลนี้ หรือถูกยกเลิกแล้ว' });
      await this.assertOpen(tx, cur.month);
      await tx.purchaseBill.update({ where: { id }, data: { cancelledAt: new Date(), cancelReason: remark, cancelledById: currentUser()?.id ?? null, contentHash: null } });
      await writeAudit(tx, {
        entity: 'PurchaseBill',
        entityId: id,
        action: 'cancel',
        remark,
        changes: { month: { from: cur.month, to: null }, billNo: { from: cur.billNo, to: null }, sellerName: { from: cur.sellerName, to: null }, totalAmount: { from: num(cur.totalAmount), to: null } },
      });
    });
    return { ok: true };
  }

  // ให้ AI อ่านใหม่ (ช่องที่คนแก้แล้วคงไว้)
  async rereadBill(id: string) {
    if (!this.aiEnabled) throw bad('ระบบยังไม่ได้เปิดใช้ AI (ไม่มี ANTHROPIC_API_KEY)');
    const cur = await this.prisma.purchaseBill.findUnique({ where: { id }, select: { month: true, storageKey: true, cancelledAt: true, readStatus: true } });
    if (!cur || cur.cancelledAt) throw new NotFoundException({ error: 'ไม่พบบิลนี้' });
    if (!cur.storageKey) throw bad('บิลนี้ไม่มีไฟล์ให้อ่าน');
    if (cur.readStatus === 'PENDING') return { ok: true };
    await this.assertOpen(this.prisma, cur.month);
    await this.prisma.purchaseBill.update({ where: { id }, data: { readStatus: 'PENDING', readError: null } });
    this.reads.enqueue(id);
    return { ok: true };
  }

  async billFile(id: string) {
    const b = await this.prisma.purchaseBill.findUnique({ where: { id }, select: { storageKey: true, mimeType: true, billNo: true } });
    if (!b?.storageKey) throw new NotFoundException({ error: 'ไม่มีไฟล์' });
    const ext = b.storageKey.slice(b.storageKey.lastIndexOf('.') + 1);
    return { data: await this.storage.get(b.storageKey), mimeType: b.mimeType ?? 'application/octet-stream', fileName: `บิลซื้อ-${b.billNo ?? id}.${ext}` };
  }

  // ---------- ส่งบิลทางไลน์เลขา (รอบ 2) ----------
  // แต่ละรูป/ไฟล์ = 1 event ของไลน์ · รูปที่ส่งพร้อมกันมี imageSet เดียวกัน = 1 ชุด ตอบการ์ดเดียวเมื่อครบชุด
  // ชุดของบิลจำจากชื่อไฟล์ "line-<ชุด>-<ลำดับ>…" (ไม่ต้องเพิ่มคอลัมน์) · ตัวนับรอครบชุดอยู่ในหน่วยความจำ (เซิร์ฟเวอร์ตัวเดียว)

  private readonly lineBatches = new Map<string, { total: number; done: number; ids: string[]; reads: Promise<void>[]; skipped: Array<{ name: string; reason: string }>; at: number }>();

  private static batchPrefix = (batch: string) => `line-${batch}-`;

  // เดือนที่ยังไม่ล็อก เริ่มจากเดือนนี้ (เวลาไทย)
  private async openMonthFrom(month: string): Promise<string> {
    let m = month;
    for (let i = 0; i < 3; i++) {
      const lock = await this.prisma.accountingMonth.findUnique({ where: { month: m }, select: { sentAt: true } });
      if (!lock?.sentAt) return m;
      m = shiftMonth(m, 1);
    }
    return m;
  }

  // รับ 1 รูป/ไฟล์จากไลน์ - คืน complete = ชุดนี้ครบแล้ว (ผู้เรียกตอบการ์ดด้วย finishLineBatch)
  async intakeLineFile(input: { batch: string; index: number; total: number; buffer: Buffer; fileName?: string }): Promise<{ complete: boolean }> {
    const now = Date.now();
    for (const [k, v] of this.lineBatches) if (now - v.at > 60 * 60 * 1000) this.lineBatches.delete(k);
    let state = this.lineBatches.get(input.batch);
    if (!state) {
      state = { total: Math.max(1, input.total), done: 0, ids: [], reads: [], skipped: [], at: now };
      this.lineBatches.set(input.batch, state);
    }
    const label = input.fileName || `รูปที่ ${input.index}`;
    try {
      const type = detectAttachmentType(input.buffer);
      const safeName = (input.fileName ?? '').replace(/[^\w.฀-๿-]+/g, '_').slice(0, 80);
      const name = `${MonthlyAccountingService.batchPrefix(input.batch)}${String(input.index).padStart(2, '0')}${safeName ? `-${safeName}` : type ? `.${type.ext}` : ''}`;
      const stored = await this.storeFile('purchase-bills', { buffer: input.buffer, size: input.buffer.length, originalname: name, mimetype: type?.mimeType ?? '' } as UploadedReceiptFile, async (h) => {
        const dup = await this.prisma.purchaseBill.findUnique({ where: { contentHash: h }, select: { month: true } });
        return dup ? `ส่งไปแล้ว (เดือน ${monthText(dup.month)})` : null;
      });
      if ('reason' in stored) state.skipped.push({ name: label, reason: stored.reason });
      else {
        const month = await this.openMonthFrom(bangkokToday().slice(0, 7));
        try {
          const row = await this.prisma.purchaseBill.create({
            data: { month, source: 'LINE', ...stored.meta, readStatus: this.aiEnabled ? 'PENDING' : 'NONE', createdById: null },
            select: { id: true },
          });
          state.ids.push(row.id);
          if (this.aiEnabled) state.reads.push(this.readOne(row.id).catch((e: unknown) => console.error('อ่านบิลจากไลน์ไม่สำเร็จ:', e instanceof Error ? e.message : e)));
        } catch (err) {
          await this.storage.delete(stored.meta.storageKey).catch(() => undefined);
          state.skipped.push({ name: label, reason: isContentHashConflict(err) ? 'ส่งไปแล้ว' : 'บันทึกไม่สำเร็จ' });
          if (!isContentHashConflict(err)) console.error('บันทึกบิลจากไลน์ไม่สำเร็จ:', err instanceof Error ? err.message : err);
        }
      }
    } finally {
      state.done += 1;
    }
    return { complete: state.done >= state.total };
  }

  // รอ AI อ่านทั้งชุด -> รวมรูปที่เป็นบิลเดียวกัน -> ย้ายไปเดือนตามวันที่บิล -> ข้อมูลสำหรับการ์ด
  async finishLineBatch(batch: string) {
    const state = this.lineBatches.get(batch);
    this.lineBatches.delete(batch);
    if (state) await Promise.all(state.reads);
    // 50 ทวิ ที่ส่งปนมา (ผู้ใช้ 2026-12-10): ออกจากบิลซื้อ แล้วไปจับคู่ TV แยก
    const certificates: string[] = [];
    for (const r of await this.batchBills(batch)) {
      if (!isWhtCertificate(r)) continue;
      await this.wht.takeOut(r.id);
      certificates.push(r.id);
    }
    const merged = await this.mergeBatchPages(batch);
    await this.placeBatchByBillDate(batch);
    const rows = await this.batchBills(batch);
    const months = [...new Set(rows.map((r) => r.month))].sort();
    const views = await Promise.all(months.map((m) => this.getMonth(m)));
    const byId = new Map(views.flatMap((v) => v.bills).map((b) => [b.id, b]));
    const bills = rows
      .map((r) => byId.get(r.id))
      .filter((b): b is NonNullable<typeof b> => !!b)
      .map((b) => ({ ...b, pages: merged.pages.get(b.id) }));
    const totals = await Promise.all((months.length ? months : [await this.openMonthFrom(bangkokToday().slice(0, 7))]).map((m) => this.monthTotals(m)));
    return { bills, skipped: state?.skipped ?? [], merged: merged.count, totals, certificates };
  }

  private batchBills(batch: string) {
    return this.prisma.purchaseBill.findMany({
      where: { source: 'LINE', cancelledAt: null, originalName: { startsWith: MonthlyAccountingService.batchPrefix(batch) } },
      orderBy: { originalName: 'asc' },
    });
  }

  // รูปหลายใบที่ผู้ขาย + เลขที่บิลเดียวกันในชุดเดียว = หน้าของบิลเดียว: รวมเป็น PDF ไว้ที่บิลแรก ยกเลิกใบที่เหลือ (ไม่ลบไฟล์)
  private async mergeBatchPages(batch: string): Promise<{ count: number; pages: Map<string, number> }> {
    const rows = await this.batchBills(batch);
    const key = (b: BillRow) => (b.billNo ? `${b.sellerTaxId ?? (b.sellerName ?? '').replace(/\s+/g, '').toLowerCase()}|${b.billNo}` : '');
    const groups = new Map<string, BillRow[]>();
    for (const r of rows) {
      const k = key(r);
      if (!k || k.startsWith('|')) continue;
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    let count = 0;
    const pages = new Map<string, number>();
    for (const group of groups.values()) {
      if (group.length < 2 || group.some((g) => !g.storageKey || !/^(application\/pdf|image\/(jpeg|png))$/.test(g.mimeType ?? ''))) continue;
      const [first, ...rest] = group;
      const pdf = await PDFDocument.create();
      for (const g of group) {
        const data = await this.storage.get(g.storageKey!);
        if (g.mimeType === 'application/pdf') {
          const src = await PDFDocument.load(data, { ignoreEncryption: true });
          for (const p of await pdf.copyPages(src, src.getPageIndices())) pdf.addPage(p);
        } else {
          const img = g.mimeType === 'image/png' ? await pdf.embedPng(data) : await pdf.embedJpg(data);
          const page = pdf.addPage([img.width, img.height]);
          page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
        }
      }
      const buffer = Buffer.from(await pdf.save());
      const stored = await this.storeFile('purchase-bills', { buffer, size: buffer.length, originalname: `${first.originalName}-รวม${group.length}หน้า.pdf`, mimetype: 'application/pdf' } as UploadedReceiptFile, async () => null);
      if ('reason' in stored) continue;
      // ช่องที่บิลแรกยังว่าง (เช่น ยอดรวมอยู่หน้าสุดท้าย) เอาจากหน้าถัดไป
      const fill: Record<string, unknown> = {};
      for (const f of PURCHASE_BILL_FIELDS) if (first[f] === null) {
        const v = rest.find((r) => r[f] !== null)?.[f];
        if (v !== undefined && v !== null) fill[f] = v;
      }
      await this.prisma.$transaction(async (tx) => {
        await tx.purchaseBill.update({ where: { id: first.id }, data: { ...fill, ...stored.meta } });
        for (const r of rest) {
          const remark = `รวมเป็นหน้าถัดไปของบิล ${first.billNo}`;
          await tx.purchaseBill.update({ where: { id: r.id }, data: { cancelledAt: new Date(), cancelReason: remark, contentHash: null } });
          await writeAudit(tx, { entity: 'PurchaseBill', entityId: r.id, action: 'cancel', remark, changes: { mergedInto: { from: null, to: first.id } } });
        }
        await writeAudit(tx, { entity: 'PurchaseBill', entityId: first.id, action: 'update', remark: `รวม ${group.length} หน้าจากไลน์เป็นไฟล์เดียว`, changes: { storageKey: { from: first.storageKey, to: stored.meta.storageKey } } });
      });
      count += rest.length;
      pages.set(first.id, group.length);
    }
    return { count, pages };
  }

  // วันที่บิลอยู่เดือนก่อน และเดือนนั้นยังไม่ส่งบัญชี (ไม่เกิน 6 เดือน) = ย้ายไปเดือนของบิล
  private async placeBatchByBillDate(batch: string) {
    for (const r of await this.batchBills(batch)) {
      if (!r.billDate) continue;
      const billMonth = r.billDate.toISOString().slice(0, 7);
      const gap = monthsBetween(billMonth, r.month);
      if (gap < 1 || gap > 6) continue;
      const lock = await this.prisma.accountingMonth.findUnique({ where: { month: billMonth }, select: { sentAt: true } });
      if (lock?.sentAt) continue;
      await this.prisma.$transaction(async (tx) => {
        await tx.purchaseBill.update({ where: { id: r.id }, data: { month: billMonth } });
        await writeAudit(tx, { entity: 'PurchaseBill', entityId: r.id, action: 'update', remark: 'บิลจากไลน์ ย้ายไปเดือนของวันที่บิล', changes: { month: { from: r.month, to: billMonth } } });
      });
    }
  }

  async monthTotals(month: string) {
    const view = await this.getMonth(month);
    const bills = view.bills;
    return {
      month,
      count: bills.length,
      inTax: bills.filter((b) => b.checks.inPurchaseTax).length,
      vat: Math.round(bills.filter((b) => b.checks.inPurchaseTax).reduce((a, b) => a + (b.vatAmount ?? 0), 0) * 100) / 100,
      problems: bills.filter((b) => b.readStatus !== 'PENDING' && b.checks.level === 'error').length,
      toCheck: bills.filter((b) => b.readStatus !== 'PENDING' && b.checks.level === 'warn').length,
      reading: bills.filter((b) => b.readStatus === 'PENDING').length,
      documents: view.documents.length,
      sent: !!view.lock,
    };
  }

  async currentOpenMonth() {
    return this.openMonthFrom(bangkokToday().slice(0, 7));
  }

  // ปุ่ม "ย้ายไปเดือนก่อน" ของการ์ด - ทั้งชุด
  async moveLineBatchBack(batch: string): Promise<string> {
    const rows = await this.batchBills(batch);
    if (!rows.length) return 'ไม่พบบิลชุดนี้ (อาจยกเลิกไปแล้ว)';
    const moved: string[] = [];
    for (const r of rows) {
      const target = shiftMonth(r.month, -1);
      try {
        await this.updateBill(r.id, { month: target });
        moved.push(target);
      } catch (err) {
        return `ย้ายไม่ได้: ${err instanceof ConflictException ? String((err.getResponse() as { error?: string }).error ?? err.message) : 'ลองใหม่อีกครั้ง'}`;
      }
    }
    return `ย้ายบิล ${rows.length} ใบไปเดือน ${[...new Set(moved)].map(monthText).join(', ')} แล้ว`;
  }

  async lineBatchCount(batch: string) {
    return (await this.batchBills(batch)).length;
  }

  // ปุ่ม "ยกเลิกชุดนี้" (หลังกดยืนยัน)
  async cancelLineBatch(batch: string): Promise<string> {
    const rows = await this.batchBills(batch);
    if (!rows.length) return 'ไม่พบบิลชุดนี้ (อาจยกเลิกไปแล้ว)';
    for (const r of rows) {
      try {
        await this.cancelBill(r.id, { remark: 'ยกเลิกจากไลน์ (ส่งผิด)' });
      } catch (err) {
        return `ยกเลิกไม่ได้: ${err instanceof ConflictException ? String((err.getResponse() as { error?: string }).error ?? err.message) : 'ลองใหม่อีกครั้ง'}`;
      }
    }
    return `ยกเลิกบิล ${rows.length} ใบแล้ว`;
  }

  private async readOne(id: string) {
    const row = await this.prisma.purchaseBill.findUnique({ where: { id } });
    if (!row || row.readStatus !== 'PENDING' || !row.storageKey || row.cancelledAt) return;
    let ex: PurchaseBillExtraction | null;
    try {
      ex = await this.extractor.extract(await this.storage.get(row.storageKey), row.mimeType ?? 'image/jpeg');
    } catch {
      ex = { error: 'อ่านไฟล์ไม่สำเร็จ' };
    }
    await this.prisma.$transaction(async (tx) => {
      const cur = await tx.purchaseBill.findUnique({ where: { id } });
      if (!cur || cur.readStatus !== 'PENDING') return;
      if (!ex || 'error' in ex) {
        await tx.purchaseBill.update({ where: { id }, data: { readStatus: ex ? 'FAILED' : 'NONE', readError: ex && 'error' in ex ? ex.error : null } });
        return;
      }
      const fields = readingToFields(ex.reading);
      const data: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(fields)) if (!cur.manualFields.includes(k)) data[k] = v;
      await tx.purchaseBill.update({
        where: { id },
        data: { ...data, readStatus: 'DONE', readError: null, extraction: ex as object, extractionSource: this.extractor.source },
      });
    });
  }

  // ---------- เอกสารอื่นๆ ----------

  async createDocument(monthRaw: unknown, body: Record<string, unknown>, file: UploadedReceiptFile | undefined) {
    const month = parseMonth(monthRaw);
    const category = text(body?.category, 'หมวด', 80);
    if (!category) throw bad('กรุณาใส่หมวด');
    const title = text(body?.title, 'ชื่อเอกสาร', 200) ?? cleanText(file?.originalname) ?? category;
    const note = text(body?.note, 'หมายเหตุ', 500);
    if (!file && !note) throw bad('ต้องแนบไฟล์ หรือเขียนหมายเหตุ (เช่น ส่งต้นฉบับทางไปรษณีย์)');
    await this.assertOpen(this.prisma, month);
    let fileMeta: StoredMeta | null = null;
    if (file) {
      const stored = await this.storeFile('accounting-docs', file, async (h) => {
        const dup = await this.prisma.accountingDocument.findUnique({ where: { contentHash: h }, select: { month: true } });
        return dup ? `ไฟล์นี้อัพไปแล้ว (เดือน ${dup.month})` : null;
      });
      if ('reason' in stored) throw conflict(stored.reason);
      fileMeta = stored.meta;
    }
    try {
      const doc = await this.prisma.accountingDocument.create({
        data: { month, category, title, note, source: 'UPLOAD', ...(fileMeta ?? {}), createdById: currentUser()?.id ?? null },
      });
      return { id: doc.id };
    } catch (err) {
      if (fileMeta) await this.storage.delete(fileMeta.storageKey).catch(() => undefined);
      if (isContentHashConflict(err)) throw conflict('ไฟล์นี้อัพไปแล้ว');
      throw err;
    }
  }

  async updateDocument(id: string, body: Record<string, unknown>) {
    await this.prisma.$transaction(async (tx) => {
      const cur = await tx.accountingDocument.findUnique({ where: { id } });
      if (!cur || cur.cancelledAt) throw new NotFoundException({ error: 'ไม่พบเอกสารนี้' });
      if (typeof body?.expectedUpdatedAt === 'string' && cur.updatedAt.toISOString() !== body.expectedUpdatedAt) throw conflict('เอกสารนี้ถูกแก้จากที่อื่นไปแล้ว - โหลดใหม่');
      await this.assertOpen(tx, cur.month);
      const next = {
        category: 'category' in body ? text(body.category, 'หมวด', 80) : cur.category,
        title: 'title' in body ? text(body.title, 'ชื่อเอกสาร', 200) : cur.title,
        note: 'note' in body ? text(body.note, 'หมายเหตุ', 500) : cur.note,
        month: 'month' in body ? parseMonth(body.month) : cur.month,
      };
      if (!next.category || !next.title) throw bad('หมวดและชื่อเอกสารต้องไม่ว่าง');
      if (next.month !== cur.month) await this.assertOpen(tx, next.month);
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const k of ['category', 'title', 'note', 'month'] as const) if (next[k] !== cur[k]) changes[k] = { from: cur[k], to: next[k] };
      if (!Object.keys(changes).length) return;
      await tx.accountingDocument.update({ where: { id }, data: { category: next.category, title: next.title, note: next.note, month: next.month } });
      await writeAudit(tx, { entity: 'AccountingDocument', entityId: id, action: 'update', remark: 'แก้ข้อมูลเอกสาร', changes });
    });
    return { ok: true };
  }

  async cancelDocument(id: string, body: { remark?: unknown }) {
    const remark = requireRemark(body?.remark, 'กรุณาระบุเหตุผลที่ยกเลิก');
    await this.prisma.$transaction(async (tx) => {
      const cur = await tx.accountingDocument.findUnique({ where: { id } });
      if (!cur || cur.cancelledAt) throw new NotFoundException({ error: 'ไม่พบเอกสารนี้' });
      await this.assertOpen(tx, cur.month);
      await tx.accountingDocument.update({ where: { id }, data: { cancelledAt: new Date(), cancelReason: remark, cancelledById: currentUser()?.id ?? null, contentHash: null } });
      await writeAudit(tx, { entity: 'AccountingDocument', entityId: id, action: 'cancel', remark, changes: { title: { from: cur.title, to: null }, month: { from: cur.month, to: null } } });
    });
    return { ok: true };
  }

  async documentFile(id: string) {
    const d = await this.prisma.accountingDocument.findUnique({ where: { id }, select: { storageKey: true, mimeType: true, title: true } });
    if (!d?.storageKey) throw new NotFoundException({ error: 'ไม่มีไฟล์' });
    const ext = d.storageKey.slice(d.storageKey.lastIndexOf('.') + 1);
    return { data: await this.storage.get(d.storageKey), mimeType: d.mimeType ?? 'application/octet-stream', fileName: `${d.title}.${ext}` };
  }

  // ---------- ภายใน ----------

  // ตรวจชนิดไฟล์จาก byte แรก + กันไฟล์ซ้ำ แล้วเก็บลง storage (ยังไม่สร้างแถว - ผู้เรียกลบไฟล์เองถ้าสร้างแถวไม่สำเร็จ)
  private async storeFile(folder: string, file: UploadedReceiptFile, duplicateOf: (hash: string) => Promise<string | null>): Promise<{ meta: StoredMeta } | { reason: string }> {
    const type = detectAttachmentType(file.buffer);
    if (!type) return { reason: 'ต้องเป็นรูป JPEG/PNG/WebP หรือ PDF' };
    if (file.size > MAX_ACCOUNTING_FILE_BYTES) return { reason: 'ไฟล์ใหญ่เกิน 15 MB' };
    const contentHash = contentHashOf(file.buffer);
    const dup = await duplicateOf(contentHash);
    if (dup) return { reason: dup };
    const now = new Date();
    const ym = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const meta: StoredMeta = {
      storageKey: `${folder}/${ym}/${randomUUID()}.${type.ext}`,
      mimeType: type.mimeType,
      sizeBytes: file.size,
      originalName: file.originalname || null,
      contentHash,
    };
    await this.storage.put(meta.storageKey, file.buffer, meta.mimeType);
    return { meta };
  }

  private toBillDto(b: BillRow, duplicates: Array<{ id: string; month: string }>) {
    const dto = {
      id: b.id,
      month: b.month,
      source: b.source,
      sellerName: b.sellerName,
      sellerTaxId: b.sellerTaxId,
      sellerBranch: b.sellerBranch,
      billNo: b.billNo,
      billDate: iso(b.billDate),
      baseAmount: num(b.baseAmount),
      vatAmount: num(b.vatAmount),
      totalAmount: num(b.totalAmount),
      buyerName: b.buyerName,
      buyerTaxId: b.buyerTaxId,
      note: b.note,
      manualFields: b.manualFields,
      hasFile: !!b.storageKey,
      mimeType: b.mimeType,
      originalName: b.originalName,
      readStatus: b.readStatus,
      readError: b.readError,
      documentType: (b.extraction as { reading?: { documentType?: string } } | null)?.reading?.documentType ?? null,
      createdAt: b.createdAt.toISOString(),
      updatedAt: b.updatedAt.toISOString(),
    };
    const checks = checkPurchaseBill({ ...dto, uncertainFields: storedExtractionUncertain(b) }, duplicates);
    // 50 ทวิ ที่อัพเข้าหน้าบิลซื้อ: ไม่ใช่บิลซื้อ - ยกเลิกแล้วส่งรูปเข้าไลน์เลขา หรือแนบที่หน้า 50 ทวิ
    if (dto.documentType === 'WHT_CERTIFICATE') {
      checks.issues.unshift({ code: 'wht-certificate', level: 'error', text: 'นี่คือ 50 ทวิ ไม่ใช่บิลซื้อ - ยกเลิกแถวนี้ แล้วแนบที่หน้าติดตาม 50 ทวิ หรือส่งรูปเข้าไลน์เลขา' });
      checks.level = 'error';
      checks.inPurchaseTax = false;
    }
    return { ...dto, checks };
  }

  private toDocDto(d: Prisma.AccountingDocumentGetPayload<object>) {
    return {
      id: d.id,
      month: d.month,
      category: d.category,
      title: d.title,
      note: d.note,
      source: d.source,
      hasFile: !!d.storageKey,
      mimeType: d.mimeType,
      originalName: d.originalName,
      sizeBytes: d.sizeBytes,
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.updatedAt.toISOString(),
    };
  }
}

type StoredMeta = { storageKey: string; mimeType: string; sizeBytes: number; originalName: string | null; contentHash: string };
