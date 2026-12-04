// หน้าแจ้งย้าย แท็บ "แจ้งย้ายแล้ว รอเลือก" (ผู้ใช้ 2026-12-02) - กติกาอยู่ใน after-transfer.ts
// สิทธิ์: อ่าน = ทุกฝ่าย, เลือก/ย้อน = สิทธิ์เดียวกับหน้าแจ้งย้าย (ADMIN + STAFF_ENTRY + STAFF_MOTO เฉพาะมอเตอร์ไซค์ผ่าน vehicleTypeWhere)
// - Claude เลือกเอง เพราะผู้ใช้ยังไม่ได้ตอบว่าใครกดได้
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { currentUser } from '../auth/request-context.js';
import { vehicleTypeWhere } from '../auth/vehicle-scope.js';
import { bangkokToday, isoOf, toDate } from '../overview/overview-calculator.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isSupplierProvince } from '../document-submission/supplier-route.js';
import { isAfterTransfer, type AfterTransfer } from './after-transfer.js';

const bad = (error: string) => new BadRequestException({ error });
const STALE = 'รถบางคันถูกเลือกหรือเปลี่ยนสถานะไปแล้ว กรุณาโหลดรายการใหม่';
const MAX_VEHICLES = 200;
const NOT_VOID = { invoice: { status: { not: 'VOID' } } } as const;

// รถแจ้งย้ายที่ทำขั้น 2 เสร็จแล้ว (ยังไม่ถูกลบ) - ตัวกรองร่วมของทั้งสองตาราง
const TRANSFER_DONE_WHERE = {
  deletedAt: null,
  transferDone: true,
  registrationProvince: { not: null },
  NOT: { registrationProvince: 'กรุงเทพมหานคร' },
} as const;

const LIST_INCLUDE = {
  customer: { select: { name: true } },
  brand: { select: { name: true } },
} as const;

type ListRow = {
  id: string;
  chassis: string;
  engine: string | null;
  body: string | null;
  registrationProvince: string | null;
  date: Date;
  transferCompletedDate: Date | null;
  transferBillCost: unknown;
  transferReceiptId: string | null;
  transferReceiptWaivedReason: string | null;
  returnedToCustomerDate: Date | null;
  returnedToCustomerNote: string | null;
  deliveredDate: Date | null;
  customer: { name: string };
  brand: { name: string };
};

function mapRow(v: ListRow) {
  return {
    id: v.id,
    chassis: v.chassis,
    engine: v.engine,
    body: v.body,
    brandName: v.brand.name,
    customerName: v.customer.name,
    registrationProvince: v.registrationProvince,
    viaSupplier: isSupplierProvince(v.registrationProvince), // จดต่อ = ส่งซับ (ไม่ใช่ตรวจรถที่ออฟฟิศ)
    date: isoOf(v.date),
    transferCompletedDate: v.transferCompletedDate ? isoOf(v.transferCompletedDate) : null,
    transferBillCost: v.transferBillCost === null ? null : Number(v.transferBillCost),
    hasTransferReceipt: v.transferReceiptId !== null,
    transferReceiptWaivedReason: v.transferReceiptWaivedReason,
    returnedToCustomerDate: v.returnedToCustomerDate ? isoOf(v.returnedToCustomerDate) : null,
    returnedToCustomerNote: v.returnedToCustomerNote,
  };
}

function parseIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string' || !id)) throw bad('ต้องเลือกรถอย่างน้อย 1 คัน');
  const ids = [...new Set(raw as string[])];
  if (ids.length === 0) throw bad('ต้องเลือกรถอย่างน้อย 1 คัน');
  if (ids.length > MAX_VEHICLES) throw bad(`เลือกได้ครั้งละไม่เกิน ${MAX_VEHICLES} คัน`);
  return ids;
}

@Injectable()
export class AfterTransferService {
  constructor(private readonly prisma: PrismaService) {}

  // pending = รอเลือก (ยังไม่ส่งตรวจ / ยังไม่มีการยื่น) · returned = ส่งคืนลูกค้าแล้ว ยังไม่ออกใบส่งงาน (ย้อนได้)
  async list() {
    const scope = vehicleTypeWhere(); // STAFF_CAR / STAFF_MOTO เห็นเฉพาะประเภทรถของตัวเอง
    const [pending, returned] = await Promise.all([
      this.prisma.vehicle.findMany({
        where: {
          ...TRANSFER_DONE_WHERE,
          afterTransfer: null,
          inspectionSentDate: null,
          documentSubmissions: { none: {} },
          deliveredDate: null,
          AND: [scope],
        },
        orderBy: [{ transferCompletedDate: 'asc' }, { date: 'asc' }, { chassis: 'asc' }],
        include: LIST_INCLUDE,
      }),
      this.prisma.vehicle.findMany({
        where: { ...TRANSFER_DONE_WHERE, afterTransfer: 'RETURN', deliveredDate: null, AND: [scope] },
        orderBy: [{ returnedToCustomerDate: 'asc' }, { chassis: 'asc' }],
        include: LIST_INCLUDE,
      }),
    ]);
    return { pending: pending.map(mapRow), returned: returned.map(mapRow) };
  }

