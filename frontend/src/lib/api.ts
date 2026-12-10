import { getToken, redirectToLogin } from './auth';
import type { DeliveryKind, DeliveryRow, DeliverySlip, DeliverySource } from './billing-api';
import type { DataWarning, KnownModel } from './vehicle-data-check';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3000';

export interface RowError {
  row: number;
  errors: string[];
}

export class ApiError extends Error {
  rows?: RowError[];
  // HTTP status ที่ backend ตอบ (ไม่มี = ติดต่อระบบไม่ได้) - 409 = มีคนแก้ข้อมูลไปก่อน หน้าจอควรโหลดรายการใหม่
  status?: number;
  // เนื้อคำตอบทั้งก้อน (เช่น 409 needsConfirm ตอนแก้ข้อมูลรถหลังขั้นตอนที่ใช้ข้อมูลเดิม - ผู้ใช้ 2026-09-27)
  details?: Record<string, unknown>;

  constructor(message: string, rows?: RowError[], status?: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.rows = rows;
    this.status = status;
    this.details = details;
  }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // แนบ token ล็อกอินทุกคำขอ (ดู lib/auth.ts) - หน้า login/register ยังไม่มี token ก็ส่งได้ปกติ
  const token = getToken();
  const auth: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      // FormData (อัปโหลดรูป) ให้ browser ตั้ง Content-Type multipart เอง
      headers:
        init?.body instanceof FormData
          ? { ...auth, ...(init.headers as Record<string, string> | undefined) }
          : { 'Content-Type': 'application/json', ...auth, ...(init?.headers as Record<string, string> | undefined) },
    });
  } catch {
    throw new ApiError('ไม่สามารถเชื่อมต่อระบบได้ กรุณาลองใหม่');
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new ApiError('ไม่สามารถเชื่อมต่อระบบได้ กรุณาลองใหม่');
  }

  // 401 ระหว่างใช้งาน = token หมดอายุหรือบัญชีถูกระงับ -> กลับไปหน้าล็อกอิน (ยกเว้นตอนกำลังล็อกอินเอง)
  if (res.status === 401 && !path.startsWith('/api/auth/login')) {
    redirectToLogin();
    throw new ApiError('กรุณาเข้าสู่ระบบใหม่');
  }

  if (!res.ok) {
    const body = data as { error?: string; errors?: RowError[] };
    const details = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
    const error = new ApiError(body?.error ?? 'ดำเนินการไม่สำเร็จ', body?.errors, res.status, details);
    throw error;
  }

  // บอกส่วนอื่นของหน้าว่ามีการบันทึกสำเร็จ (แถบ flow งานรถเก่า components/OldJobFlowBar.tsx ใช้เช็คว่างานขยับขั้นแล้วหรือยัง)
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(API_MUTATED_EVENT, { detail: { path } }));
  }

  return data as T;
}

export const API_MUTATED_EVENT = 'api-mutated';

