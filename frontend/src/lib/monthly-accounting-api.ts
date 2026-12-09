import { request } from "@/lib/api";

// ชุดส่งบัญชีประจำเดือน (ผู้ใช้ 2026-12-09) - backend: /api/monthly-accounting (ADMIN เท่านั้น)

export const PURCHASE_BILL_FIELDS = [
  "sellerName",
  "sellerTaxId",
  "sellerBranch",
  "billNo",
  "billDate",
  "baseAmount",
  "vatAmount",
  "totalAmount",
  "buyerName",
  "buyerTaxId",
] as const;
export type PurchaseBillField = (typeof PURCHASE_BILL_FIELDS)[number];

export const PURCHASE_FIELD_LABEL: Record<PurchaseBillField, string> = {
  sellerName: "ชื่อผู้ขาย",
  sellerTaxId: "เลขผู้เสียภาษีผู้ขาย",
  sellerBranch: "สาขาผู้ขาย",
  billNo: "เลขที่บิล",
  billDate: "วันที่บิล",
  baseAmount: "ยอดก่อน VAT",
  vatAmount: "VAT",
  totalAmount: "ยอดรวม",
  buyerName: "ชื่อผู้ซื้อ",
  buyerTaxId: "เลขผู้เสียภาษีผู้ซื้อ",
};

export interface BillIssue {
  code: string;
  level: "error" | "warn" | "info";
  text: string;
}

export interface PurchaseBill {
  id: string;
  month: string;
  source: "UPLOAD" | "MANUAL" | "LINE" | "EMAIL" | string;
  sellerName: string | null;
  sellerTaxId: string | null;
  sellerBranch: string | null;
  billNo: string | null;
  billDate: string | null;
  baseAmount: number | null;
  vatAmount: number | null;
  totalAmount: number | null;
  buyerName: string | null;
  buyerTaxId: string | null;
  note: string | null;
  manualFields: string[];
  hasFile: boolean;
  mimeType: string | null;
  originalName: string | null;
  readStatus: "NONE" | "PENDING" | "DONE" | "FAILED";
  readError: string | null;
  documentType: string | null;
  createdAt: string;
  updatedAt: string;
  checks: { level: "error" | "warn" | "ok"; issues: BillIssue[]; inPurchaseTax: boolean };
}

export interface AccountingDocument {
  id: string;
  month: string;
  category: string;
  title: string;
  note: string | null;
  source: string;
  hasFile: boolean;
  mimeType: string | null;
  originalName: string | null;
  sizeBytes: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface AccountingMonthData {
  month: string;
  aiEnabled: boolean;
  lock: { sentAt: string; sentBy: string | null; note: string | null } | null;
  bills: PurchaseBill[];
  documents: AccountingDocument[];
}

export type BillInput = Partial<Record<PurchaseBillField, string | number | null>> & { note?: string | null };

const enc = encodeURIComponent;
const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });
const BASE = "/api/monthly-accounting";

export const monthlyAccountingApi = {
  getMonth: (month: string) => request<AccountingMonthData>(`${BASE}/months/${enc(month)}`),
  send: (month: string, note: string) => request<AccountingMonthData>(`${BASE}/months/${enc(month)}/send`, json("POST", { note })),
  unsend: (month: string, remark: string) => request<AccountingMonthData>(`${BASE}/months/${enc(month)}/unsend`, json("POST", { remark })),

  uploadBills: (month: string, files: Array<{ blob: Blob; name: string }>) => {
    const form = new FormData();
    for (const f of files) form.append("files", f.blob, f.name);
    return request<{ created: number; skipped: Array<{ name: string; reason: string }>; aiEnabled: boolean }>(`${BASE}/months/${enc(month)}/purchase-bills/upload`, { method: "POST", body: form });
  },
  createBill: (month: string, input: BillInput, file: { blob: Blob; name: string } | null) => {
    const form = new FormData();
    // multipart ส่งได้แค่ข้อความ - backend แปลงยอดเงินจากข้อความเอง · ช่องว่างไม่ส่ง (ไม่ใช่ช่องที่คนกรอก)
    for (const [k, v] of Object.entries(input)) if (v !== null && v !== undefined && v !== "") form.append(k, String(v));
    if (file) form.append("file", file.blob, file.name);
    return request<{ id: string }>(`${BASE}/months/${enc(month)}/purchase-bills`, { method: "POST", body: form });
  },
  updateBill: (id: string, input: BillInput & { month?: string; expectedUpdatedAt: string }) => request<{ ok: true }>(`${BASE}/purchase-bills/${enc(id)}`, json("PATCH", input)),
  cancelBill: (id: string, remark: string) => request<{ ok: true }>(`${BASE}/purchase-bills/${enc(id)}/cancel`, json("POST", { remark })),
  rereadBill: (id: string) => request<{ ok: true }>(`${BASE}/purchase-bills/${enc(id)}/reread`, json("POST", {})),
  billFilePath: (id: string) => `${BASE}/purchase-bills/${enc(id)}/file`,

  createDocument: (month: string, input: { category: string; title: string; note: string }, file: { blob: Blob; name: string } | null) => {
    const form = new FormData();
    form.append("category", input.category);
    if (input.title) form.append("title", input.title);
    if (input.note) form.append("note", input.note);
    if (file) form.append("file", file.blob, file.name);
    return request<{ id: string }>(`${BASE}/months/${enc(month)}/documents`, { method: "POST", body: form });
  },
  updateDocument: (id: string, input: { category?: string; title?: string; note?: string | null; month?: string; expectedUpdatedAt: string }) =>
    request<{ ok: true }>(`${BASE}/documents/${enc(id)}`, json("PATCH", input)),
  cancelDocument: (id: string, remark: string) => request<{ ok: true }>(`${BASE}/documents/${enc(id)}/cancel`, json("POST", { remark })),
  documentFilePath: (id: string) => `${BASE}/documents/${enc(id)}/file`,
};

// หมวดเอกสารอื่นๆ ที่ใช้บ่อย (พิมพ์หมวดใหม่เองได้)
export const DOCUMENT_CATEGORY_SUGGESTIONS = ["Statement ธนาคาร", "ค่าน้ำ / ค่าไฟ / ค่าโทรศัพท์", "สัญญา", "ใบเสร็จไม่มี VAT", "เอกสารอื่นๆ"];