  // เลือกทีละหลายคัน: CONTINUE = จดต่อ, RETURN = ส่งคืนลูกค้าจดเอง (ต้องมีวันที่ส่งคืน หมายเหตุไม่บังคับ)
  async choose(dto: { vehicleIds?: unknown; decision?: unknown; date?: unknown; note?: unknown }) {
    const ids = parseIds(dto?.vehicleIds);
    if (!isAfterTransfer(dto?.decision)) throw bad('ต้องเลือก จดต่อ หรือ ส่งคืนลูกค้า');
    const decision: AfterTransfer = dto.decision;
    if (dto.note !== undefined && dto.note !== null && typeof dto.note !== 'string') throw bad('หมายเหตุต้องเป็นข้อความ');
    const note = decision === 'RETURN' ? (dto.note as string | null | undefined)?.trim().slice(0, 300) || null : null;
    let date: Date | null = null;
    if (decision === 'RETURN') {
      const raw = typeof dto.date === 'string' ? dto.date.trim() : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || !Number.isFinite(Date.parse(raw))) throw bad('กรุณาระบุวันที่ส่งคืนลูกค้า');
      if (raw > bangkokToday()) throw bad('วันที่ส่งคืนต้องไม่เกินวันนี้');
      date = toDate(raw);
    }

