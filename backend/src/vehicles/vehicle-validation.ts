// Ported from prototype/sites-reference/shared/vehicle-data.js (normalizeVehicle / vehicleErrors).

import { FUEL_TYPES, OWNER_TYPE_CHOICES, PROVINCES, VEHICLE_COLUMNS, VEHICLE_TYPES, VehicleColumnKey, isMotorcycleType } from './vehicle-reference-data.js';

export type NormalizedVehicleRow = Record<VehicleColumnKey, string>;

// ประเภทเจ้าของรถรับได้ทั้งรหัส (INDIVIDUAL/JURISTIC) และคำไทย (บุคคลธรรมดา/นิติบุคคล) จากไฟล์ Batch - เก็บเป็นรหัสเสมอ
function normalizeOwnerType(value: string): string {
  const match = OWNER_TYPE_CHOICES.find(([code, label]) => code === value.toUpperCase() || label === value);
  return match ? match[0] : value;
}

export function normalizeVehicleRow(input: Record<string, unknown>): NormalizedVehicleRow {
  const row = {} as NormalizedVehicleRow;
  for (const [key] of VEHICLE_COLUMNS) {
    row[key] = String(input?.[key] ?? '').trim();
  }
  row.ownerType = normalizeOwnerType(row.ownerType);
  // เลขตัวถังเก็บเป็นตัวพิมพ์ใหญ่ไม่มีช่องว่าง (พบ 2026-09-27: "mr0ha3..." กับ "MR0HA3..." เคยถูกบันทึกเป็นรถ 2 คัน
  // และใบเสร็จจับคู่อัตโนมัติไม่เจอรถที่คีย์ตัวเล็ก) - frontend/src/lib/vehicle-validation.ts ทำแบบเดียวกัน
  row.chassis = row.chassis.toUpperCase().replace(/\s+/g, '');
  return row;
}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  if (!Number.isFinite(Date.parse(value))) return false;
  if (new Date(value).toISOString().slice(0, 10) !== value) return false;
  const year = Number(value.slice(0, 4));
  return year >= 1900 && year <= 2100;
}

function isValidNumeric(value: string): boolean {
  return /^\d+(\.\d+)?$/.test(value) && Number.isFinite(Number(value)) && Number(value) >= 0;
}

// ขนาด CC / น้ำหนักรถ บังคับกรอกตามที่ใช้คำนวณภาษีประจำปี (backend/src/tax/government-tax-calculator.ts):
// รย.1 เชื้อเพลิงที่ไม่ใช่ไฟฟ้า (BEV) คิดตาม CC, รย.1 ไฟฟ้า (BEV) / รย.2 / รย.3 คิดตามน้ำหนัก
// รย.12 (มอเตอร์ไซค์) ภาษีเป็นอัตราคงที่ แต่ผู้ใช้กำหนดให้บังคับกรอก CC เสมอ ยกเว้นมอเตอร์ไซค์ไฟฟ้า (BEV) ที่ไม่มี CC
// (ผู้ใช้ 2026-12-09: ใช้ประเภท รย.12-น้อยกว่า 300cc / รย.17 + เชื้อเพลิงไฟฟ้า) - ยังไม่เลือกประเภทรถ/เชื้อเพลิง = ยังบอกไม่ได้
export function requiredSizeField(body: string, fuel: string): 'cc' | 'weight' | null {
  if (!body || !fuel) return null;
  if (isMotorcycleType(body)) return fuel === 'ไฟฟ้า (BEV)' ? null : 'cc';
  if (body.startsWith('รย.1-')) return fuel === 'ไฟฟ้า (BEV)' ? 'weight' : 'cc';
  if (body.startsWith('รย.2-') || body.startsWith('รย.3-')) return 'weight';
  return null;
}

// ประเภทรถมอเตอร์ไซค์ (รย.12) แบ่งตามช่วง CC - CC ที่คีย์ต้องอยู่ในช่วงของประเภทที่เลือก (พบ 2026-10-12: Zontes 149.5cc ถูกเลือกเป็น
// "300-799cc" ทำให้ค่าธรรมเนียมคิดผิดช่วง) · รย.17 ไม่มีช่วง CC · ไม่ใช่ error ของ Bill แต่ของข้อมูลรถ จึงกันตั้งแต่ตอนคีย์
const MOTORCYCLE_CC_RANGES: Record<string, [number, number]> = {
  'รย.12-น้อยกว่า 300cc': [0, 300],
  'รย.12-300-799cc': [300, 800],
  'รย.12-800-999cc': [800, 1000],
  'รย.12-1000cc ขึ้นไป': [1000, Infinity],
};

export function motorcycleCcMismatch(body: string, cc: string): string | null {
  const range = MOTORCYCLE_CC_RANGES[body];
  if (!range || !cc || !isValidNumeric(cc)) return null;
  const value = Number(cc);
  if (!(value > 0) || (value >= range[0] && value < range[1])) return null;
  const expected = Object.entries(MOTORCYCLE_CC_RANGES).find(([, [from, to]]) => value >= from && value < to)?.[0];
  return `ขนาด CC ${cc} ไม่อยู่ในช่วงของ ${body}${expected ? ` (ช่วงนี้คือ ${expected})` : ''} - ตรวจ CC หรือประเภทรถอีกครั้ง`;
}

// ประเภทรถ รย.12 ที่ช่วง CC ครอบคลุมค่านี้ - ใช้ตอน "ใช้ CC ตามใบเสร็จ" (2026-11-09): เปลี่ยน CC แล้วประเภทรถต้องย้ายช่วงตาม
// ไม่งั้น motorcycleCcMismatch จะฟ้องทันที · body ที่ไม่ใช่ช่วง รย.12 (รย.17 / รถยนต์) คงเดิม · cc ไม่ถูกต้อง = คงเดิม
export function motorcycleBodyForCc(body: string, cc: number): string {
  if (!(body in MOTORCYCLE_CC_RANGES) || !Number.isFinite(cc) || cc <= 0) return body;
  return Object.entries(MOTORCYCLE_CC_RANGES).find(([, [from, to]]) => cc >= from && cc < to)?.[0] ?? body;
}

