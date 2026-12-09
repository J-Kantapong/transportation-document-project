import { HttpException, Inject, Injectable } from '@nestjs/common';
import { writeAudit } from '../audit/audit-log.js';
import { SELLER_PROFILE } from '../billing/seller-profile.js';
import { TaxInvoiceService } from '../billing/tax-invoice.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RECEIPT_STORAGE, type ReceiptStorage } from '../receipts/receipt-storage.js';
import type { CertProposal } from './wht-card.js';
import { matchCertificate, type PendingTv } from './wht-match.js';

// 50 ทวิ ที่ลูกค้าส่งมาทางไลน์เลขา (ผู้ใช้ 2026-12-10 "ช่วยแมช 50 ทวิ ให้ด้วย")
// รูปเข้ามาทางเดียวกับบิลซื้อ AI บอกว่าเป็น 50 ทวิ -> ยกเลิกแถวบิลซื้อ (ไม่ใช่บิลซื้อ) แล้วเสนอ TV ที่ตรง
// บันทึกจริงเมื่อกดปุ่ม "บันทึก" เท่านั้น (ใช้ TaxInvoiceService.createCertificate ตัวเดียวกับหน้าเว็บ)

type BillRow = {
  id: string;
  sellerName: string | null;
  sellerTaxId: string | null;
  billNo: string | null;
  billDate: Date | null;
  baseAmount: unknown;
  buyerName: string | null;
  buyerTaxId: string | null;
  extraction: unknown;
  storageKey: string | null;
  originalName: string | null;
};

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const readingOf = (b: { extraction: unknown }) => (b.extraction as { reading?: { documentType?: string; whtAmount?: number | null } } | null)?.reading;

export const isWhtCertificate = (b: { extraction: unknown }) => readingOf(b)?.documentType === 'WHT_CERTIFICATE';

const errorText = (err: unknown) => {
  if (err instanceof HttpException) {
    const r = err.getResponse() as { error?: string; message?: string } | string;
    return typeof r === 'string' ? r : (r.error ?? r.message ?? err.message);
  }
  throw err;
};