    await this.prisma.$transaction(async (tx) => {
      const vehicles = await tx.vehicle.findMany({
        where: { id: { in: ids }, ...TRANSFER_DONE_WHERE, AND: [vehicleTypeWhere()] },
        select: { id: true, chassis: true, transferCompletedDate: true },
      });
      if (vehicles.length !== ids.length) throw new NotFoundException({ error: 'ไม่พบรถบางคัน หรือไม่ใช่งานแจ้งย้ายที่ทำเสร็จแล้ว' });
      if (date) {
        const early = vehicles.find((v) => v.transferCompletedDate && date! < v.transferCompletedDate);
        if (early) throw bad(`รถ ${early.chassis}: วันที่ส่งคืนต้องไม่ก่อนวันที่แจ้งย้ายเสร็จ (${isoOf(early.transferCompletedDate!)})`);
      }
      // เขียนเฉพาะคันที่ยังรอเลือกอยู่จริง - หน้าที่เปิดค้างไว้ / สองเครื่องกดพร้อมกัน = 409 ไม่เขียนทับ
      const { count } = await tx.vehicle.updateMany({
        where: { id: { in: ids }, afterTransfer: null, inspectionSentDate: null, documentSubmissions: { none: {} }, deliveredDate: null },
        data: { afterTransfer: decision, returnedToCustomerDate: date, returnedToCustomerNote: note },
      });
      if (count !== ids.length) throw new ConflictException({ error: STALE });
      const changes = JSON.stringify({
        afterTransfer: { from: null, to: decision },
        ...(date ? { returnedToCustomerDate: { from: null, to: isoOf(date) } } : {}),
        ...(note ? { returnedToCustomerNote: { from: null, to: note } } : {}),
      });
      await tx.vehicleEditLog.createMany({
        data: ids.map((vehicleId) => ({
          vehicleId,
          remark: decision === 'RETURN' ? `หลังแจ้งย้าย: ส่งคืนลูกค้าจดเอง${note ? ` (${note})` : ''}` : 'หลังแจ้งย้าย: จดต่อ',
          changes,
          editedById: currentUser()?.id ?? null,
        })),
      });
    });
    return { count: ids.length, decision };
  }

  // ย้อนการเลือก (เหตุผลบังคับ) = เปลี่ยนเป็น "รอเลือก"
  async undo(id: string, dto: { remark?: unknown }) {
    return this.change(id, { decision: null, remark: dto?.remark });
  }

  // แก้การเลือก (ผู้ใช้ 2026-12-04 "ทำปุ่มแก้ไขด้วย") เหตุผลบังคับ: decision CONTINUE / RETURN / null (= กลับไปรอเลือก)
  // RETURN -> RETURN = แก้วันที่ส่งคืน / หมายเหตุ · ด่านเดียวกับเดิม: จดต่อแก้ได้ก่อนส่งตรวจ / ยื่น / ส่งซับ
  // ส่งคืนลูกค้าแก้ได้ก่อนออกใบส่งงาน (ใบ DL ยกเลิกได้ที่รายงานส่งงาน)
  async change(id: string, dto: { decision?: unknown; date?: unknown; note?: unknown; remark?: unknown }) {
    const remark = typeof dto?.remark === 'string' ? dto.remark.trim() : '';
    if (!remark) throw bad('กรุณาระบุเหตุผลที่แก้การเลือก');
    const decision: AfterTransfer | null = dto?.decision === null ? null : isAfterTransfer(dto?.decision) ? dto.decision : (() => {
      throw bad('ต้องเลือก จดต่อ / ส่งคืนลูกค้า / รอเลือก');
    })();
    if (dto.note !== undefined && dto.note !== null && typeof dto.note !== 'string') throw bad('หมายเหตุต้องเป็นข้อความ');
    const note = decision === 'RETURN' ? (dto.note as string | null | undefined)?.trim().slice(0, 300) || null : null;
    let date: Date | null = null;
    if (decision === 'RETURN') {
      const raw = typeof dto.date === 'string' ? dto.date.trim() : '';
      if (!/^d{4}-d{2}-d{2}$/.test(raw) || !Number.isFinite(Date.parse(raw))) throw bad('กรุณาระบุวันที่ส่งคืนลูกค้า');
      if (raw > bangkokToday()) throw bad('วันที่ส่งคืนต้องไม่เกินวันนี้');
      date = toDate(raw);
    }
    const v = await this.prisma.vehicle.findFirst({
      where: { id, ...TRANSFER_DONE_WHERE, AND: [vehicleTypeWhere()] },
      select: {
        chassis: true,
        transferCompletedDate: true,
        afterTransfer: true,
        returnedToCustomerDate: true,
        returnedToCustomerNote: true,
        inspectionSentDate: true,
        deliveredDate: true,
        _count: { select: { documentSubmissions: true } },
        invoiceLines: { where: NOT_VOID, select: { id: true }, take: 1 },
      },
    });
    if (!v) throw new NotFoundException({ error: 'ไม่พบรถ หรือไม่ใช่งานแจ้งย้ายที่ทำเสร็จแล้ว' });
    if (!v.afterTransfer && decision === null) throw bad('รถคันนี้ยังไม่ได้เลือก จดต่อ / ส่งคืนลูกค้า');
    if (v.afterTransfer === 'CONTINUE' && (v.inspectionSentDate || v._count.documentSubmissions > 0)) {
      throw bad('รถคันนี้ส่งตรวจหรือยื่น/ส่งซับไปแล้ว - แก้การเลือกไม่ได้');
    }
    if (v.afterTransfer === 'RETURN' && (v.deliveredDate || v.invoiceLines.length)) {
      throw bad('รถคันนี้ออกใบส่งงานแล้ว - ยกเลิกใบส่งงานที่รายงานส่งงานก่อน');
    }
    if (date && v.transferCompletedDate && date < v.transferCompletedDate) {
      throw bad(`วันที่ส่งคืนต้องไม่ก่อนวันที่แจ้งย้ายเสร็จ (${isoOf(v.transferCompletedDate)})`);
    }
    const iso = (d: Date | null) => (d ? isoOf(d) : null);
    const changes: Record<string, { from: string | null; to: string | null }> = {};
    if (v.afterTransfer !== decision) changes.afterTransfer = { from: v.afterTransfer, to: decision };
    if (iso(v.returnedToCustomerDate) !== iso(date)) changes.returnedToCustomerDate = { from: iso(v.returnedToCustomerDate), to: iso(date) };
    if ((v.returnedToCustomerNote ?? null) !== note) changes.returnedToCustomerNote = { from: v.returnedToCustomerNote, to: note };
    if (!Object.keys(changes).length) throw bad('ข้อมูลเหมือนเดิม - ไม่มีอะไรต้องแก้');
    const label = (d: string | null) => (d === 'CONTINUE' ? 'จดต่อ' : d === 'RETURN' ? 'ส่งคืนลูกค้าจดเอง' : 'รอเลือก');

    await this.prisma.$transaction(async (tx) => {
      // เขียนเมื่อยังเป็นสถานะที่อ่านมา (ยังไม่ส่งตรวจ / ยื่น / ออกใบส่งงาน และไม่มีใครแก้ไปก่อน) - ไม่ตรง = 409
      const { count } = await tx.vehicle.updateMany({
        where: {
          id,
          afterTransfer: v.afterTransfer,
          returnedToCustomerDate: v.returnedToCustomerDate,
          inspectionSentDate: null,
          deliveredDate: null,
          documentSubmissions: { none: {} },
        },
        data: { afterTransfer: decision, returnedToCustomerDate: date, returnedToCustomerNote: note },
      });
      if (count !== 1) throw new ConflictException({ error: STALE });
      await tx.vehicleEditLog.create({
        data: {
          vehicleId: id,
          remark:
            decision === null
              ? `ย้อนการเลือกหลังแจ้งย้าย: ${remark}`
              : `แก้การเลือกหลังแจ้งย้าย (${label(v.afterTransfer)} -> ${label(decision)}): ${remark}`,
          changes: JSON.stringify(changes),
          editedById: currentUser()?.id ?? null,
        },
      });
    });
    return { id, afterTransfer: decision };
  }
}
