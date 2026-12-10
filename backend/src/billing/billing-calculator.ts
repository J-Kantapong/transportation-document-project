// คำนวณยอดใบวางบิลในนามบริษัท - ฟังก์ชันล้วน ไม่แตะฐานข้อมูล
// กติกา (ผู้ใช้ 2026-09-21, ตรวจกับบิลจริงใน Google Sheet "Invoice Tradeinter" แล้วตรงทุกสตางค์):
// - ค่าใบเสร็จกรมขนส่ง = เงินทดรองจ่าย ไม่คิด VAT ไม่หัก ณ ที่จ่าย
// - ทุกอย่างที่ไม่ใช่ค่าใบเสร็จ (ค่าดำเนินการ + ค่าใช้จ่ายอื่นๆ) คิด VAT 7% และเป็นฐานหัก ณ ที่จ่าย (ก่อน VAT)
// - "จำนวนเงินทั้งสิ้น" บนบิล = ค่าใบเสร็จ + ค่าดำเนินการ + VAT - หัก ณ ที่จ่าย
// VAT/หัก ณ ที่จ่าย ปัดเศษจากยอดรวมทั้งบิล ไม่ได้ปัดรายคันแล้วรวม (IV2026-104: 34,962.73 -> VAT 2,447.39, หัก 3% 1,048.88)

export const VAT_RATE = 7;

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export interface BillingTerms {
  vat: boolean;
  whtRate: number; // % อัตราปกติ
  whtSpecialRate: number | null; // % อัตราพิเศษชั่วคราว
  whtSpecialUntil: string | null; // ISO YYYY-MM-DD วันสุดท้ายที่ใช้อัตราพิเศษ
}

// อัตราหัก ณ ที่จ่ายที่ใช้กับบิลที่ออกวันที่ issueDate - อัตราพิเศษใช้ถึงสิ้นวัน whtSpecialUntil (รวมวันนั้น)
export function effectiveWhtRate(terms: BillingTerms, issueDate: string): number {
  if (terms.whtSpecialRate !== null && terms.whtSpecialUntil && issueDate <= terms.whtSpecialUntil) return terms.whtSpecialRate;
  return terms.whtRate;
}

export interface RateRow {
  id: string;
  label: string;
  vehicleKind: string; // CAR | MOTO | ANY
  ccMin: number | null;
  ccMax: number | null;
  chassisPrefix: string | null; // ราคาแยกตามรุ่น/ยี่ห้อผู้ผลิตที่ CC ทับซ้อนกัน (ผู้ใช้ 2026-09-28, MC Superbike)
  // ราคาแยกตามจังหวัดที่จดทะเบียน / ประเภทรถ (ผู้ใช้ 2026-10-09, บางบ่อ: จดสมุทรปราการ 935, ป้ายเหลือง รย.17 1,400) - null = ไม่จำกัด
  registrationProvince?: string | null;
  bodyPrefix?: string | null;
  amount: number;
  vatInclusive: boolean;
  includesReceipt: boolean; // ราคาเหมารวมค่าใบเสร็จแล้ว (YMAC)
  kind: string; // RATE_KINDS
  sortOrder: number;
}

// ราคาหลัก 1 แถวต่อคัน + ค่าเพิ่มที่บวกให้เองตามการยื่นของรถคันนั้น (ผู้ใช้ 2026-09-28, TWE: ขอใช้ +100, ด่วน +100 - "ขอใช้" = ขอใช้จังหวัดอื่น)
// PLATE_REQUEST (ผู้ใช้ 2026-09-28, Spac EV: "ขอใช้เลข" +98.13 แยกจาก "ขอใช้" ทางจังหวัด) = ขอใช้เลขทะเบียน (requestsPlateNumber)
// - คนละเรื่องกับช่องหักยอด "ลูกค้าชำระค่าขอใช้เลขเอง" (PLATE_REQUEST_DEDUCTION ในหน้าจอ) ซึ่งหักยอดที่คิดไปแล้ว ไม่ใช่การเสนอราคา
// TRANSFER_NOTICE (ผู้ใช้ 2026-09-28, Spac EV: "แจ้งย้าย" +182.24) = เฉพาะรถที่ Step 2 เข้าเงื่อนไข "แจ้งย้าย" จริง
// (registrationProvince ไม่ใช่กรุงเทพมหานคร ดู getTransferStatus ใน vehicles.service.ts) - ไม่ใช่ทุกคันและไม่ใช่ otherProvince
// PLATE_SWAP (ผู้ใช้ 2026-09-28, Spac EV: "สลับเลข" 1,720 รวม VAT เฉพาะรถยนต์) = รถคันนี้เป็น "รถใหม่" ของงานสลับเลข
// คิดเพิ่มจากค่าจดทะเบียนปกติ ส่วนค่าใบเสร็จกรมฯ ของรถเก่าเก็บแยกอีกยอด (InvoiceLine.swapReceiptAmount)
// PLATE_SWAP_GIVEN (ผู้ใช้ 2026-09-30, Spac EV: ลูกค้าจ่ายค่าสลับเลขเอง 504.67 ก่อน VAT) = ใบยื่นล่าสุดเป็น "มีคนทำสลับเลขมาให้"
// (SWAP_NORMAL / SWAP_AUCTION) - ค่าเพิ่มนี้แทนค่าสลับเลขเต็ม (PLATE_SWAP) จึงไม่ติ๊กคู่กันในรถคันเดียว
export const RATE_KINDS = ['BASE', 'OTHER_PROVINCE', 'URGENT', 'PLATE_REQUEST', 'TRANSFER_NOTICE', 'PLATE_SWAP', 'PLATE_SWAP_GIVEN'] as const;