// รูป/ไฟล์หลัง backend (ต้องแนบ Authorization - <img src> ส่ง header เองไม่ได้) โหลดเป็น blob
// 401 = token หมดอายุ/บัญชีถูกระงับ -> กลับไปหน้าล็อกอินเหมือน request() (พบ 2026-09-27: เดิมขึ้นแค่ "โหลดรูปไม่สำเร็จ")
// url เต็ม (เช่น platePhotoImageUrl) หรือ path ที่ขึ้นต้นด้วย /api ก็ได้
export async function fetchAuthedBlob(url: string): Promise<Blob> {
  const token = getToken();
  let res: Response;
  try {
    res = await fetch(url.startsWith('/') ? `${API_BASE_URL}${url}` : url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  } catch {
    throw new ApiError('ไม่สามารถเชื่อมต่อระบบได้ กรุณาลองใหม่');
  }
  if (res.status === 401) {
    redirectToLogin();
    throw new ApiError('กรุณาเข้าสู่ระบบใหม่');
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(body?.error ?? 'โหลดไฟล์ไม่สำเร็จ', undefined, res.status);
  }
  return res.blob();
}

export type ReceiptSizeHint =
  | { field: 'body'; current: string | null; suggested: string }
  | { field: 'cc' | 'weight'; current: number | null; from: number; to: number };

export interface Customer {
  id: string;
  name: string;
  company: string | null;
  branch: string | null;
  address: string | null;
  taxId: string | null;
  phone: string | null;
  email: string | null;
  createdAt: string;
  updatedAt: string;
  // เงื่อนไขวางบิล (คอลัมน์ของ Customer ตามที่ GET /api/customers ส่งมา: ตัวเลข Decimal มาเป็นข้อความ เช่น "3")
  billingVat?: boolean;
  billingWhtRate?: string | number;
  billingWhtSpecialRate?: string | number | null;
  billingWhtSpecialUntil?: string | null; // ISO
}

export interface Brand {
  id: string;
  name: string;
}

export type OwnerType = 'INDIVIDUAL' | 'JURISTIC';

// บริษัทไฟแนนซ์ - GET/POST /api/finance-companies (เพิ่มจากหน้าเพิ่มข้อมูลรถจดใหม่เหมือนยี่ห้อ)
export interface FinanceCompany {
  id: string;
  name: string;
}

// งานสลับเลขที่ผูกกับรถจดใหม่คันหนึ่ง (รถคันนี้รับเลขจากรถเก่า)
export interface VehiclePlateSwap {
  id: string;
  oldOwnerName: string;
  oldPlateCategory: string;
  oldPlateNumber: string;
  newPlateCategory: string | null; // ทะเบียนที่รถเก่าจะได้ - ยังไม่รู้ตอนยื่นงานสลับเลขได้
  newPlateNumber: string | null;
  submitDate: string; // YYYY-MM-DD
  returnedDate: string | null;
}

export interface Vehicle {
  id: string;
  date: string;
  customerId: string;
  chassis: string;
  engine: string | null;
  brandId: string;
  fuel: string | null;
  cc: string | null;
  weight: string | null;
  color: string | null;
  body: string | null;
  registrationProvince: string | null;
  ownerProvince: string | null;
  createdAt: string;
  customerName: string;
  brandName: string;
  // Step 4: ยื่นเอกสารจดทะเบียน (ภาษีรถประจำปี)
  firstRegistrationDate: string | null;
  isFactoryNew: boolean | null;
  ownerId: string | null;
  // ownerName = ชื่อผู้ถือกรรมสิทธิ์ (ติ๊กไฟแนนซ์ = ชื่อไฟแนนซ์อัตโนมัติ / ไม่ติ๊ก = ชื่อที่กรอกในหน้าเพิ่มข้อมูลรถ)
  // hirerName = ชื่อผู้ครอบครอง กรอกเฉพาะรถติดไฟแนนซ์ (null เมื่อไม่มีไฟแนนซ์)
  ownerName: string | null;
  hirerName: string | null;
  // เจ้าของรถตามทะเบียน - กรอกตั้งแต่หน้าเพิ่มข้อมูลรถจดใหม่ (ประเภทเจ้าของรถ + ติ๊กไฟแนนซ์) และหน้ายื่นเอกสารใช้ต่อ
  // ติ๊กไฟแนนซ์: ownerType = JURISTIC (ไฟแนนซ์เป็นเจ้าของ), hirerType = ประเภทที่ผู้ใช้เลือก, financeName = ชื่อไฟแนนซ์
  // ไม่ติ๊ก: ownerType = ประเภทที่เลือก, hirerType/finance = null - ใช้ helper ใน lib/vehicle-owner.ts แทนการอ่านตรงๆ
  ownerType: OwnerType | null;
  hirerType: OwnerType | null;
  financeCompanyId: string | null;
  financeName: string | null;
  // Step 4: เลขทะเบียนที่ขอ/ได้รับ - mutable, กรอกทีหลังได้ตอนใบเสร็จกรมขนส่งออกเลขให้
  plateCategory: string | null;
  plateNumber: string | null;
  // true = ยื่นเอกสารไปแล้วและยังรอใบเสร็จอยู่ (DocumentSubmission ล่าสุดค้างสถานะ PENDING) - ยื่นซ้ำไม่ได้
  // จนกว่าจะได้รับใบเสร็จหรือยื่นไม่สำเร็จ
  // งานสลับเลขที่รถคันนี้เป็น "รถใหม่" ผู้รับเลขจากรถเก่า (ผู้ใช้ 2026-09-23) - null = ไม่มีงานสลับเลข
  // หน้ายื่นเอกสาร (Step 4) แสดงทะเบียนที่จะได้จากงานสลับเลข และกดใช้เป็นเลขที่ขอได้ - ดู backend/src/plate-swap/
  plateSwap: VehiclePlateSwap | null;
  pendingDocumentSubmission: boolean;
}

// รถที่ถูกลบไว้ (ผู้ใช้ 2026-09-23) - ADMIN เท่านั้นที่เรียกดู/กู้คืนได้ ดู backend/src/vehicles/vehicles.service.ts
export interface DeletedVehicle extends Vehicle {
  deletedAt: string | null;
  deletedReason: string | null;
  deletedByName: string | null; // ชื่อเล่น (ถ้ามี) ของผู้ที่กดลบ
}

// หน้าค้นหารถ (ผู้ใช้ 2026-09-25) - สถานะคำนวณฝั่ง backend ด้วย waitsFor() ตัวเดียวกับภาพรวมผู้บริหาร
export const VEHICLE_SEARCH_STAGES = [
  ['transfer', 'รอแจ้งย้าย/ตัดบัญชี'],
  ['inspectSend', 'รอส่งตรวจรถ'],
  ['inspectResult', 'รอผลตรวจรถ'],
  ['submit', 'รอยื่นเอกสาร'],
  ['receipt', 'รอใบเสร็จ'],
  ['plate', 'รอรับป้าย'],
  ['book', 'รอรับเล่ม'],
  ['delivery', 'รอส่งงานลูกค้า'],
  ['plateDelivery', 'รอส่งป้ายตามหลัง'],
  ['billing', 'รอวางบิล'],
] as const;
export type VehicleSearchStage = (typeof VEHICLE_SEARCH_STAGES)[number][0];
export type VehicleSearchStatus = VehicleSearchStage | 'done' | 'problem';

export interface VehicleSearchParams {
  q?: string;
  from?: string;
  to?: string;
  status?: string;
  kind?: string;
}

export interface VehicleStageStatus {
  stage: VehicleSearchStage;
  label: string;
  href: string;
  since: string;
  days: number;
  sla: number;
  late: boolean;
  flags: string[];
  reason: string | null;
}

export interface VehicleSearchRow {
  id: string;
  date: string;
  kind: 'car' | 'moto';
  customerName: string;
  ownerName: string | null;
  brandName: string;
  chassis: string;
  engine: string | null;
  plate: string | null;
  statuses: VehicleStageStatus[]; // ว่าง = จบงานแล้ว
  problem: boolean;
}

// งานอื่นๆ ที่ตรงกับคำค้นในหน้าค้นหารถ (ผู้ใช้ 2026-10-08) - backend/src/vehicle-search/job-search.ts
export interface JobSearchRow {
  key: string;
  type: 'PLATE_SWAP' | 'USE_CANCEL' | 'MOVE_OUT' | 'PLATE_COPY' | 'TRANSFER' | 'TAX_RENEWAL';
  typeLabel: string;
  id: string;
  date: string;
  kind: 'car' | 'moto';
  customerName: string | null;
  ownerName: string | null;
  chassis: string;
  engine: string | null;
  plate: string | null;
  brandName: string | null;
  status: string;
  done: boolean;
  cancelled: boolean;
  href: string;
}

export interface JobSearchResult {
  jobs: JobSearchRow[];
  truncated: boolean;
  allowed: boolean;
}

export interface VehicleSearchResult {
  vehicles: VehicleSearchRow[];
  total: number; // ตรงเงื่อนไขทั้งหมด (รวมสถานะ)
  all: number; // ตรงคำค้น/วันที่/ประเภทรถ ก่อนกรองสถานะ
  hasMore: boolean;
  counts: Record<VehicleSearchStatus, number>;
}

// รถในหน้ายื่นเอกสาร (Step 4) - ดู backend/src/document-submission/submission-eligibility.ts สำหรับกฎ:
// แจ้งย้าย/ตัดบัญชีเสร็จ + ตรวจผ่านไม่เกิน 90 วัน ณ วันที่ยื่น + ไม่มีรายการที่รอใบเสร็จ/ได้ใบเสร็จแล้ว
export interface SubmitCandidate extends Vehicle {
  inspectionResultDate: string | null; // วันที่ตรวจผ่าน (ค.ศ. YYYY-MM-DD)
  inspectionValidUntil: string | null; // วันสุดท้ายที่ยังยื่นได้ = วันที่ตรวจผ่าน + 89 วัน
  submitBlockReason: string | null; // null = ยื่นได้ ณ วันที่ยื่นที่ส่งไป
  // ครั้งล่าสุดที่ยื่นไม่สำเร็จ (FAILED) - null = ไม่เคยยื่นไม่สำเร็จ หรือยื่นสำเร็จ/ค้างอยู่หลังจากนั้นแล้ว
  lastFailedSubmission: { submitDate: string; failRemark: string | null } | null;
}

export interface DocumentSubmissionPreviewResult {
  vehicleId: string;
  fee?: FeePreview;
  tax?: TaxBreakdown;
  error?: string; // มีเมื่อคำนวณคันนั้นไม่ได้ (ไม่พบรถ / ตัวเลือกไม่ถูกต้อง)
}

// Step 4 (ยื่นเอกสารจดทะเบียนรถใหม่): ค่าธรรมเนียม Bill/No bill - ดู
// backend/src/document-submission/document-fee-calculator.ts สำหรับ logic การคำนวณจริง
// SWAP_NORMAL / SWAP_AUCTION = "มีคนทำสลับเลขมาให้" ป้ายขาวดำ / ป้ายประมูล (ผู้ใช้ 2026-09-27, รถยนต์เท่านั้น): ต้องกรอกหมวด+เลข
// ไม่มีค่าขอใช้เลข คิดค่าแผ่นป้ายตามปกติ ไม่นับเป็นคำขอเพิ่ม
export type PlateNumberOption = "NONE" | "NORMAL" | "AUCTION" | "SWAP_NORMAL" | "SWAP_AUCTION";
export type NewPlateOption = "NONE" | "BLACKWHITE" | "AUCTION";

export interface FeeItem {
  label: string;
  amount: number;
}

export interface FeePreview {
  isMoto: boolean;
  isOtherProvince: boolean;
  hasExtraRequest: boolean;
  // ส่งซับจดต่างจังหวัด (ผู้ใช้ 2026-10-08): noBillItems = ค่าจ้างซับตามตารางจังหวัด, billItems = ประมาณการค่าธรรมเนียมที่ซับจ่ายแทน
  viaSupplier?: boolean;
  billItems: FeeItem[];
  noBillItems: FeeItem[];
  billTotal: number;
  noBillTotal: number;
}

export interface DocumentSubmissionOptionsInput {
  plateNumberOption: PlateNumberOption;
  includePlateFee: boolean;
  newPlateOption: NewPlateOption | null; // รถยนต์เท่านั้น - null สำหรับมอเตอร์ไซค์
  relocateAddon: boolean; // รถยนต์เท่านั้น
  stopUseRelocateOut: boolean; // มอเตอร์ไซค์เท่านั้น
  urgent: boolean;
  taxExempt: boolean; // รถยกเว้นภาษี (ผู้ใช้ 2026-11-16): ไม่มีค่าคำขอ/ค่าตรวจสภาพ/ค่าคู่มือ ภาษี 0
  supplierInspection: boolean; // รถส่งซับ: false = ซับไม่ได้นำรถเข้าตรวจ (ลูกค้าไปตรวจเอง) ค่านำรถเข้าตรวจ 0
}

export interface CreateDocumentSubmissionInput extends DocumentSubmissionOptionsInput {
  submitDate: string; // ค.ศ. YYYY-MM-DD
  plateCategory: string | null;
  plateNumber: string | null;
  // ประเภทเจ้าของรถของรถที่ยังไม่มีเจ้าของ - backend สร้าง VehicleOwner แบบไม่ระบุชื่อให้เอง (มีเจ้าของแล้วใช้ของเดิม
  // ส่งมาคนละประเภท = error ให้โหลดใหม่) undefined = ใช้เจ้าของรถเดิม - undefined ถูกตัดออกจาก JSON โดย
  // JSON.stringify เอง จึง backend เห็นเป็น "ไม่ได้ส่งมา" พอดี
  ownerType?: OwnerType;
}

export type DocumentSubmissionStatus = "PENDING" | "RECEIPT_RECEIVED" | "FAILED";

export interface DocumentSubmission {
  id: string;
  vehicleId: string;
  submitDate: string;
  status: DocumentSubmissionStatus;
  plateNumberOption: PlateNumberOption;
  includePlateFee: boolean;
  newPlateOption: NewPlateOption | null;
  relocateAddon: boolean;
  stopUseRelocateOut: boolean;
  urgent: boolean;
  taxExempt?: boolean; // รถยกเว้นภาษี
  supplierInspection?: boolean; // รถส่งซับ: ซับนำรถเข้าตรวจหรือไม่
  viaSupplier?: boolean; // รายการนี้ = ส่งงานให้ซับจดต่างจังหวัด (noBillItems = ค่าจ้างซับ)
  billItems: FeeItem[];
  noBillItems: FeeItem[];
  billFeeTotal: string;
  noBillTotal: string;
  taxAmount: string | null;
  createdAt: string;
  updatedAt: string;
  receiptReceivedDate: string | null; // วันที่ได้ใบเสร็จกลับมาถึงออฟฟิศ
  receiptDate: string | null; // วันที่ที่พิมพ์บนใบเสร็จ (วันที่ทางการ) - null = รายการก่อน 2026-09-25
  receiptAmount: string | null; // ยอดบนใบเสร็จจริงที่พนักงานกรอก - เทียบกับ billFeeTotal + taxAmount
  receiptNo: string | null; // เลขที่ใบเสร็จ (AI กรอกให้ พนักงานแก้ได้)
  failRemark: string | null; // เหตุผลที่ยื่นไม่สำเร็จ - มีเฉพาะ status FAILED
  receiptCarriedAt: string | null; // ตรวจใบยื่นแล้วยังไม่ได้ใบเสร็จ/ยังไม่รู้สาเหตุ -> ค้างอยู่ในใบยื่นเดิม ("ยังขาด" ในหน้ารับใบเสร็จ)
  vehicle: {
    chassis: string;
    body: string | null;
    cc?: string | null; // CC ที่คีย์ไว้ - เทียบกับ CC ที่ AI อ่านจากใบเสร็จ (2026-11-09) มีเฉพาะผลจาก listDocumentSubmissions
    plateCategory: string | null;
    plateNumber: string | null;
    // id = กุญแจใบยื่น/ใบส่งงาน (ผู้ใช้ 2026-09-27) ชื่อซ้ำกันได้ - ชื่อ/บริษัท/สาขาใช้แสดงเท่านั้น
    customer: { id: string; name: string; company: string | null; branch: string | null };
    brand: { name: string };
    owner: { name: string | null; ownerType: OwnerType; hirerType: OwnerType | null; financeCompanyId: string | null } | null;
    inspectionResultDate?: string | null; // วันที่ตรวจผ่าน (เวลาเต็ม - ใช้ slice(0, 10)) มีเฉพาะผลจาก listDocumentSubmissions
  };
  receipts?: ReceiptSummary[]; // รูปใบเสร็จที่แนบแล้ว (เก่าสุดก่อน) - มีเฉพาะผลจาก listDocumentSubmissions
}

// รูปใบเสร็จ - ดู backend/src/receipts/receipts.service.ts
// POST /api/receipts (multipart: file, submissionId ไม่บังคับ) · GET /api/receipts/unassigned · GET /api/receipts/:id/image
// PATCH /api/receipts/:id {submissionId} = จับคู่กับรายการ · DELETE /api/receipts/:id (รายการที่รับใบเสร็จแล้วลบไม่ได้)
export interface ReceiptImage {
  id: string;
  submissionId: string | null; // null = อัปโหลดหลายใบแล้วยังไม่จับคู่กับรถ
  mimeType: string;
  sizeBytes: number;
  originalName: string | null;
  extractionSource: string; // NONE = ยังไม่ได้ใช้ AI อ่าน | model id
  extraction: ReceiptExtraction | null;
  readPending: boolean; // true = อัปโหลดหลายใบแล้ว AI ยังอ่านอยู่เบื้องหลัง (ถามผลด้วย getReceipts)
  createdAt: string;
}

// ผลที่ AI อ่านจากใบเสร็จ - ดู backend/src/receipts/receipt-extraction.ts (วันที่เป็น ค.ศ. แล้ว)
export interface ReceiptReading {
  receiptNo: string | null;
  pcNo?: string | null; // เลขหลัง "PC No." ใต้เลขที่ใบเสร็จ (ใบที่อ่านก่อน 2026-10-05 ไม่มี)
  date: string | null;
  plateCategory: string | null;
  plateNumber: string | null;
  chassis: string | null;
  cc?: number | null; // ขนาด CC บนใบเสร็จ (2026-11-09) - ใบที่อ่านก่อนหน้านี้ไม่มี · เทียบกับ CC ที่คีย์ (vehicle.cc)
  weightKg: number | null;
  items: Array<{ label: string; amount: number }>;
  total: number | null;
  uncertainFields: string[]; // ช่องที่ AI ไม่มั่นใจ: receiptNo | date | plate | chassis | cc | weightKg | items | total
}

// ใบเสร็จที่ AI อ่านได้ซ้ำกับที่มีในระบบ: receiptNo = เลขที่ใบเสร็จซ้ำ · chassis = รถคันนี้มีใบเสร็จแล้ว (เตือน ไม่บล็อก)
export interface ReceiptDuplicate {
  by: "receiptNo" | "chassis";
  receiptNo: string | null;
  chassis: string | null;
  receivedDate: string | null; // YYYY-MM-DD
}

export type ReceiptExtraction = (
  | {
      reading: ReceiptReading;
      checks: { chassisValid: boolean; receiptNoValid: boolean; plateValid: boolean; itemsSumMatchesTotal: boolean };
    }
  | { error: string }
) & {
  // chassis = ระบบจับคู่กับรถให้จากเลขตัวถัง / chassis-mismatch = เลขตัวถังในใบเสร็จไม่ตรงกับรถที่แนบ
  // chassis-near = เลขตัวถังใกล้เคียงรถคันนี้ - AI น่าจะอ่านเพี้ยน ให้เช็กกับรูป: อ่านได้ 17 ตัว = เลขท้าย 6 ตัวตรง, 11 ตัวแรกต่างไม่เกิน 2
  //   อ่านได้ 16/18 ตัว = ตัวหาย/เกิน 1 ตัว + 11 ตัวแรกต่างได้อีก 1 และต้องใกล้รถที่ยื่นแล้วแค่คันนี้คันเดียว (ใกล้หลายคัน = chassis-mismatch)
  match?: "chassis" | "chassis-near" | "chassis-mismatch" | null;
  duplicate?: ReceiptDuplicate | null; // ไม่มี = รูปก่อน 2026-09-24
};

// readPending = รูปที่จับคู่ระหว่าง AI ยังอ่านอยู่ - หน้ารับใบเสร็จถามผลต่อด้วย getReceipts
export type ReceiptSummary = Pick<ReceiptImage, 'id' | 'extractionSource' | 'extraction' | 'readPending' | 'createdAt'>;

// ผลของ applyReceiptCc - cc/body ใหม่ของรถ และช่องที่เปลี่ยน
export interface ReceiptCcApplyResult {
  vehicleId: string;
  cc: number;
  body: string | null;
  changes: Record<string, { from: string | null; to: string | null }>;
}

// แก้ข้อมูลใบเสร็จของรายการที่ได้ใบเสร็จแล้ว (ผู้ใช้ 2026-09-27) - ส่งเฉพาะช่องที่แก้, วันที่เป็น ค.ศ. YYYY-MM-DD
export interface ReceiptFieldsFix {
  plateCategory?: string;
  plateNumber?: string;
  receiptNo?: string;
  receiptAmount?: string;
  receiptDate?: string;
  receiptReceivedDate?: string;
  remark: string;
}

// liveSlips / liveInvoices = ใบส่งงาน (DL-xxxxx) / บิลที่ออกไปแล้วของรถคันนี้ ซึ่งยังพิมพ์ทะเบียน/เลขที่ใบเสร็จเดิม (บิล: รวมยอดเดิม) (ไม่แก้ตาม)
export interface ReceiptFieldsFixResult {
  submission: Pick<DocumentSubmission, 'id' | 'receiptNo' | 'receiptAmount' | 'receiptDate' | 'receiptReceivedDate'> & {
    vehicle: Pick<DocumentSubmission['vehicle'], 'plateCategory' | 'plateNumber'>;
  };
  liveSlips: string[];
  liveInvoices: string[];
}

export type ReceiptCheckEntry =
  | { submissionId: string; action: 'RECEIVED'; plateCategory: string; plateNumber: string; receiptAmount?: string; receiptNo?: string; receiptDate?: string }
  | { submissionId: string; action: 'FAILED'; failRemark: string }
  | { submissionId: string; action: 'CARRY' };

export const receiptImageUrl = (id: string) => `${API_BASE_URL}/api/receipts/${id}/image`;

// รูปป้าย/รูปเล่มทะเบียน (Step 6/7) - ดู backend/src/plate-photos/, book-photos/ (ผู้ใช้ 2026-09-26: ไม่มี AI แล้ว)
// POST /api/plate-photos/attach, /api/book-photos/attach (multipart: file, vehicleId, date YYYY-MM-DD) = แนบรูปให้รถคันนั้นแล้วบันทึกรับทันที
// (วันที่ต้องไม่ก่อนวันที่ในใบเสร็จ/วันที่ยื่น และไม่เกินวันนี้ - พบ 2026-09-27)
// แก้ก่อนส่งของให้ลูกค้า (ผู้ใช้ 2026-09-27, ต้องมีเหตุผล): PATCH .../vehicle/:vehicleId/received-date { date, remark }
// POST .../vehicle/:vehicleId/detach { remark } = ถอดรูป รถกลับเข้าคิวรอรับ
// GET /api/plate-photos/:id/image · GET /api/book-photos/:id/image
export type PlateKind = "car" | "moto";

export interface ReceivedAttachResult {
  vehicleId: string;
  chassis: string;
  date: string; // YYYY-MM-DD วันที่รับที่บันทึก
  // เฉพาะรูปป้าย: ส่งเล่มให้ลูกค้าไปแล้วแต่ป้ายยังไม่ได้ส่ง -> ป้ายไปพร้อมเล่มจริง = "ป้ายไปพร้อมเล่มแล้ว" ที่หน้ารายงานส่งงาน
  // (ใบ DL เลข bookSlipNo วันที่ bookDeliveredDate) หรือยังไม่ได้ส่ง = ส่งป้ายอย่างเดียวที่หน้า Delivery
  alreadyDelivered?: boolean;
  customerName?: string;
  bookDeliveredDate?: string | null;
  bookSlipNo?: number | null;
}

// ถอดรูป: deleted = ลบรูปแล้ว (แนบไฟล์เดิมให้คันที่ถูกได้), shared = รูปเก่ายังเป็นรูปของรถคันอื่นจึงไม่ลบ (ต้องถ่ายใหม่),
// none = แถวเก่าที่รับโดยไม่มีรูป
export interface ReceivedDetachResult {
  vehicleId: string;
  chassis: string;
  photo: 'deleted' | 'shared' | 'none';
}

export const platePhotoImageUrl = (id: string) => `${API_BASE_URL}/api/plate-photos/${id}/image`;
export const bookPhotoImageUrl = (id: string) => `${API_BASE_URL}/api/book-photos/${id}/image`;

// รูปป้าย/เล่มของงานสลับเลข (ผู้ใช้ 2026-09-28) - คนละ endpoint กับข้างบน: คีย์ด้วย swap id ไม่ใช่ photo id
// (สิทธิ์เช็คผ่านแถว PlateSwap เอง) ดู backend/src/plate-swap/
export const plateSwapPlatePhotoImageUrl = (swapId: string) => `${API_BASE_URL}/api/plate-swaps/${swapId}/plate-photo/image`;
export const plateSwapBookPhotoImageUrl = (swapId: string) => `${API_BASE_URL}/api/plate-swaps/${swapId}/book-photo/image`;
// รูปป้ายที่ได้รับของงานคัดแผ่นป้ายทะเบียน (ผู้ใช้ 2026-10-02) - คีย์ด้วย id ของงาน สิทธิ์เช็คผ่านแถว PlateCopy เอง ดู backend/src/plate-copy/
export const plateCopyPlatePhotoImageUrl = (plateCopyId: string) => `${API_BASE_URL}/api/plate-copies/${plateCopyId}/plate-photo/image`;

// หลังได้รับใบเสร็จ: รับป้ายทะเบียน / รับเล่มทะเบียน / Delivery - ดู backend/src/receiving/receiving.service.ts
export type ReceivingStep = "plate" | "book" | "delivery";

export interface ReceivingRow {
  id: string; // vehicleId
  date: string;
  customerId: string; // กุญแจใบยื่น (ผู้ใช้ 2026-09-27) - ชื่อ/บริษัท/สาขาใช้แสดงเท่านั้น
  customerName: string;
  customerCompany: string | null;
  customerBranch: string | null;
  chassis: string;
  brandName: string;
  body: string | null;
  plateCategory: string | null;
  plateNumber: string | null;
  receiptNo: string | null; // เลขที่ใบเสร็จของการยื่นครั้งล่าสุด
  submitDate: string | null; // วันที่ยื่นของการยื่นครั้งล่าสุด - ใช้จัดกลุ่มตามใบยื่น (รับป้าย/รับเล่ม)
  receiptDate: string | null; // วันที่ในใบเสร็จ - วันที่รับป้าย/เล่มต้องไม่ก่อนวันนี้ (ไม่มี = ใช้วันที่ยื่น)
  urgent: boolean;
  submittedAt: string | null; // เวลาที่บันทึกยื่น (ลำดับในใบส่งงาน) - ค่าเริ่มต้นของการเรียงในหน้ารับป้าย/รับเล่ม
  platePhotoId: string | null; // รูปป้ายที่ใช้ยืนยันการรับป้าย - ดูรูปที่ platePhotoImageUrl(id) (เฉพาะขั้น plate)
  bookPhotoId: string | null; // รูปเล่มที่ใช้ยืนยันการรับเล่ม - ดูรูปที่ bookPhotoImageUrl(id) (เฉพาะขั้น book)
  doneDate: string | null;
  itemDeliveredDate: string | null; // วันที่ส่งป้าย (plate) / ส่งเล่ม (book) ให้ลูกค้าแล้ว - มีค่า = แก้วันที่รับ/ถอดรูปไม่ได้
  bookDeliveredDate?: string | null; // เฉพาะ plate: ส่งเล่มให้ลูกค้าไปก่อนแล้ว - ป้ายไปพร้อมเล่ม = วันที่รับป้ายต้องไม่หลังวันนี้
  recipient: string | null; // เฉพาะ delivery
  note: string | null; // เฉพาะ delivery
}

export interface BulkDocumentSubmissionEntry extends CreateDocumentSubmissionInput {
  vehicleId: string;
}

export interface VehicleOwnerInput {
  name?: string;
  ownerType: OwnerType;
  isHirePurchaseBusiness: boolean;
  hirerType: OwnerType | null;
}

export interface VehicleOwner {
  id: string;
  name: string | null;
  ownerType: OwnerType;
  isHirePurchaseBusiness: boolean;
  hirerType: OwnerType | null;
  createdAt: string;
}

export interface TaxBreakdown {
  vehicleFamily: 'RY1' | 'RY2' | 'RY3' | 'RY12' | null;
  fuelGroup: 'ICE' | 'HEV' | 'PHEV' | 'BEV' | null;
  baseAmount: number | null;
  discountPercent: number | null;
  juristicMultiplier: 1 | 2;
  juristicReason: string;
  amount: number | null;
  amountSatang: number | null;
  reason: string | null;
  status: 'CALCULATED' | 'MISSING_INPUT' | 'MISSING_VERIFIED_RULE' | 'EXEMPT'; // EXEMPT = รถยกเว้นภาษี (preview ตอนยื่นเท่านั้น)
}

export interface TaxCalculation {
  id: string;
  vehicleId: string;
  status: string;
  vehicleFamily: string | null;
  fuelGroup: string | null;
  baseAmount: string | null;
  incentiveDiscountPercent: string | null;
  juristicMultiplier: number;
  finalAmount: string | null;
  reason: string | null;
  createdAt: string;
}

export interface TransferNoticeVehicle {
  id: string;
  date: string;
  customerName: string;
  chassis: string;
  brandName: string;
  body: string | null;
  registrationProvince: string | null;
  status: 'ตัดบัญชี' | 'แจ้งย้าย' | null;
  suggestedCost: string | null;
  transferDone: boolean;
  transferCompletedDate: string | null;
  transferCost: string | null;
  // ใบเสร็จแจ้งย้าย (ผู้ใช้ 2026-10-08): งานแจ้งย้าย (จดต่างจังหวัด) ต้องแนบใบเสร็จก่อนติ๊กดำเนินการแล้ว - 1 ใบผูกได้หลายคัน
  // transferBillCost = ส่วนของคันนี้ในยอดใบเสร็จ (Bill) · คันที่มีใบเสร็จ transferCost = No bill อย่างเดียว
  receiptRequired?: boolean;
  // ข้ามใบเสร็จแจ้งย้าย (ผู้ใช้ 2026-10-19): เหตุผลที่บันทึกไว้ (null = ไม่ได้ข้าม)
  transferReceiptWaivedReason?: string | null;
  transferBillCost?: string | null;
  // noFileReason = บันทึกยอดแบบไม่มีใบเสร็จ (ผู้ใช้ 2026-12-10) · null = มีไฟล์
  transferReceipt?: { id: string; totalAmount: string; vehicleCount: number; noFileReason?: string | null } | null;
  // ใช้กับปุ่ม "✎ แก้" ของคันที่ดำเนินการแล้ว (ผู้ใช้ 2026-09-27): ยกเลิกสถานะได้ถ้ายังไม่ส่งตรวจ แก้ได้จนกว่าจะยื่นเอกสาร
  inspectionSentDate?: string | null;
  submitted?: boolean;
  // หลังแจ้งย้าย จดต่อ / ลูกค้าจดเอง (ผู้ใช้ 2026-12-04): ป๊อปอัพหลังบันทึก + ปุ่มแก้ในตารางที่ดำเนินการแล้ว
  needsAfterTransferChoice?: boolean;
  viaSupplier?: boolean;
  afterTransfer?: "CONTINUE" | "RETURN" | null;
  returnedToCustomerDate?: string | null;
  returnedToCustomerNote?: string | null;
  delivered?: boolean;
}

// แก้ข้อมูลรถหลังขั้นตอนที่ใช้ข้อมูลเดิม (ผู้ใช้ 2026-09-27): PATCH /api/vehicles/:id ตอบ 409 { needsConfirm: true, affected,
// taxPreview? } - ส่งซ้ำพร้อม confirm: true + confirmedSteps (confirmKey ของทุกคำเตือนที่เห็น) เพื่อบันทึก
export interface VehicleEditAffectedStep {
  step: 'transfer' | 'inspection' | 'submission' | 'delivery' | 'billing';
  label: string;
  fields: string[];
  note: string;
  // คีย์ของคำเตือนนี้ - สถานะเปลี่ยนระหว่างที่ดูคำเตือน (เช่น ได้ใบเสร็จแล้ว) คีย์เปลี่ยน backend เตือนใหม่ (ผู้ใช้ 2026-09-27 รอบตรวจ)
  confirmKey: string;
  // เฉพาะ step 'submission' - submitDate = วันที่ยื่น / repriceable = รอใบเสร็จและช่องที่แก้มีผลกับค่าธรรมเนียม/ภาษี
  // (ชี้ไปยกเลิกรายการยื่นแล้วยื่นใหม่ที่หน้า ดูข้อมูลที่ยื่นแล้ว เฉพาะเมื่อ repriceable)
  submissionStatus?: string;
  submitDate?: string | null;
  repriceable?: boolean;
}

export interface VehicleEditWarning {
  affected: VehicleEditAffectedStep[];
  // ข้อมูลน่าจะคีย์ผิดที่เกิดจากการแก้ครั้งนี้ (ผู้ใช้ 2026-10-13) - ยืนยันด้วย confirmedWarnings = key ของทุกข้อ
  dataWarnings: DataWarning[];
  // ภาษีที่ยื่นไว้ (รายการรอใบเสร็จ) เทียบกับภาษีตามข้อมูลใหม่ (preview ไม่บันทึก) - new = null พร้อม reason ถ้าคิดไม่ได้
  taxPreview?: { old: number | null; new: number | null; reason: string | null };
}

// รถแจ้งย้ายที่ทำขั้น 2 เสร็จแล้ว รอเลือก จดต่อ / ส่งคืนลูกค้าจดเอง (ผู้ใช้ 2026-12-02) - backend/src/vehicles/after-transfer.service.ts
export interface AfterTransferVehicle {
  id: string;
  chassis: string;
  engine: string | null;
  body: string | null;
  brandName: string;
  customerName: string;
  registrationProvince: string | null;
  viaSupplier: boolean; // จดต่อ = ส่งซับ (จังหวัดอื่นนอกจาก กทม. / สมุทรปราการ)
  date: string;
  transferCompletedDate: string | null;
  transferBillCost: number | null; // ส่วนของคันนี้ในใบเสร็จแจ้งย้าย
  hasTransferReceipt: boolean;
  transferReceiptWaivedReason: string | null;
  returnedToCustomerDate: string | null;
  returnedToCustomerNote: string | null;
}

export interface InspectionVehicle {
  id: string;
  date: string;
  customerName: string;
  chassis: string;
  engine: string | null;
  color: string | null;
  brandName: string;
  body: string | null;
  registrationProvince: string | null;
  transferCompletedDate: string | null; // วันที่แจ้งย้าย/ตัดบัญชีเสร็จ - วันส่งตรวจต้องไม่ก่อนวันนี้ (ไม่มี = วันที่รับงาน)
  suggestedCost: string | null; // ราคาตรวจรถ (No bill) ตามตาราง
  // รอบ 1 และรอบ 2 ใช้ช่องชุดเดียวกัน - inspectionRound บอกว่าข้อมูลส่งตรวจ/ผลตรวจชุดนี้เป็นของรอบไหน
  inspectionRound: 1 | 2;
  round2Due: boolean; // ผลตรวจผ่านครบ 90 วันแล้วยังไม่ได้ยื่นเอกสาร - ต้องตรวจรอบ 2 (ยังไม่ได้ส่ง)
  suggestedBillCost: string | null; // ค่าตรวจรถ (Bill) 50 บาท - มีเฉพาะรอบ 2
  inspectionSentType: 'ส่งตรวจนอก' | 'เอารถมาตรวจเอง' | null;
  inspectionSentDate: string | null;
  inspectionSentCost: string | null; // ราคาตรวจรถ (No bill)
  inspectionSentBillCost: string | null; // ค่าตรวจรถ (Bill)
  inspectionResult: 'ผ่าน' | 'ไม่ผ่าน' | null;
  inspectionResultDate: string | null;
  inspectionResultCost: string | null; // ราคาตรวจรถ (No bill)
  inspectionResultBillCost: string | null; // ค่าตรวจรถ (Bill) - เฉพาะรอบ 2
  inspectionFailRemark: string | null;
  submitted: boolean; // ยื่นเอกสารแล้ว (มีรายการยื่นที่ยังไม่ยกเลิก/ไม่สำเร็จ)
  submitDeadline: string | null; // วันสุดท้ายที่ยื่นได้ (ตรวจผ่าน + 89 วัน) - null = ไม่ผ่าน/ยังไม่มีผล/ยื่นแล้ว
  // เฉพาะคิวส่งตรวจ (GET /api/vehicles/inspection/pending-send): ถึงกำหนดตรวจรอบ 2 แต่ยกเลิก/ยื่นไม่สำเร็จด้วยผลตรวจเดิม
  // = ยังยื่นใหม่ด้วยวันที่ยื่นเดิมได้ถึง validUntil (ผู้ใช้ 2026-09-27 F19) - null/ไม่มี = ไม่เคยยื่นด้วยผลตรวจนี้
  resubmitWith?: { submitDate: string; reason: 'FAILED' | 'CANCELLED'; validUntil: string } | null;
}

export type YamahaRelocationSize = 'SMALL' | 'LARGE';

// ไฟล์แนบของรายการแจ้งย้ายยามาฮ่า - ทุกรายการต้องมี ใบเสร็จ (RECEIPT) + Report (REPORT) อย่างละ 1 ไฟล์ (รูปหรือ PDF)
// ตัวไฟล์โหลดด้วย yamahaRelocationAttachmentUrl(id) (ต้องส่ง Authorization - ดู openAuthedFile ใน component)
export type YamahaRelocationAttachmentKind = 'RECEIPT' | 'REPORT';

export interface YamahaRelocationAttachment {
  id: string;
  kind: YamahaRelocationAttachmentKind;
  mimeType: string;
  sizeBytes: number;
  originalName: string | null;
  createdAt: string;
}

export interface YamahaRelocationEntry {
  id: string;
  date: string;
  size: YamahaRelocationSize;
  count: number;
  billFee: string;
  noBillFee: string;
  createdAt: string;
  receipt: YamahaRelocationAttachment | null; // null เฉพาะรายการเก่าที่บันทึกก่อนมีไฟล์แนบ
  report: YamahaRelocationAttachment | null;
  receipts: YamahaRelocationAttachment[]; // แนบได้หลายไฟล์ต่อชนิด (2026-09-30)
  reports: YamahaRelocationAttachment[];
}

export const yamahaRelocationAttachmentUrl = (id: string) => `${API_BASE_URL}/api/yamaha-relocation/attachments/${id}/file`;

export interface YamahaRelocationSummary {
  totalCount: number;
  billFee: number;
  noBillFee: number;
  totalFee: number;
}

export interface NewCustomerInput {
  name: string;
  company: string;
  branch: string;
  address: string;
  taxId: string;
  phone: string;
  email: string;
}

// แก้ข้อมูลลูกค้า (ADMIN, ผู้ใช้ 2026-09-27): 7 ช่องครบเหมือนตอนเพิ่ม + เหตุผล (บังคับ, เก็บลงประวัติ)
// terms = เงื่อนไขวางบิล ไม่ส่ง = ไม่แก้ | whtSpecialUntil = ค.ศ. YYYY-MM-DD
// expectedUpdatedAt = Customer.updatedAt ตอนเปิดหน้าแก้ - มีคนแก้ไปก่อน backend ตอบ 409 (ไม่ทับค่าของเขา)
export interface UpdateCustomerInput extends NewCustomerInput {
  remark: string;
  expectedUpdatedAt: string;
  terms?: { vat: boolean; whtRate: number; whtSpecialRate: number | null; whtSpecialUntil: string | null };
}

// ประวัติการแก้ไขลูกค้า (AuditLog) ใหม่สุดก่อน - changes = { ช่อง: { from, to } } วันที่ล้วนเป็น YYYY-MM-DD
export interface CustomerHistoryEntry {
  id: string;
  action: string;
  remark: string;
  changes: Record<string, { from: unknown; to: unknown }>;
  editedBy: string | null;
  createdAt: string; // ISO
}

// --- ต่อภาษี ---------------------------------------------------------------------
export interface TaxRenewalFeeItem {
  label: string;
  amount: number;
}

// หนึ่งรอบปีภาษี - ค้างหลายปีจะมีหลายรอบ แต่ละรอบมีส่วนลดอายุรถและเงินเพิ่มของตัวเอง
export interface TaxRenewalCycle {
  dueDate: string;
  vehicleYear: number;
  annualVehicleTax: number;
  ageDiscountRate: number;
  lateMonths: number;
  lateFee: number;
}

export interface TaxRenewalTax {
  registrationCode: string;
  taxMethod: string;
  vehicleYear: number;
  vehicleAgeYears: number;
  annualVehicleTax: number;
  lateMonths: number;
  lateFee: number;
  inspectionRequired: boolean;
  taxCycleCount: number;
  cycles: TaxRenewalCycle[];
  grandTotal: number;
  warnings: string[];
  calculationDetails: Array<{ label: string; formula?: string; amount?: number }>;
}

export interface TaxRenewalPreview {
  tax: TaxRenewalTax;
  fees: {
    billItems: TaxRenewalFeeItem[];
    noBillItems: TaxRenewalFeeItem[];
    billTotal: number;
    noBillTotal: number;
    total: number;
  };
}

// ผลค้นหารถมาต่อภาษี (เลขตัวถัง / เลขเครื่อง / เลขทะเบียน / ชื่อลูกค้า / ผู้ถือกรรมสิทธิ์ / ผู้ครอบครอง)
export interface TaxRenewalVehicleHit {
  id: string;
  chassis: string;
  engine: string | null;
  plateCategory: string | null;
  plateNumber: string | null;
  body: string | null;
  fuel: string | null;
  cc: number | null;
  weight: number | null;
  firstRegistrationDate: string | null;
  ownerType: "INDIVIDUAL" | "JURISTIC" | null;
  ownerName: string | null; // ผู้ถือกรรมสิทธิ์ - ติดไฟแนนซ์ = ชื่อไฟแนนซ์
  hirerName: string | null; // ผู้ครอบครอง - null เมื่อไม่มีไฟแนนซ์
  customerId?: string | null;
  customerName: string | null;
}

export interface TaxRenewalInput {
  submitDate?: string; // วันที่ยื่นงาน - บังคับตอนบันทึก (preview ไม่ใช้)
  vehicleId?: string | null;
  customerId?: string | null;
  chassis?: string; // บังคับเมื่อกรอกรถเอง - รถที่เลือกจากระบบใช้เลขตัวถังของ Vehicle
  engine?: string | null;
  plateCategory?: string;
  plateNumber?: string;
  registrationProvince?: string | null;
  vehicleType?: string;
  fuel?: string;
  cc?: string | number | null;
  weight?: string | number | null;
  firstRegistrationDate?: string;
  ownerType?: 'INDIVIDUAL' | 'JURISTIC';
  // ติดไฟแนนซ์ (เช่าซื้อ): ownerType = ประเภทผู้เช่าซื้อ - ใช้เมื่อกรอกรถเอง/รถในระบบที่ยังไม่มีเจ้าของ (พบ 2026-09-27)
  financed?: boolean;
  ownerName?: string | null;
  taxExpiryDate: string;
  inspectionConfirmed?: boolean;
  // รถตาม พ.ร.บ.ขนส่ง (ขส.-..., ผู้ใช้ 2026-11-09): วันที่ตรวจสภาพรถ - ต้องมีก่อน paymentDate; รถเล็กส่ง null
  inspectionDate?: string | null;
  insuranceConfirmed?: boolean;
  skipContribution?: boolean;
  bookReplacement?: boolean; // ใบแทนคู่มือจดทะเบียน (กรณีเล่มเต็ม) Bill 100 - รถยนต์และจักรยานยนต์ (ไม่ใช่ ขส.)
  paymentDate?: string | null;
}

// PATCH /api/tax-renewals/:id - ติ๊ก/กรอกวันที่ที่ยังว่าง = งานปกติ / ช่องข้อมูลรถ-ภาษี ลงขัน และแก้หรือล้างวันที่ที่มีแล้ว
// = แก้ข้อมูล ต้องส่ง remark (ผู้ใช้ 2026-09-27) - chassis/engine แก้ได้เฉพาะรถที่กรอกเอง, ownerType/financed เฉพาะเจ้าของที่ไม่ได้มาจากข้อมูลรถ
export interface TaxRenewalUpdateInput {
  recheckReason?: string; // เหตุผลเมื่อตรวจใบเสร็จไม่ผ่านตอนรับใบเสร็จ (ผู้ใช้ 2026-11-19)
  inspectionConfirmed?: boolean;
  inspectionDate?: string | null; // รถ ขส. เท่านั้น - เติมจากว่างเป็นงานปกติ แก้/ล้างต้องมี remark
  insuranceConfirmed?: boolean;
  skipContribution?: boolean;
  bookReplacement?: boolean;
  paymentDate?: string | null;
  receivedDate?: string | null;
  deliveredDate?: string | null;
  customerId?: string; // เจ้าของงาน (ผู้ใช้ 2026-10-08) - เติมจากว่างเป็นงานปกติ / เปลี่ยนคนเดิมต้องมี remark
  submitDate?: string;
  chassis?: string;
  engine?: string | null;
  plateCategory?: string;
  plateNumber?: string;
  vehicleType?: string;
  fuel?: string;
  cc?: string | number | null;
  weight?: string | number | null;
  firstRegistrationDate?: string;
  ownerType?: 'INDIVIDUAL' | 'JURISTIC';
  financed?: boolean;
  ownerName?: string | null;
  taxExpiryDate?: string;
  remark?: string;
  // ฟอร์ม ✎ แก้ส่ง updatedAt ที่โหลดมา - มีคนแก้/ติ๊กไปก่อนระหว่างที่เปิดฟอร์มอยู่ backend ตอบ 409 (พบ 2026-09-27)
  expectedUpdatedAt?: string;
}

export interface TaxRenewal {
  id: string;
  vehicleId: string | null;
  customerId: string | null;
  submitDate: string;
  chassis: string;
  engine: string | null;
  plateCategory: string;
  plateNumber: string;
  vehicleType: string;
  // CAR | MOTO | TRANSPORT (รถตาม พ.ร.บ.ขนส่ง, ผู้ใช้ 2026-11-09) - TRANSPORT ใช้วันที่ตรวจสภาพรถแทนติ๊ก ตรอ.
  vehicleClass: "CAR" | "MOTO" | "TRANSPORT";
  fuel: string;
  firstRegistrationDate: string;
  taxExpiryDate: string;
  ownerName: string | null;
  inspectionRequired: boolean;
  inspectionConfirmed: boolean;
  inspectionDate: string | null;
  insuranceConfirmed: boolean;
  paymentDate: string | null;
  receivedDate: string | null;
  deliveredDate: string | null;
  // คืนลูกค้าผ่านใบส่งงาน DL (หน้า Delivery, ผู้ใช้ 2026-10-08) = มีผู้รับ - วันที่แก้ได้ที่ใบ DL เท่านั้น (แถวเก่าที่กรอกมือไม่มี)
  deliveryRecipient?: string | null;
  // ใบเสร็จ (ผู้ใช้ 2026-10-08): รับใบเสร็จครั้งแรก (receivedDate) ต้องมีรูปอย่างน้อย 1 รูป - เลขที่/วันที่/ยอดเติมจาก OCR แก้เองได้
  receiptNo?: string | null;
  receiptDate?: string | null;
  receiptAmount?: string | null;
  receipts?: { id: string; createdAt: string }[];
  skipContribution: boolean;
  bookReplacement: boolean;
  billTotal: string | null;
  noBillTotal: string | null;
  customer?: { id: string; name: string; company: string | null } | null;
  // ฟอร์ม ✎ แก้ (ผู้ใช้ 2026-09-27): ข้อมูลที่ใช้คิดภาษี + เจ้าของ (ownerFromVehicle = อ่านจากข้อมูลรถ แก้ที่งานนี้ไม่ได้)
  cc: string | null;
  weight: string | null;
  ownerType: OwnerType;
  ownerFromVehicle: boolean;
  financed: boolean; // ติดไฟแนนซ์ - ownerType เป็นนิติบุคคล (ไฟแนนซ์) ประเภทผู้เช่าซื้ออยู่ที่ hirerType
  hirerType: OwnerType | null;
  updatedAt: string; // ส่งกลับเป็น expectedUpdatedAt ตอน ✎ แก้
}

export const api = {
  listCustomers: () => request<{ customers: Customer[] }>('/api/customers'),
  createCustomer: (data: NewCustomerInput) =>
    request<{ id: string }>('/api/customers', { method: 'POST', body: JSON.stringify(data) }),
  updateCustomer: (id: string, data: UpdateCustomerInput) =>
    request<{ customer: Customer }>(`/api/customers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  customerHistory: (id: string) =>
    request<{ entries: CustomerHistoryEntry[] }>(`/api/customers/${encodeURIComponent(id)}/history`),

  listBrands: () => request<{ brands: Brand[] }>('/api/brands'),
  createBrand: (name: string) =>
    request<{ brand: Brand }>('/api/brands', { method: 'POST', body: JSON.stringify({ name }) }),

  listFinanceCompanies: () => request<{ financeCompanies: FinanceCompany[] }>('/api/finance-companies'),
  createFinanceCompany: (name: string) =>
    request<{ financeCompany: FinanceCompany }>('/api/finance-companies', { method: 'POST', body: JSON.stringify({ name }) }),

  // หน้าค้นหารถ: ค้นทั้งฐานข้อมูล + สถานะขั้นที่ค้าง (ทีละ 100 คัน) - ดู backend/src/vehicle-search
  searchVehicles: (params: VehicleSearchParams, offset = 0) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
    if (offset) search.set('offset', String(offset));
    const qs = search.toString();
    return request<VehicleSearchResult>(`/api/vehicle-search${qs ? `?${qs}` : ''}`);
  },
  // งานอื่นๆ (สลับเลข / ยกเลิกการใช้รถ / ย้ายออก / คัดป้าย / งานโอน / ต่อภาษี) ที่ตรงกับคำค้น - ต้องมี q
  searchJobs: (params: { q?: string; from?: string; to?: string; kind?: string }) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
    return request<JobSearchResult>(`/api/vehicle-search/jobs?${search.toString()}`);
  },
  // ทีละ 100 คัน - q ค้นจากเลขตัวถัง/เลขเครื่อง/ทะเบียน/ชื่อลูกค้า/เจ้าของ, from/to กรองวันที่ (ค.ศ. YYYY-MM-DD)
  listVehicles: (params: { q?: string; from?: string; to?: string; offset?: number; limit?: number } = {}) => {
    const search = new URLSearchParams();
    if (params.q) search.set('q', params.q);
    if (params.from) search.set('from', params.from);
    if (params.to) search.set('to', params.to);
    if (params.offset) search.set('offset', String(params.offset));
    if (params.limit) search.set('limit', String(params.limit));
    const qs = search.toString();
    return request<{ vehicles: Vehicle[]; hasMore: boolean }>(`/api/vehicles${qs ? `?${qs}` : ''}`);
  },
  // 409 + details.needsConfirm + details.warnings = ข้อมูลน่าจะคีย์ผิด (lib/vehicle-data-check.ts) - ส่งซ้ำพร้อม confirmedWarnings
  createVehicles: (vehicles: Record<string, string>[], confirmedWarnings?: string[]) =>
    request<{ count: number }>('/api/vehicles', {
      method: 'POST',
      body: JSON.stringify(confirmedWarnings ? { vehicles, confirmedWarnings } : { vehicles }),
    }),
  // รุ่นที่รู้จักของเลขตัวถังนี้ (ยี่ห้อ / CC / ประเภทรถ ที่เคยคีย์) - excludeId = รถคันที่กำลังแก้ ไม่นับตัวเอง
  knownModel: (chassis: string, excludeId?: string) =>
    request<{ model: KnownModel | null; warnings: DataWarning[] }>(
      `/api/vehicles/known-model?${new URLSearchParams({ chassis, ...(excludeId ? { excludeId } : {}) }).toString()}`,
    ),
  // 409 + details.needsConfirm = แก้หลังขั้นตอนที่ใช้ข้อมูลเดิม (VehicleEditWarning) - ส่งซ้ำพร้อม confirm/confirmedSteps
  updateVehicle: (id: string, data: Record<string, string>, confirm?: { confirmedSteps: string[]; confirmedWarnings: string[] }) =>
    request<{ id: string }>(`/api/vehicles/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(
        confirm ? { ...data, confirm: true, confirmedSteps: confirm.confirmedSteps, confirmedWarnings: confirm.confirmedWarnings } : data,
      ),
    }),

  // ลบข้อมูลรถ (ซ่อน ไม่ลบจริง) / กู้คืน / รายการที่ลบไว้ - ADMIN เท่านั้น ต้องระบุเหตุผลที่ลบทุกครั้ง
  deleteVehicle: (id: string, remark: string) =>
    request<{ id: string; deleted: boolean }>(`/api/vehicles/${id}`, { method: 'DELETE', body: JSON.stringify({ remark }) }),
  restoreVehicle: (id: string) => request<{ id: string; deleted: boolean }>(`/api/vehicles/${id}/restore`, { method: 'POST' }),
  listDeletedVehicles: () => request<{ vehicles: DeletedVehicle[] }>('/api/vehicles/deleted'),

  // Step 4: คิวรถที่ยื่นเอกสารได้ ณ วันที่ยื่น (เรียงจากตรวจผ่านเก่าสุด = ใกล้หมดอายุสุด ก่อน)
  listSubmissionQueue: (submitDate: string) =>
    request<{ vehicles: SubmitCandidate[] }>(`/api/vehicles/submission-queue?submitDate=${submitDate}`),
  searchVehiclesByChassis: (chassis: string, submitDate: string) =>
    request<{ vehicles: SubmitCandidate[] }>(`/api/vehicles/search?chassis=${encodeURIComponent(chassis)}&submitDate=${submitDate}`),
  // blocked = พบในระบบแต่ยื่นไม่ได้ ณ วันที่ยื่น พร้อมเหตุผล
  lookupVehiclesByChassis: (chassisList: string[], submitDate: string) =>
    request<{ found: SubmitCandidate[]; notFound: string[]; blocked: Array<{ chassis: string; reason: string }> }>(
      '/api/vehicles/lookup-by-chassis',
      { method: 'POST', body: JSON.stringify({ chassisList, submitDate }) },
    ),

  // ค่าธรรมเนียม + ภาษีหลายคันในคำขอเดียว (สูงสุด 1,000 คัน) - ownerType undefined = ใช้เจ้าของรถเดิม
  // (ownerType ส่งได้เฉพาะรถที่ยังไม่มีเจ้าของ - มีแล้วคนละประเภท = error รายคัน "ข้อมูลเจ้าของรถถูกแก้ไขแล้ว กรุณาโหลดใหม่")
  previewDocumentSubmissionBulk: (
    entries: Array<DocumentSubmissionOptionsInput & { vehicleId: string; ownerType?: OwnerType }>,
  ) =>
    request<{ results: DocumentSubmissionPreviewResult[] }>('/api/vehicles/document-submission/preview-bulk', {
      method: 'POST',
      body: JSON.stringify({ entries }),
    }),
  // ยื่นหลายคัน (สูงสุด 1,000 คันต่อคำขอ) - backend บันทึกทีละคันตามลำดับที่ส่ง (ลำดับในใบส่งงาน)
  createDocumentSubmissionBulk: (entries: BulkDocumentSubmissionEntry[]) =>
    request<{ succeeded: Array<{ vehicleId: string; submission: DocumentSubmission }>; failed: Array<{ vehicleId: string; error: string }> }>(
      '/api/vehicles/document-submission/bulk',
      { method: 'POST', body: JSON.stringify({ entries }) },
    ),
  // filters ใช้กับตาราง "ได้ใบเสร็จแล้ว": kind กรองประเภทรถ, q ค้นเลขตัวถัง/ทะเบียน/ลูกค้า/เลขที่ใบเสร็จ, offset โหลดเพิ่ม (hasMore)
  listDocumentSubmissions: (
    date?: string,
    status?: DocumentSubmissionStatus,
    filters: { kind?: 'car' | 'moto'; q?: string; offset?: number } = {},
  ) => {
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    if (status) params.set('status', status);
    if (filters.kind) params.set('kind', filters.kind);
    if (filters.q?.trim()) params.set('q', filters.q.trim());
    if (filters.offset) params.set('offset', String(filters.offset));
    const query = params.toString();
    return request<{ submissions: DocumentSubmission[]; hasMore?: boolean }>(`/api/vehicles/document-submission${query ? `?${query}` : ''}`);
  },
  // วันที่ยื่นทั้งหมดพร้อมจำนวนรายการ (ใหม่สุดก่อน) - หน้าดูข้อมูลที่ยื่นแล้วเลือกวันแล้วโหลดรายการด้วย listDocumentSubmissions(date)
  // ข้อเสนอว่า CC / น้ำหนัก / ประเภทรถ น่าจะคีย์ผิดตรงไหน เมื่อยอดใบเสร็จไม่ตรง Bill (hints ว่าง = ไม่พบค่าที่ตรงยอด)
  receiptSizeHints: (submissionId: string, amount: string) =>
    request<{ hints: ReceiptSizeHint[] }>(`/api/vehicles/document-submission/${submissionId}/size-hint?amount=${encodeURIComponent(amount)}`),
  listDocumentSubmissionDates: () => request<{ dates: Array<{ date: string; count: number }> }>('/api/vehicles/document-submission/dates'),

  // kind = กรองประเภทรถที่ backend (หน้า /car, /moto) - ดำเนินการแล้ว: ทีละ 100 คัน ล่าสุดที่แนบก่อน, q = ค้นเลขตัวถัง/ทะเบียน/ลูกค้า/เลขที่ใบเสร็จ
  // (PATCH /api/vehicles/:id/receiving/:step เดิมถูกถอดออก 2026-09-27 - ส่งงานต้องออกใบส่งงานที่หน้า Delivery)
  listReceivingPending: (step: ReceivingStep, kind?: PlateKind) =>
    request<{ vehicles: ReceivingRow[] }>(`/api/vehicles/receiving/${step}/pending${kind ? `?kind=${kind}` : ''}`),
  // limit (ไม่ส่ง = 100, สูงสุด 1,000) = โหลดใหม่ด้วยจำนวนที่เปิดอยู่หลังแนบ/แก้
  listReceivingCompleted: (step: ReceivingStep, options: { kind?: PlateKind; q?: string; offset?: number; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (options.kind) params.set('kind', options.kind);
    if (options.q?.trim()) params.set('q', options.q.trim());
    if (options.offset) params.set('offset', String(options.offset));
    if (options.limit) params.set('limit', String(options.limit));
    const query = params.toString();
    return request<{ vehicles: ReceivingRow[]; hasMore: boolean }>(`/api/vehicles/receiving/${step}/completed${query ? `?${query}` : ''}`);
  },

  listPendingTransferNotice: () => request<{ vehicles: TransferNoticeVehicle[] }>('/api/vehicles/transfer-notice/pending'),
  // ดำเนินการแล้ว ทีละ 100 คัน ทำเสร็จล่าสุดก่อน - q ค้นเลขตัวถัง/ลูกค้า ฯลฯ ทั้งฐานข้อมูล (ผู้ใช้ 2026-09-27)
  listRecentlyCompletedTransferNotice: (params: { q?: string; offset?: number; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.q?.trim()) qs.set('q', params.q.trim());
    if (params.offset) qs.set('offset', String(params.offset));
    if (params.limit) qs.set('limit', String(params.limit));
    const query = qs.toString();
    return request<{ vehicles: TransferNoticeVehicle[]; hasMore: boolean }>(
      `/api/vehicles/transfer-notice/completed${query ? `?${query}` : ''}`,
    );
  },
  // "✎ แก้" คันที่ดำเนินการแล้ว (ต้องมีเหตุผล): done = false ยกเลิกสถานะ (เฉพาะก่อนส่งตรวจ) / true แก้วันที่เสร็จ-ค่าใช้จ่าย (จนกว่าจะยื่น)
  // expectedCompletedDate/expectedCost = ค่าที่ dialog แสดงอยู่ - มีคนแก้ไปก่อน = 409 (ผู้ใช้ 2026-09-27 รอบตรวจ)
  correctTransferNotice: (
    id: string,
    data: {
      done: boolean;
      completedDate: string | null;
      cost: string | null;
      remark: string;
      expectedCompletedDate: string | null;
      expectedCost: string | null;
    },
  ) =>
    request<{ vehicle: Pick<TransferNoticeVehicle, 'id' | 'transferDone' | 'transferCompletedDate' | 'transferCost'> }>(
      `/api/vehicles/${id}/transfer-notice/correct`,
      { method: 'PATCH', body: JSON.stringify(data) },
    ),
  // expectedTransferDone = สถานะที่หน้าจอโหลดมา - ไม่ตรงกับในระบบแล้ว (มีคนบันทึกไปก่อน) backend ตอบ 409
  updateTransferNotice: (id: string, data: { done: boolean; completedDate: string | null; cost: string | null; expectedTransferDone: boolean; waiveReceiptReason?: string }) =>
    request<{ vehicle: Pick<TransferNoticeVehicle, 'id' | 'transferDone' | 'transferCompletedDate' | 'transferCost'> }>(
      `/api/vehicles/${id}/transfer-notice`,
      { method: 'PATCH', body: JSON.stringify(data) },
    ),

  // หลังแจ้งย้าย: จดต่อ / ส่งคืนลูกค้าจดเอง (ผู้ใช้ 2026-12-02) - แท็บ "แจ้งย้ายแล้ว รอเลือก" ของหน้าแจ้งย้าย
  listAfterTransfer: () => request<{ pending: AfterTransferVehicle[]; returned: AfterTransferVehicle[] }>('/api/vehicles/transfer-notice/after-transfer'),
  chooseAfterTransfer: (data: { vehicleIds: string[]; decision: 'CONTINUE' | 'RETURN'; date?: string; note?: string }) =>
    request<{ count: number; decision: string }>('/api/vehicles/transfer-notice/after-transfer', { method: 'POST', body: JSON.stringify(data) }),
  // แก้การเลือก (ผู้ใช้ 2026-12-04) - decision null = กลับไปรอเลือก, remark บังคับ
  changeAfterTransfer: (id: string, data: { decision: "CONTINUE" | "RETURN" | null; date?: string; note?: string; remark: string }) =>
    request<{ id: string }>(`/api/vehicles/${encodeURIComponent(id)}/after-transfer/change`, { method: "POST", body: JSON.stringify(data) }),
  undoAfterTransfer: (id: string, remark: string) =>
    request<{ id: string }>(`/api/vehicles/${encodeURIComponent(id)}/after-transfer/undo`, { method: 'POST', body: JSON.stringify({ remark }) }),
  listPendingInspectionSend: () => request<{ vehicles: InspectionVehicle[] }>('/api/vehicles/inspection/pending-send'),
  listPendingInspectionResult: () => request<{ vehicles: InspectionVehicle[] }>('/api/vehicles/inspection/pending-result'),
  listRecentlyCompletedInspection: () => request<{ vehicles: InspectionVehicle[] }>('/api/vehicles/inspection/completed'),
  updateInspectionSent: (
    id: string,
    data: { sentType: string; sentDate: string | null }, // ค่าใช้จ่าย backend คำนวณเอง (คงที่)
  ) =>
    request<{
      vehicle: Pick<
        InspectionVehicle,
        'id' | 'inspectionRound' | 'inspectionSentType' | 'inspectionSentDate' | 'inspectionSentCost' | 'inspectionSentBillCost'
      >;
    }>(`/api/vehicles/${id}/inspection-sent`, { method: 'PATCH', body: JSON.stringify(data) }),
  // แก้ประเภท/วันที่ส่งตรวจ และยกเลิกส่งตรวจ ของรถที่ยังรอผล - remark = เหตุผล (บังคับ, เก็บลงประวัติการแก้ไข)
  correctInspectionSent: (id: string, data: { sentType: string; sentDate: string; remark: string }) =>
    request<{
      vehicle: Pick<
        InspectionVehicle,
        'id' | 'inspectionRound' | 'inspectionSentType' | 'inspectionSentDate' | 'inspectionSentCost' | 'inspectionSentBillCost'
      >;
    }>(`/api/vehicles/${id}/inspection-sent-correction`, { method: 'PATCH', body: JSON.stringify(data) }),
  cancelInspectionSent: (id: string, remark: string) =>
    request<{ vehicle: Pick<InspectionVehicle, 'id' | 'inspectionRound' | 'inspectionSentType' | 'inspectionSentDate'> }>(
      `/api/vehicles/${id}/inspection-sent/cancel`,
      { method: 'POST', body: JSON.stringify({ remark }) },
    ),
  updateInspectionResult: (
    id: string,
    data: { result: string; resultDate: string | null; remark: string | null }, // ค่าใช้จ่าย backend คำนวณเอง (คงที่)
  ) =>
    request<{
      vehicle: Pick<
        InspectionVehicle,
        'id' | 'inspectionResult' | 'inspectionResultDate' | 'inspectionResultCost' | 'inspectionResultBillCost' | 'inspectionFailRemark'
      >;
    }>(`/api/vehicles/${id}/inspection-result`, { method: 'PATCH', body: JSON.stringify(data) }),

  // แก้ไขผลตรวจที่บันทึกไปแล้ว - remark = เหตุผลที่แก้ (บังคับ, เก็บลงประวัติการแก้ไข), failRemark = เหตุผลที่ตรวจไม่ผ่าน
  correctInspectionResult: (
    id: string,
    data: { result: string; resultDate: string; failRemark: string | null; remark: string },
  ) =>
    request<{
      vehicle: Pick<
        InspectionVehicle,
        'id' | 'inspectionResult' | 'inspectionResultDate' | 'inspectionResultCost' | 'inspectionResultBillCost' | 'inspectionFailRemark'
      >;
    }>(`/api/vehicles/${id}/inspection-result-correction`, { method: 'PATCH', body: JSON.stringify(data) }),

  // แก้วันที่ในใบเสร็จของรายการที่ได้ใบเสร็จแล้ว (ค.ศ. YYYY-MM-DD)
  // ยกเลิกรายการที่ยังรอใบเสร็จ (รถยนต์/จักรยานยนต์, รูปใบเสร็จที่แนบถูกถอดไปรอจับคู่) - รถกลับไปอยู่ในคิวรอยื่นเอกสาร ยื่นใหม่ได้, ต้องมีเหตุผล
  cancelDocumentSubmission: (submissionId: string, remark: string) =>
    request<{ id: string; cancelled: true }>(`/api/vehicles/document-submission/${submissionId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ remark }),
    }),

  // ใช้ CC ตามใบเสร็จ (2026-11-09): แก้ CC ของรถ (+ ช่วงประเภทรถ รย.12) ให้ตรงกับที่ AI อ่านจากใบเสร็จของรายการนี้ - ลง VehicleEditLog
  applyReceiptCc: (submissionId: string, remark?: string) =>
    request<ReceiptCcApplyResult>(`/api/vehicles/document-submission/${submissionId}/apply-receipt-cc`, {
      method: 'POST',
      body: JSON.stringify({ remark }),
    }),

  // แก้ข้อมูลใบเสร็จที่บันทึกแล้ว (ทะเบียน/เลขที่/ยอด/วันที่ในใบเสร็จ/วันที่รับ) ต้องมีเหตุผล (เก็บลง VehicleEditLog)
  // วันที่ต้องเรียง วันที่ยื่น <= วันที่ในใบเสร็จ <= วันที่รับใบเสร็จ <= วันนี้ - ไม่เปลี่ยนสถานะ
  updateReceiptFields: (submissionId: string, fix: ReceiptFieldsFix) =>
    request<ReceiptFieldsFixResult>(`/api/vehicles/document-submission/${submissionId}/receipt-fields`, {
      method: 'PATCH',
      body: JSON.stringify(fix),
    }),

  // หน้ารับใบเสร็จ: บันทึกทั้งใบยื่นทีเดียว (best-effort) - RECEIVED ต้องแนบรูปแล้ว, FAILED ต้องมี failRemark,
  // CARRY = ค้างไว้ในใบยื่นเดิม ("ยังขาด")
  saveReceiptCheck: (receivedDate: string, entries: ReceiptCheckEntry[]) =>
    request<{ succeeded: string[]; failed: Array<{ submissionId: string; error: string }> }>('/api/vehicles/document-submission/receipt-check', {
      method: 'POST',
      body: JSON.stringify({ receivedDate, entries }),
    }),

  // background = เก็บรูปแล้วตอบทันที AI อ่านทีหลัง (ใช้กับการเลือกหลายรูปที่ไม่ระบุรถ)
  uploadReceipt: (image: Blob, fileName: string, submissionId?: string, background = false) => {
    const form = new FormData();
    form.append('file', image, fileName);
    if (submissionId) form.append('submissionId', submissionId);
    if (background) form.append('background', '1');
    return request<{ receipt: ReceiptImage }>('/api/receipts', { method: 'POST', body: form });
  },
  getReceipts: (ids: string[]) => request<{ receipts: ReceiptImage[] }>(`/api/receipts?ids=${ids.map(encodeURIComponent).join(',')}`),
  // ถาดรูปรอจับคู่: total = จำนวนทั้งหมด, โหลดเพิ่มด้วย offset (limit ไม่ส่ง = 200)
  listUnassignedReceipts: (offset = 0, limit?: number) =>
    request<{ receipts: ReceiptImage[]; total: number; hasMore: boolean }>(
      `/api/receipts/unassigned?offset=${offset}${limit ? `&limit=${limit}` : ''}`,
    ),
  // unassignedOnly = จากถาด/หน้าถ่าย: รูปถูกจับคู่กับรถ (คันอื่น) ไปแล้ว backend ตอบ error ไม่ทำ
  assignReceipt: (id: string, submissionId: string, unassignedOnly = false) =>
    request<{ receipt: ReceiptImage }>(`/api/receipts/${id}`, { method: 'PATCH', body: JSON.stringify({ submissionId, unassignedOnly }) }),
  deleteReceipt: (id: string, unassignedOnly = false) =>
    request<{ id: string }>(`/api/receipts/${id}${unassignedOnly ? '?unassignedOnly=1' : ''}`, { method: 'DELETE' }),

  attachPlatePhoto: (vehicleId: string, image: Blob, fileName: string, date: string) => {
    const form = new FormData();
    form.append('file', image, fileName);
    form.append('vehicleId', vehicleId);
    form.append('date', date);
    return request<ReceivedAttachResult>('/api/plate-photos/attach', { method: 'POST', body: form });
  },
  attachBookPhoto: (vehicleId: string, image: Blob, fileName: string, date: string) => {
    const form = new FormData();
    form.append('file', image, fileName);
    form.append('vehicleId', vehicleId);
    form.append('date', date);
    return request<ReceivedAttachResult>('/api/book-photos/attach', { method: 'POST', body: form });
  },
  updatePlateReceivedDate: (vehicleId: string, date: string, remark: string) =>
    request<{ vehicleId: string; chassis: string; date: string }>(`/api/plate-photos/vehicle/${encodeURIComponent(vehicleId)}/received-date`, {
      method: 'PATCH',
      body: JSON.stringify({ date, remark }),
    }),
  detachPlatePhoto: (vehicleId: string, remark: string) =>
    request<ReceivedDetachResult>(`/api/plate-photos/vehicle/${encodeURIComponent(vehicleId)}/detach`, {
      method: 'POST',
      body: JSON.stringify({ remark }),
    }),
  updateBookReceivedDate: (vehicleId: string, date: string, remark: string) =>
    request<{ vehicleId: string; chassis: string; date: string }>(`/api/book-photos/vehicle/${encodeURIComponent(vehicleId)}/received-date`, {
      method: 'PATCH',
      body: JSON.stringify({ date, remark }),
    }),
  detachBookPhoto: (vehicleId: string, remark: string) =>
    request<ReceivedDetachResult>(`/api/book-photos/vehicle/${encodeURIComponent(vehicleId)}/detach`, {
      method: 'POST',
      body: JSON.stringify({ remark }),
    }),

  listVehicleOwners: () => request<{ owners: VehicleOwner[] }>('/api/vehicle-owners'),
  createVehicleOwner: (data: VehicleOwnerInput) =>
    request<{ id: string }>('/api/vehicle-owners', { method: 'POST', body: JSON.stringify(data) }),

  previewTax: (data: {
    body: string | null;
    fuel: string | null;
    cc: string | null;
    weight: string | null;
    firstRegistrationDate: string | null;
    owner: VehicleOwnerInput | null;
  }) => request<TaxBreakdown>('/api/tax-calculations/preview', { method: 'POST', body: JSON.stringify(data) }),

  listVehicleTaxCalculations: (id: string) =>
    request<{ taxCalculations: TaxCalculation[] }>(`/api/vehicles/${id}/tax-calculations`),

  listYamahaRelocation: (size: YamahaRelocationSize, month: string) =>
    request<{ entries: YamahaRelocationEntry[]; summary: YamahaRelocationSummary }>(
      `/api/yamaha-relocation?size=${size}&month=${month}`,
    ),
  // multipart: date, size, count + ไฟล์ receipt (ใบเสร็จ) และ report (Report) - backend บังคับทั้ง 2 ไฟล์
  createYamahaRelocation: (data: { date: string; size: YamahaRelocationSize; count: number; receipts: File[]; reports: File[] }) => {
    const form = new FormData();
    form.append('date', data.date);
    form.append('size', data.size);
    form.append('count', String(data.count));
    for (const f of data.receipts) form.append('receipt', f, f.name);
    for (const f of data.reports) form.append('report', f, f.name);
    return request<{ entry: YamahaRelocationEntry }>('/api/yamaha-relocation', { method: 'POST', body: form });
  },
  // แก้/ยกเลิกรายการที่บันทึกผิด (ADMIN/STAFF_ENTRY, remark บังคับ - ผู้ใช้ 2026-09-27) ยกเลิกแล้วไฟล์เดิมแนบใหม่ได้
  // expected* = ค่าที่ฟอร์มโหลดมา (ตารางนี้ไม่มี updatedAt) - ไม่ตรงกับในระบบ = มีคนแก้ไปก่อน backend ตอบ 409 (พบ 2026-09-27)
  updateYamahaRelocation: (
    id: string,
    data: {
      date?: string;
      size?: YamahaRelocationSize;
      count?: number;
      remark: string;
      expectedDate?: string;
      expectedSize?: YamahaRelocationSize;
      expectedCount?: number;
    },
  ) =>
    request<{ entry: YamahaRelocationEntry }>(`/api/yamaha-relocation/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  cancelYamahaRelocation: (id: string, remark: string) =>
    request<{ id: string }>(`/api/yamaha-relocation/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: JSON.stringify({ remark }) }),

  // ต่อภาษี - preview คิดยอดสดให้ฟอร์ม (ไม่บันทึก), PATCH ใช้เติมวันที่/ติ๊กทีหลังจากหน้ารายการ
  listTaxRenewals: () => request<TaxRenewal[]>('/api/tax-renewals'),
  searchTaxRenewalVehicles: (q: string) =>
    request<{ vehicles: TaxRenewalVehicleHit[] }>(`/api/tax-renewals/vehicle-search?q=${encodeURIComponent(q)}`),
  previewTaxRenewal: (data: TaxRenewalInput) =>
    request<TaxRenewalPreview>('/api/tax-renewals/preview', { method: 'POST', body: JSON.stringify(data) }),
  createTaxRenewal: (data: TaxRenewalInput) =>
    request<TaxRenewal>('/api/tax-renewals', { method: 'POST', body: JSON.stringify(data) }),
  updateTaxRenewal: (id: string, data: TaxRenewalUpdateInput) =>
    request<TaxRenewal>(`/api/tax-renewals/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  // ใบเสร็จงานต่อภาษี (multipart: file, remark?) / remark บังคับหลังรับใบเสร็จแล้ว
  addTaxRenewalReceipt: (id: string, image: Blob, fileName: string, remark?: string) => {
    const form = new FormData();
    form.append('file', image, fileName);
    if (remark) form.append('remark', remark);
    return request<TaxRenewal>(`/api/tax-renewals/${encodeURIComponent(id)}/receipts`, { method: 'POST', body: form });
  },
  removeTaxRenewalReceipt: (id: string, receiptId: string, remark?: string) =>
    request<TaxRenewal>(`/api/tax-renewals/${encodeURIComponent(id)}/receipts/${encodeURIComponent(receiptId)}`, {
      method: 'DELETE',
      body: JSON.stringify({ remark }),
    }),
  updateTaxRenewalReceiptFields: (id: string, data: { receiptNo?: string; receiptDate?: string; receiptAmount?: string }, remark?: string) =>
    request<TaxRenewal>(`/api/tax-renewals/${encodeURIComponent(id)}/receipt-fields`, {
      method: 'PATCH',
      body: JSON.stringify({ ...data, remark }),
    }),
  // ยกเลิกงาน (ไม่ลบแถว, remark บังคับ - ผู้ใช้ 2026-09-27)
  cancelTaxRenewal: (id: string, remark: string) =>
    request<{ id: string }>(`/api/tax-renewals/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: JSON.stringify({ remark }) }),

  // Delivery: ส่งชนิดงานที่ผู้ใช้เห็นในป๊อปอัปยืนยันไปด้วย - สถานะรถเปลี่ยนไปแล้ว backend ไม่บันทึก (409) ให้โหลดใหม่ (พบ 2026-09-27)
  submitDelivery: (data: {
    items: Array<{ source: DeliverySource; id: string; kind: DeliveryKind }>;
    date: string;
    recipient: string;
    note: string;
  }) =>
    request<{ slipId: string; slipNo: number; delivered: number; plateOnly: number; platePending: number; jobs: number }>('/api/delivery', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  // ป้ายไปพร้อมเล่มแล้ว (ผู้ใช้ 2026-09-27): ติ๊กป้ายในใบส่งเล่มเดิม วันที่ส่งป้าย = วันที่ในใบ - ADMIN / STAFF_CAR / STAFF_MOTO
  addPlateToDeliverySlip: (slipId: string, data: { source: DeliverySource; id: string; remark?: string }) =>
    request<DeliverySlip>(`/api/delivery/slips/${encodeURIComponent(slipId)}/add-plate`, { method: 'POST', body: JSON.stringify(data) }),
  // รายงานส่งงาน: ป้ายค้างส่ง ขอบเขตการอ่านเดียวกับใบส่งงาน (คิวหน้า Delivery จำกัดเฉพาะคันที่ติ๊กส่งได้ - พบ 2026-09-27)
  deliveryPlatePending: () => request<{ vehicles: DeliveryRow[] }>('/api/delivery/plate-pending'),
};