export function getVehicleRowErrors(row: NormalizedVehicleRow): string[] {
  const errors: string[] = [];

  if (row.body && !(VEHICLE_TYPES as readonly string[]).includes(row.body)) {
    errors.push('กรุณาเลือกประเภทรถจากรายการที่กำหนด');
  }
  if (row.fuel && !(FUEL_TYPES as readonly string[]).includes(row.fuel)) {
    errors.push('กรุณาเลือกประเภทเชื้อเพลิงจากรายการที่กำหนด');
  }
  if (!isValidDate(row.date)) {
    errors.push('วันที่ต้องเป็น วว/ดด/ปปปป ที่ถูกต้อง');
  }
  if (!row.customerId) errors.push('กรุณาเลือกลูกค้า');
  if (!row.chassis) errors.push('กรุณากรอกเลขตัวถัง');
  if (!row.brandId) errors.push('กรุณาเลือกยี่ห้อ');
  // ช่องที่ขั้นตอนถัดไปต้องใช้ (ค่าแจ้งย้าย/ตัดบัญชี, ค่าตรวจรถ, ค่าธรรมเนียม, ภาษี) - ขาดแล้วคำนวณราคาไม่ได้
  if (!row.engine) errors.push('กรุณากรอกเลขเครื่อง');
  if (!row.fuel) errors.push('กรุณาเลือกประเภทเชื้อเพลิง');
  if (!row.body) errors.push('กรุณาเลือกประเภทรถ');
  if (!row.registrationProvince) errors.push('กรุณาเลือกจังหวัดที่จดทะเบียน');
  if (!row.ownerProvince) errors.push('กรุณาเลือกจังหวัดเจ้าของรถ');
  // ประเภทเจ้าของรถบังคับเลือกตั้งแต่ตอนเพิ่มข้อมูลรถ - หน้ายื่นเอกสารจดใหม่ใช้ค่านี้ต่อโดยไม่ต้องเลือกซ้ำ (ภาษี รย.1 นิติบุคคลคูณสอง)
  if (!row.ownerType) {
    errors.push('กรุณาเลือกประเภทเจ้าของรถ (บุคคลธรรมดา/นิติบุคคล)');
  } else if (!OWNER_TYPE_CHOICES.some(([code]) => code === row.ownerType)) {
    errors.push('ประเภทเจ้าของรถต้องเป็น บุคคลธรรมดา หรือ นิติบุคคล');
  }
  // ชื่อเจ้าของรถ: มีไฟแนนซ์ = ผู้ถือกรรมสิทธิ์คือไฟแนนซ์ (ชื่อมาจากตาราง FinanceCompany) จึงบังคับกรอกชื่อผู้ครอบครองแทน
  // ไม่มีไฟแนนซ์ = บังคับกรอกชื่อผู้ถือกรรมสิทธิ์ (ชื่อผู้ครอบครองไม่ใช้ - backend ไม่เก็บ)
  if (row.financeId) {
    if (!row.hirerName) errors.push('กรุณากรอกชื่อผู้ครอบครอง (รถติดไฟแนนซ์)');
  } else if (!row.ownerName) {
    errors.push('กรุณากรอกชื่อผู้ถือกรรมสิทธิ์');
  }
  const sizeField = requiredSizeField(row.body, row.fuel);
  if (sizeField === 'cc' && !row.cc) {
    errors.push(`กรุณากรอกขนาด CC (จำเป็นสำหรับ ${row.body} ${row.fuel})`);
  }
  if (sizeField === 'weight' && !row.weight) {
    errors.push(`กรุณากรอกน้ำหนักรถ (จำเป็นสำหรับ ${row.body} ${row.fuel})`);
  }
  // ช่องที่ใช้คิดภาษีต้องมากกว่า 0 (พบ 2026-09-27: ใส่ 0 แล้วขั้นยื่นเอกสารคิดภาษี 0 บาท/ขั้นต่ำสุดเหมือนเป็นตัวเลขจริง)
  if (sizeField && row[sizeField] && isValidNumeric(row[sizeField]) && !(Number(row[sizeField]) > 0)) {
    errors.push(sizeField === 'cc' ? 'ขนาด CC ต้องมากกว่า 0' : 'น้ำหนักรถต้องมากกว่า 0');
  }
  const ccMismatch = motorcycleCcMismatch(row.body, row.cc);
  if (ccMismatch) errors.push(ccMismatch);

  for (const [key, label] of VEHICLE_COLUMNS) {
    if (row[key].length > 250) errors.push(`${label}ยาวเกิน 250 ตัวอักษร`);
  }

  for (const key of ['cc', 'weight'] as const) {
    if (row[key] !== '' && !isValidNumeric(row[key])) {
      errors.push(key === 'cc' ? 'ขนาด CC ต้องเป็นตัวเลขตั้งแต่ 0' : 'น้ำหนักรถต้องเป็นตัวเลขตั้งแต่ 0');
    }
  }

  for (const key of ['registrationProvince', 'ownerProvince'] as const) {
    if (row[key] && !(PROVINCES as readonly string[]).includes(row[key])) {
      errors.push(key === 'registrationProvince' ? 'จังหวัดที่จดทะเบียนไม่ถูกต้อง' : 'จังหวัดเจ้าของรถไม่ถูกต้อง');
    }
  }

  return errors;
}