// ค่าเพิ่มที่ใช้กับรถคันนี้: แถว OTHER_PROVINCE เมื่อเป็นรถขอใช้ (จดจังหวัดอื่น เช่น กรุงเทพฯ - ใบเสร็จมีค่าธรรมเนียมอื่นๆ 20 + ค่าคำขอ 10
// แทน 5, ผู้ใช้ 2026-09-28: ไม่ใช่ขอใช้เลขทะเบียน), URGENT เมื่อยื่นด่วน, PLATE_REQUEST เมื่อยื่นแบบขอใช้เลขทะเบียน (ชนิดรถต้องตรงหรือ ANY),
// TRANSFER_NOTICE เมื่อรถทำ "แจ้งย้าย" จริง (transferNotice)
export function suggestAddOns(
  rates: RateRow[],
  vehicle: { isMoto: boolean; otherProvince: boolean; urgent: boolean; requestedPlateNumber: boolean; transferNotice: boolean; plateSwap: boolean; plateSwapGiven?: boolean },
): RateRow[] {
  const kind = vehicle.isMoto ? 'MOTO' : 'CAR';
  return [...rates]
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .filter((r) => r.vehicleKind === 'ANY' || r.vehicleKind === kind)
    .filter(
      (r) =>
        (r.kind === 'OTHER_PROVINCE' && vehicle.otherProvince) ||
        (r.kind === 'URGENT' && vehicle.urgent) ||
        (r.kind === 'PLATE_REQUEST' && vehicle.requestedPlateNumber) ||
        (r.kind === 'TRANSFER_NOTICE' && vehicle.transferNotice) ||
        (r.kind === 'PLATE_SWAP' && vehicle.plateSwap) ||
        (r.kind === 'PLATE_SWAP_GIVEN' && !!vehicle.plateSwapGiven),
    );
}

// ค่าดำเนินการ (ก่อน VAT) ที่เสนอจากแถวราคา - ราคาเหมารวมใบเสร็จ (ผู้ใช้ 2026-09-27): ค่าดำเนินการ = ราคา - ค่าใบเสร็จจริงของคันนั้น
// (650 - 340 = 310) ถ้ารวม VAT ด้วยถอด VAT จากส่วนที่เหลือ · ยังไม่รู้ค่าใบเสร็จ / ใบเสร็จแพงกว่าราคา = ไม่เสนอ ให้บัญชีกรอกเอง
export function serviceFeeFromRate(rate: Pick<RateRow, 'amount' | 'vatInclusive' | 'includesReceipt'>, receiptAmount: number | null): number | null {
  if (!rate.includesReceipt) return rateAmountExVat(rate);
  if (receiptAmount === null) return null;
  const rest = round2(rate.amount - receiptAmount);
  if (rest < 0) return null;
  return rateAmountExVat({ amount: rest, vatInclusive: rate.vatInclusive });
}

// ราคาก่อน VAT ของแถวราคา - ลูกค้าบางรายตกลงราคาแบบรวม VAT (1,045 -> 976.64)
export function rateAmountExVat(rate: Pick<RateRow, 'amount' | 'vatInclusive'>): number {
  return rate.vatInclusive ? round2(rate.amount / (1 + VAT_RATE / 100)) : round2(rate.amount);
}