@Injectable()
export class WhtIntakeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly taxInvoices: TaxInvoiceService,
    @Inject(RECEIPT_STORAGE) private readonly storage: ReceiptStorage,
  ) {}

  // แถวบิลซื้อที่เป็น 50 ทวิ: ยกเลิกออกจากบิลซื้อ (ไฟล์ยังอยู่ ใช้ตอนกดบันทึก)
  async takeOut(id: string) {
    await this.prisma.$transaction(async (tx) => {
      const cur = await tx.purchaseBill.findUnique({ where: { id }, select: { cancelledAt: true, month: true, billNo: true } });
      if (!cur || cur.cancelledAt) return;
      const remark = 'เป็น 50 ทวิ ที่ลูกค้าส่งมา ไม่ใช่บิลซื้อ';
      await tx.purchaseBill.update({ where: { id }, data: { cancelledAt: new Date(), cancelReason: remark, contentHash: null } });
      await writeAudit(tx, { entity: 'PurchaseBill', entityId: id, action: 'cancel', remark, changes: { month: { from: cur.month, to: null }, billNo: { from: cur.billNo, to: null } } });
    });
  }

  async propose(billId: string): Promise<CertProposal> {
    const b = await this.prisma.purchaseBill.findUnique({ where: { id: billId } });
    if (!b) throw new Error('ไม่พบไฟล์ 50 ทวิ');
    const whtAmount = num(readingOf(b)?.whtAmount ?? null);
    const p: CertProposal = {
      billId,
      payerName: b.sellerName,
      certificateNo: b.billNo,
      date: iso(b.billDate),
      paidAmount: num(b.baseAmount),
      whtAmount,
      status: 'none',
      matches: [],
      warnings: [],
    };
    if (b.buyerTaxId && b.buyerTaxId !== SELLER_PROFILE.taxId) p.warnings.push(`ผู้ถูกหักในใบไม่ใช่บริษัทเรา (${b.buyerName ?? b.buyerTaxId})`);
    if (whtAmount === null || whtAmount <= 0) return { ...p, reason: 'อ่านยอดภาษีที่หักไม่ออก' };
    if (!b.sellerTaxId) return { ...p, reason: 'อ่านเลขผู้เสียภาษีของผู้จ่ายไม่ออก' };
    const customers = await this.prisma.customer.findMany({ where: { taxId: b.sellerTaxId }, select: { id: true } });
    if (!customers.length) return { ...p, reason: `ไม่พบลูกค้าเลขผู้เสียภาษี ${b.sellerTaxId}` };
    const customerIds = customers.map((c) => c.id);

    // ส่งใบเดิมซ้ำ: มี 50 ทวิ ของลูกค้านี้ ยอดเท่ากัน (และเลขที่ตรง ถ้าบันทึกเลขไว้) อยู่แล้ว
    const existing = await this.prisma.whtCertificate.findMany({
      where: { customerId: { in: customerIds }, cancelledAt: null, amount: whtAmount },
      select: { id: true, certificateNo: true, certificateDate: true, taxInvoices: { select: { taxInvoiceNo: true, serviceTotal: true } } },
    });
    const same = existing.find((c) => {
      if (c.certificateNo && b.billNo) return c.certificateNo.replace(/\s/g, '') === b.billNo.replace(/\s/g, '');
      const service = c.taxInvoices.reduce((s, t) => s + Number(t.serviceTotal), 0);
      return p.paidAmount === null || Math.abs(service - p.paidAmount) <= 1;
    });
    if (same) {
      const missing = [...(same.certificateNo || !b.billNo ? [] : ['เลขที่']), ...(same.certificateDate || !b.billDate ? [] : ['วันที่'])];
      return { ...p, status: 'already', already: { certId: same.id, tvNos: same.taxInvoices.map((t) => t.taxInvoiceNo).sort(), missing } };
    }

    const pending = await this.prisma.taxInvoice.findMany({
      where: { customerId: { in: customerIds }, status: 'ISSUED', whtCertificateId: null, whtAmount: { gt: 0 } },
      select: { id: true, customerId: true, taxInvoiceNo: true, issueDate: true, serviceTotal: true, whtAmount: true, invoice: { select: { invoiceNo: true } } },
    });
    // 50 ทวิ ใบเดียวต้องเป็นของลูกค้ารายเดียว -> จับคู่แยกตามลูกค้า
    const byCustomer = new Map<string, PendingTv[]>();
    for (const t of pending) {
      const tv: PendingTv = { id: t.id, taxInvoiceNo: t.taxInvoiceNo, invoiceNo: t.invoice?.invoiceNo ?? null, issueDate: iso(t.issueDate)!, serviceTotal: Number(t.serviceTotal), whtAmount: Number(t.whtAmount) };
      byCustomer.set(t.customerId, [...(byCustomer.get(t.customerId) ?? []), tv]);
    }
    const cert = { whtAmount, paidAmount: p.paidAmount, date: p.date };
    const matches = [...byCustomer.values()].flatMap((tvs) => matchCertificate(cert, tvs));
    matches.sort((x, y) => Number(y.paidMatches) - Number(x.paidMatches) || Number(y.dateMatches) - Number(x.dateMatches) || x.tvs.length - y.tvs.length);
    if (!matches.length) {
      const waiting = pending.length ? `รอ 50 ทวิ อยู่ ${pending.length} ใบ แต่ยอดหักรวมไม่ตรง ${whtAmount.toFixed(2)}` : 'ลูกค้านี้ไม่มีใบกำกับที่รอ 50 ทวิ';
      return { ...p, reason: waiting };
    }
    return { ...p, status: 'match', matches: matches.slice(0, 3) };
  }

  // กด "บันทึก" ในการ์ด
  async confirm(billId: string, tvNos: string[]): Promise<string> {
    const b = (await this.prisma.purchaseBill.findUnique({ where: { id: billId } })) as (BillRow & { mimeType: string | null }) | null;
    if (!b || !isWhtCertificate(b) || !b.storageKey) return 'ไม่พบไฟล์ 50 ทวิ นี้';
    const whtAmount = num(readingOf(b)?.whtAmount ?? null);
    if (!whtAmount) return 'อ่านยอดภาษีที่หักไม่ออก - บันทึกในเว็บแทน';
    const tvs = await this.prisma.taxInvoice.findMany({ where: { taxInvoiceNo: { in: tvNos } }, select: { id: true, whtCertificateId: true } });
    if (tvs.length !== tvNos.length) return 'ไม่พบใบกำกับบางใบ - บันทึกในเว็บแทน';
    if (tvs.every((t) => t.whtCertificateId)) return `บันทึกไว้แล้ว · ${tvNos.join(' + ')}`;
    let buffer: Buffer;
    try {
      buffer = await this.storage.get(b.storageKey);
    } catch {
      return 'เปิดไฟล์ 50 ทวิ ไม่ได้ - ส่งรูปมาใหม่';
    }
    try {
      await this.taxInvoices.createCertificate(
        { method: 'PAPER', certificateNo: b.billNo ?? undefined, certificateDate: iso(b.billDate) ?? undefined, amount: whtAmount, note: 'ส่งจากไลน์', taxInvoiceIds: tvs.map((t) => t.id) },
        { buffer, size: buffer.length, originalname: b.originalName ?? '50tawi' },
      );
    } catch (err) {
      return `บันทึกไม่ได้: ${errorText(err)}`;
    }
    return `บันทึก 50 ทวิ แล้ว · ${tvNos.join(' + ')} เปลี่ยนเป็น "ได้แล้ว"`;
  }

  // ใบที่บันทึกไว้แล้วแต่ยังไม่มีเลขที่ / วันที่: เติมจากใบที่ส่งมา (ไม่ทับค่าที่มีอยู่)
  async fill(billId: string, certId: string): Promise<string> {
    const b = await this.prisma.purchaseBill.findUnique({ where: { id: billId }, select: { billNo: true, billDate: true, extraction: true } });
    if (!b || !isWhtCertificate(b)) return 'ไม่พบไฟล์ 50 ทวิ นี้';
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.whtCertificate.findUnique({ where: { id: certId }, select: { certificateNo: true, certificateDate: true, cancelledAt: true } });
      if (!cur || cur.cancelledAt) return 'ไม่พบ 50 ทวิ ที่บันทึกไว้ (อาจยกเลิกไปแล้ว)';
      const data: { certificateNo?: string; certificateDate?: Date } = {};
      if (!cur.certificateNo && b.billNo) data.certificateNo = b.billNo;
      if (!cur.certificateDate && b.billDate) data.certificateDate = b.billDate;
      if (!Object.keys(data).length) return 'ข้อมูลครบอยู่แล้ว';
      await tx.whtCertificate.update({ where: { id: certId }, data });
      await writeAudit(tx, {
        entity: 'WhtCertificate',
        entityId: certId,
        action: 'update',
        remark: 'เติมเลขที่/วันที่จาก 50 ทวิ ที่ส่งทางไลน์',
        changes: {
          ...(data.certificateNo ? { certificateNo: { from: null, to: data.certificateNo } } : {}),
          ...(data.certificateDate ? { certificateDate: { from: null, to: iso(data.certificateDate) } } : {}),
        },
      });
      return `เติม${data.certificateNo ? ` เลขที่ ${data.certificateNo}` : ''}${data.certificateDate ? ` วันที่ ${iso(data.certificateDate)}` : ''} แล้ว`;
    });
  }
}