// แถวราคาแรก (เรียงตาม sortOrder) ที่ชนิดรถ ช่วง CC และเลขตัวถังขึ้นต้นตรงกับรถ - ccMin <= cc < ccMax
// แถวที่กำหนดช่วง CC จะไม่จับคู่กับรถที่ไม่มีข้อมูล CC (ให้บัญชีเลือกเอง ดีกว่าเดาราคาผิด)
// chassisPrefix (ผู้ใช้ 2026-09-28, MC Superbike: ML=885/JH=2685 ทับซ้อนกันในช่วง 300-799cc) เทียบไม่สนตัวพิมพ์ใหญ่เล็ก
// registrationProvince / bodyPrefix (ผู้ใช้ 2026-10-09): แถวที่ระบุจังหวัด/ประเภทรถจับคู่เฉพาะรถที่ตรง และชนะแถวทั่วไปเสมอ
// (เรียงความเจาะจงก่อน แล้วค่อย sortOrder) - บัญชีไม่ต้องเรียงแถวสมุทรปราการไว้บนสุดเอง
const specificity = (r: RateRow) => (r.registrationProvince ? 2 : 0) + (r.bodyPrefix ? 1 : 0);
// มอเตอร์ไซค์ไฟฟ้า (BEV) ไม่มี CC (ผู้ใช้ 2026-12-09: ราคาเท่า "ต่ำกว่า 300 CC") - ใช้ CC 0 เฉพาะตอนจับคู่ราคา จึงเข้าแถวที่ไม่มี ccMin
// และ ccMax <= 300 ของลูกค้า (แถวที่ ccMin > 0 เช่น "150-299" ไม่จับคู่ - ตอนตรวจ 2026-12-09 ไม่มีลูกค้าใดแบ่งแถวแบบนี้) ค่า CC ของรถยังเป็นว่าง
export function rateCcOf(vehicle: { isMoto: boolean; cc: number | null; fuel?: string | null }): number | null {
  if (vehicle.cc === null && vehicle.isMoto && vehicle.fuel === 'ไฟฟ้า (BEV)') return 0;
  return vehicle.cc;
}

// จดทะเบียนต่างจังหวัด (ผู้ใช้ 2026-12-10: "ราคาไม่เท่ากับ กทม"): รถที่จดจังหวัดอื่นนอกจากกรุงเทพฯ ไม่ใช้ราคาทั่วไปของลูกค้า
// จับคู่เฉพาะแถวที่ระบุจังหวัดนั้น · ไม่มี = หน้าวางบิลให้กรอกราคาเอง แล้วระบบจำเป็นแถวราคาของลูกค้า+จังหวัดนั้น (provinceRateRow)
export const HOME_PROVINCE = 'กรุงเทพมหานคร';
export const isOutOfProvince = (province: string | null | undefined) => !!province && province !== HOME_PROVINCE;

type RateVehicle = { isMoto: boolean; cc: number | null; fuel?: string | null; chassis?: string | null; registrationProvince?: string | null; body?: string | null };

// anyProvince = ใช้กฎเดิม (แถวทั่วไปจับคู่ได้ทุกจังหวัด) - ใช้หาแถวต้นแบบตอนจำราคาจังหวัดใหม่เท่านั้น
export function suggestRate(rates: RateRow[], vehicle: RateVehicle, opts: { anyProvince?: boolean } = {}): RateRow | null {
  const kind = vehicle.isMoto ? 'MOTO' : 'CAR';
  const cc = rateCcOf(vehicle);
  const chassis = (vehicle.chassis ?? '').toUpperCase();
  const provinceOnly = !opts.anyProvince && isOutOfProvince(vehicle.registrationProvince);
  const sorted = [...rates].sort((a, b) => specificity(b) - specificity(a) || a.sortOrder - b.sortOrder);
  for (const r of sorted) {
    if (r.kind !== 'BASE') continue; // ค่าเพิ่มไม่ใช่ราคาหลัก
    if (r.vehicleKind !== 'ANY' && r.vehicleKind !== kind) continue;
    if (provinceOnly && !r.registrationProvince) continue;
    if (r.registrationProvince && r.registrationProvince !== (vehicle.registrationProvince ?? '')) continue;
    if (r.bodyPrefix && !(vehicle.body ?? '').startsWith(r.bodyPrefix)) continue;
    if (r.ccMin !== null || r.ccMax !== null) {
      if (cc === null) continue;
      if (r.ccMin !== null && cc < r.ccMin) continue;
      if (r.ccMax !== null && cc >= r.ccMax) continue;
    }
    if (r.chassisPrefix && !chassis.startsWith(r.chassisPrefix.toUpperCase())) continue;
    return r;
  }
  return null;
}

// แถวราคาที่จำไว้จากราคาที่บัญชีกรอกตอนวางบิลรถจดต่างจังหวัด (ผู้ใช้ 2026-12-10) - ลูกค้า + จังหวัดนั้น
// คัดเงื่อนไขชนิดรถ/CC/ประเภทรถ/เลขตัวถังจากแถวทั่วไปที่รถคันนี้เคยจับคู่ได้ (มอไซค์ต่ำกว่า 300 กับ 300 ขึ้นไปจึงจำแยกกัน)
// ไม่มีแถวทั่วไป = จำตามชนิดรถอย่างเดียว · amount = ค่าบริการก่อน VAT ที่กรอก ไม่รวมค่าเพิ่ม (ค่าเพิ่มยังติ๊กแยกเหมือนเดิม)
export function provinceRateRow(rates: RateRow[], vehicle: RateVehicle & { registrationProvince: string }, amount: number) {
  const template = suggestRate(rates, vehicle, { anyProvince: true });
  const kind = vehicle.isMoto ? 'MOTO' : 'CAR';
  return {
    // ชื่อเดียวกับแถวทั่วไป = ข้อความบนบิลเหมือนเดิม (หน้าตั้งราคาแยกแถวด้วยช่องจังหวัดอยู่แล้ว)
    label: template?.label || (vehicle.isMoto ? 'จดทะเบียนรถจักรยานยนต์ใหม่' : 'จดทะเบียนรถยนต์ใหม่'),
    vehicleKind: template?.vehicleKind ?? kind,
    ccMin: template?.ccMin ?? null,
    ccMax: template?.ccMax ?? null,
    chassisPrefix: template?.chassisPrefix ?? null,
    bodyPrefix: template?.bodyPrefix ?? null,
    registrationProvince: vehicle.registrationProvince,
    amount: round2(amount),
    vatInclusive: false,
    includesReceipt: false,
    kind: 'BASE',
  };
}

export interface InvoiceTotals {
  feeTotal: number;
  serviceTotal: number;
  goodsTotal: number;
  vatRate: number;
  vatAmount: number;
  whtRate: number;
  whtAmount: number;
  grossTotal: number;
  netTotal: number;
}

// บรรทัดกำหนดเอง (ผู้ใช้ 2026-09-29): FEE = ค่าธรรมเนียมราชการ ไม่มี VAT ไม่หัก · SERVICE = ค่าบริการ VAT + หัก · GOODS = ขายสินค้า VAT ไม่หัก
export const ITEM_KINDS = ['FEE', 'SERVICE', 'GOODS'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export function computeInvoiceTotals(input: {
  // swapReceiptAmount = ค่าใบเสร็จกรมฯ ของรถเก่าในงานสลับเลข เก็บแยกแต่รวมอยู่ในยอดค่าธรรมเนียม (ผู้ใช้ 2026-09-28)
  // transferReceiptAmount = ส่วนของรถคันนี้ในใบเสร็จแจ้งย้าย (ขั้น 2) รวมอยู่ในยอดค่าธรรมเนียมเช่นกัน (ผู้ใช้ 2026-10-08)
  lines: Array<{ receiptAmount: number; serviceFee: number; swapReceiptAmount?: number | null; transferReceiptAmount?: number | null }>;
  extras: Array<{ amount: number }>;
  items?: Array<{ kind: string; amount: number }>;
  terms: BillingTerms;
  issueDate: string;
}): InvoiceTotals {
  const items = input.items ?? [];
  const itemSum = (kind: ItemKind) => items.filter((i) => i.kind === kind).reduce((s, i) => s + i.amount, 0);
  const feeTotal = round2(
    input.lines.reduce((s, l) => s + l.receiptAmount + (l.swapReceiptAmount ?? 0) + (l.transferReceiptAmount ?? 0), 0) + itemSum('FEE'),
  );
  const serviceTotal = round2(input.lines.reduce((s, l) => s + l.serviceFee, 0) + input.extras.reduce((s, e) => s + e.amount, 0) + itemSum('SERVICE'));
  const goodsTotal = round2(itemSum('GOODS'));
  const vatRate = input.terms.vat ? VAT_RATE : 0;
  const whtRate = effectiveWhtRate(input.terms, input.issueDate);
  const vatAmount = round2(((serviceTotal + goodsTotal) * vatRate) / 100);
  const whtAmount = round2((serviceTotal * whtRate) / 100);
  const grossTotal = round2(feeTotal + serviceTotal + goodsTotal + vatAmount);
  return { feeTotal, serviceTotal, goodsTotal, vatRate, vatAmount, whtRate, whtAmount, grossTotal, netTotal: round2(grossTotal - whtAmount) };
}

// เลขที่บิลถัดไปที่เสนอให้ = เพิ่มเลขท้ายของเลขล่าสุด คงจำนวนหลักเดิม (IV2026-120 -> IV2026-121)
export function nextInvoiceNo(last: string | null): string {
  if (!last) return '';
  const m = /^(.*?)(\d+)$/.exec(last);
  if (!m) return '';
  return m[1] + String(Number(m[2]) + 1).padStart(m[2].length, '0');
}
