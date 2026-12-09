import { strToU8, zipSync, type Zippable } from "fflate";
import { collectSalesFiles } from "@/lib/accounting-bundle";
import { fetchAuthedBlob } from "@/lib/api";
import { billingApi, WHT_METHOD_LABEL, whtCertificateFilePath, type TaxInvoice, type WhtCertificate as CustomerWht } from "@/lib/billing-api";
import { COMPANY_PROFILE } from "@/lib/company-profile";
import { isoToDisplayDate, todayIso } from "@/lib/date";
import { hrApi, monthLabel, type PayrollRun, type WhtCertificate } from "@/lib/hr-api";
import { formatMoney, round2 } from "@/lib/invoice";
import { monthlyAccountingApi, type AccountingDocument, type AccountingMonthData, type PurchaseBill } from "@/lib/monthly-accounting-api";
import { NO_AUTO_LINK_HEAD } from "@/lib/no-auto-link";
import { payslipDocumentHtml } from "@/lib/payslip-print";
import { htmlToPdfBlob } from "@/lib/pdf-export";
import { escapeHtml } from "@/lib/print-html";
import { whtDocumentHtml } from "@/lib/wht-certificate-print";

// ชุดส่งบัญชีประจำเดือน (ผู้ใช้ 2026-12-09): กดครั้งเดียวได้ ZIP ไฟล์เดียว
//  00-handoff-sheet.pdf          ใบนำส่งเอกสาร (สรุปทุกหมวด + รายการบิลซื้อ + เอกสารอื่นๆ + ช่องลงชื่อผู้ส่ง/ผู้รับ)
//  01-sales/...                   รายงานภาษีขาย + สำเนาใบกำกับ + 50 ทวิ ที่ลูกค้าหัก (ชุดเดียวกับหน้าใบกำกับภาษี)
//  02-purchases/purchase-tax-report.xlsx + purchase-bills.pdf (ไฟล์บิลทุกใบรวมเป็น PDF เดียว เรียงตามรายงาน)
//  03-payroll/payslips.pdf + payroll-summary.xlsx
//  04-wht-issued/wht-certificates.pdf (50 ทวิ ที่บริษัทออกในเดือนนี้)
//  05-other-docs/doc-01.pdf ...   (ชื่อไทยอยู่ในใบนำส่ง - ชื่อไฟล์ใน ZIP เป็น ASCII ล้วนเหมือนชุดเดิม)
//  summary.txt

export interface MonthSources {
  data: AccountingMonthData;
  taxInvoices: TaxInvoice[];
  payroll: PayrollRun | null;
  whtIssued: WhtCertificate[];
  // 50 ทวิ ที่ลูกค้าส่งมา บันทึกในเดือนนี้ แต่เป็นของใบกำกับเดือนก่อน (ผู้ใช้ 2026-12-09)
  whtReceived: CustomerWht[];
}

const bangkokMonth = (iso: string) => new Date(Date.parse(iso) + 7 * 3600_000).toISOString().slice(0, 7);

// ข้อมูลจากระบบเดิมของเดือน (ฝั่งขาย / เงินเดือน / 50 ทวิ ที่ออก)
export async function loadMonthSources(month: string, data: AccountingMonthData): Promise<MonthSources> {
  const year = Number(month.slice(0, 4));
  const [tv, runs, wht, received] = await Promise.all([billingApi.taxInvoices(month), hrApi.listRuns(), hrApi.listWht({ year }), billingApi.whtCertificates(undefined, month)]);
  const summary = runs.runs.find((r) => r.month === month && r.status !== "CANCELLED") ?? null;
  const payroll = summary ? (await hrApi.getRun(summary.id)).run : null;
  const whtIssued = wht.certificates.filter((c) => c.status === "ISSUED" && c.issueDate.slice(0, 7) === month);
  const monthTv = new Set(tv.taxInvoices.map((t) => t.id));
  const whtReceived = received.certificates.filter(
    (c) => !c.cancelledAt && bangkokMonth(c.createdAt) === month && !(c.taxInvoices.length && c.taxInvoices.every((t) => monthTv.has(t.id))),
  );
  return { data, taxInvoices: tv.taxInvoices, payroll, whtIssued, whtReceived };
}

// ลำดับบิลในรายงาน/ใบนำส่ง: บิลที่เข้าภาษีซื้อก่อน (เรียงวันที่) แล้วบิลอื่น
export function orderedBills(bills: PurchaseBill[]): PurchaseBill[] {
  const key = (b: PurchaseBill) => `${b.checks.inPurchaseTax ? 0 : 1}${b.billDate ?? "9999"}${b.createdAt}`;
  return [...bills].sort((a, b) => key(a).localeCompare(key(b)));
}

export function purchaseTotals(bills: PurchaseBill[]) {
  const inTax = bills.filter((b) => b.checks.inPurchaseTax);
  const s = (list: PurchaseBill[], f: (b: PurchaseBill) => number | null) => round2(list.reduce((t, b) => t + (f(b) ?? 0), 0));
  return {
    count: bills.length,
    inTaxCount: inTax.length,
    base: s(inTax, (b) => b.baseAmount),
    vat: s(inTax, (b) => b.vatAmount),
    total: s(inTax, (b) => b.totalAmount),
    otherTotal: s(bills.filter((b) => !b.checks.inPurchaseTax), (b) => b.totalAmount),
    red: bills.filter((b) => b.checks.level === "error").length,
    yellow: bills.filter((b) => b.checks.level === "warn").length,
  };
}

const branchText = (b: PurchaseBill) => (b.sellerTaxId ? b.sellerBranch || "สำนักงานใหญ่" : "");

export async function buildPurchaseTaxExcel(bills: PurchaseBill[], pageOf: Map<string, number> = new Map()): Promise<Uint8Array> {
  const XLSX = await import("xlsx");
  const book = XLSX.utils.book_new();
  const ordered = orderedBills(bills);
  const inTax = ordered.filter((b) => b.checks.inPurchaseTax);
  const rows = inTax.map((b, i) => ({
    ลำดับ: i + 1,
    "วัน เดือน ปี": b.billDate ? isoToDisplayDate(b.billDate) : "",
    เลขที่ใบกำกับ: b.billNo ?? "",
    "ชื่อผู้ขายสินค้า/ผู้ให้บริการ": b.sellerName ?? "",
    เลขประจำตัวผู้เสียภาษี: b.sellerTaxId ?? "",
    สถานประกอบการ: branchText(b),
    "มูลค่าสินค้าหรือบริการ (ก่อน VAT)": b.baseAmount ?? 0,
    ภาษีมูลค่าเพิ่ม: b.vatAmount ?? 0,
    รวม: b.totalAmount ?? 0,
    "หน้าใน purchase-bills.pdf": pageOf.get(b.id) ?? "",
    หมายเหตุ: [b.checks.issues.filter((x) => x.level !== "info").map((x) => x.text).join(" / "), b.note ?? ""].filter(Boolean).join(" · "),
  }));
  const t = purchaseTotals(bills);
  const sheet = XLSX.utils.json_to_sheet(rows.length ? rows : [{ ลำดับ: "ไม่มีบิลที่เข้ารายงานภาษีซื้อในเดือนนี้" }]);
  if (rows.length) XLSX.utils.sheet_add_aoa(sheet, [["", "", "", "", "", "รวม", t.base, t.vat, t.total]], { origin: -1 });
  sheet["!cols"] = [{ wch: 6 }, { wch: 12 }, { wch: 18 }, { wch: 38 }, { wch: 16 }, { wch: 16 }, { wch: 18 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 50 }];
  XLSX.utils.book_append_sheet(book, sheet, "ภาษีซื้อ");

  // บิลที่ไม่เข้ารายงาน (ไม่มี VAT / ไม่ใช่ชื่อบริษัท / ซ้ำ / เกิน 6 เดือน) - ส่งให้บัญชีเห็นด้วย ไม่ซ่อน
  const others = ordered
    .filter((b) => !b.checks.inPurchaseTax)
    .map((b) => ({
      "วัน เดือน ปี": b.billDate ? isoToDisplayDate(b.billDate) : "",
      เลขที่: b.billNo ?? "",
      ผู้ขาย: b.sellerName ?? "",
      ผู้ซื้อในบิล: b.buyerName ?? "",
      ยอดรวม: b.totalAmount ?? 0,
      "หน้าใน purchase-bills.pdf": pageOf.get(b.id) ?? "",
      เหตุที่ไม่เข้ารายงาน: b.checks.issues.filter((x) => x.level !== "warn" || x.code === "missing").map((x) => x.text).join(" / "),
      หมายเหตุ: b.note ?? "",
    }));
  const otherSheet = XLSX.utils.json_to_sheet(others.length ? others : [{ เลขที่: "ไม่มี" }]);
  otherSheet["!cols"] = [{ wch: 12 }, { wch: 18 }, { wch: 36 }, { wch: 30 }, { wch: 14 }, { wch: 12 }, { wch: 50 }, { wch: 30 }];
  XLSX.utils.book_append_sheet(book, otherSheet, "บิลอื่น (ไม่เข้าภาษีซื้อ)");
  return new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

// ไฟล์บิลทุกใบรวมเป็น PDF เดียว (รูป = 1 หน้า A4 พอดีหน้า, PDF = ทุกหน้าของไฟล์) - คืนเลขหน้าแรกของแต่ละบิลไว้อ้างในรายงาน
async function mergeBillFiles(bills: PurchaseBill[], onProgress: (t: string) => void, warnings: string[]) {
  const { PDFDocument } = await import("pdf-lib");
  const out = await PDFDocument.create();
  const pageOf = new Map<string, number>();
  const withFile = bills.filter((b) => b.hasFile);
  let i = 0;
  for (const b of withFile) {
    i += 1;
    onProgress(`รวมไฟล์บิลซื้อ ${i}/${withFile.length}...`);
    try {
      const blob = await fetchAuthedBlob(monthlyAccountingApi.billFilePath(b.id));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      pageOf.set(b.id, out.getPageCount() + 1);
      if (blob.type.includes("pdf")) {
        const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
        for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(p);
      } else {
        const img = blob.type.includes("png") ? await out.embedPng(bytes) : await out.embedJpg(await toJpeg(blob, bytes));
        const page = out.addPage([595.28, 841.89]); // A4 pt
        const margin = 24;
        const scale = Math.min((page.getWidth() - margin * 2) / img.width, (page.getHeight() - margin * 2) / img.height);
        const w = img.width * scale;
        const h = img.height * scale;
        page.drawImage(img, { x: (page.getWidth() - w) / 2, y: (page.getHeight() - h) / 2, width: w, height: h });
      }
    } catch (err) {
      pageOf.delete(b.id);
      warnings.push(`รวมไฟล์บิล ${b.billNo ?? b.originalName ?? b.id} ไม่สำเร็จ: ${err instanceof Error ? err.message : "ไม่ทราบสาเหตุ"}`);
    }
  }
  return { pdf: out.getPageCount() ? await out.save() : null, pageOf };
}

// pdf-lib ฝังได้แค่ JPEG/PNG - WebP แปลงเป็น JPEG ผ่าน canvas
async function toJpeg(blob: Blob, bytes: Uint8Array): Promise<Uint8Array> {
  if (blob.type.includes("jpeg") || blob.type.includes("jpg")) return bytes;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const jpg = await new Promise<Blob>((res, rej) => canvas.toBlob((x) => (x ? res(x) : rej(new Error("แปลงรูปไม่สำเร็จ"))), "image/jpeg", 0.85));
  return new Uint8Array(await jpg.arrayBuffer());
}

async function buildPayrollExcel(run: PayrollRun): Promise<Uint8Array> {
  const XLSX = await import("xlsx");
  const book = XLSX.utils.book_new();
  const rows = run.items.map((it, i) => ({
    ลำดับ: i + 1,
    รหัส: it.code,
    "ชื่อ-สกุล": it.fullName,
    ตำแหน่ง: it.position ?? "",
    เงินเดือน: it.salary,
    รายได้อื่น: it.otherIncome,
    ประกันสังคม: it.ssoAmount,
    "ภาษีหัก ณ ที่จ่าย": it.taxAmount,
    หักอื่น: it.otherDeduction,
    สุทธิ: it.netPay,
  }));
  const sheet = XLSX.utils.json_to_sheet(rows);
  sheet["!cols"] = [{ wch: 6 }, { wch: 10 }, { wch: 30 }, { wch: 18 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 12 }, { wch: 14 }];
  XLSX.utils.book_append_sheet(book, sheet, "เงินเดือน");
  return new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

const esc = (t: string | null | undefined) => escapeHtml(t ?? "");
const extOf = (type: string | null) => (type?.includes("pdf") ? "pdf" : type?.includes("png") ? "png" : type?.includes("webp") ? "webp" : "jpg");
const docFileName = (i: number, d: AccountingDocument) => `05-other-docs/doc-${String(i + 1).padStart(2, "0")}.${extOf(d.mimeType)}`;

export function salesTotals(rows: TaxInvoice[]) {
  const active = rows.filter((t) => t.status === "ISSUED");
  const s = (f: (t: TaxInvoice) => number) => round2(active.reduce((a, t) => a + f(t), 0));
  return { count: active.length, cancelled: rows.length - active.length, base: s((t) => t.serviceTotal + t.goodsTotal), vat: s((t) => t.vatAmount), wht: s((t) => t.whtAmount), whtFiles: active.filter((t) => t.whtCertificate).length };
}

// ใบนำส่งเอกสาร (A4 แนวตั้ง ขาวดำ) - แบบเดียวกับที่ผู้ใช้ทำเองใน Excel (2026-12-09):
// ลำดับ / รายการ / ฉบับที่อ้างอิง / หมายเหตุ ไล่ทีละเอกสาร แล้วช่องลงนามผู้ส่ง-ผู้รับ
type HandoffLine = { item: string; ref: string; amount: number | null; note: string };

// สถานะ 50 ทวิ ของใบกำกับขายแต่ละใบ
export function salesWhtNote(t: TaxInvoice): string {
  if (t.status === "CANCELLED") return `ยกเลิก${t.cancelReason ? ` (${t.cancelReason})` : ""}`;
  const parts: string[] = [];
  if (t.whtCertificate) parts.push(`ได้แล้ว (${WHT_METHOD_LABEL[t.whtCertificate.method]})`);
  else if (t.whtMethod !== "NONE" || t.whtAmount > 0) parts.push("รอ 50 ทวิ");
  if (t.replacesNo) parts.push(`ออกแทน ${t.replacesNo}`);
  return parts.join(" · ");
}

const withWht = (t: TaxInvoice) => t.status === "ISSUED" && (t.whtMethod !== "NONE" || t.whtAmount > 0 || !!t.whtCertificate);

function handoffLines(src: MonthSources, docNames: Map<string, string>): HandoffLine[] {
  const { data, taxInvoices, payroll, whtIssued } = src;
  const lines: HandoffLine[] = [];
  for (const t of [...taxInvoices].sort((a, b) => a.taxInvoiceNo.localeCompare(b.taxInvoiceNo))) {
    lines.push({
      item: withWht(t) ? "ใบเสร็จรับเงิน แนบหนังสือรับรองการหักภาษี ณ ที่จ่าย" : "ใบเสร็จรับเงิน / ใบกำกับภาษี",
      ref: t.taxInvoiceNo,
      amount: t.status === "ISSUED" ? t.grandTotal : null,
      note: salesWhtNote(t),
    });
  }
  for (const c of src.whtReceived) {
    const tvs = c.taxInvoices.map((t) => t.taxInvoiceNo).join(", ");
    lines.push({
      item: `หนังสือรับรองการหักภาษี ณ ที่จ่าย (ได้รับเพิ่ม)${tvs ? ` ของ ${tvs}` : ""}`,
      ref: c.certificateNo ?? "",
      amount: c.amount,
      note: `${WHT_METHOD_LABEL[c.method]} · ${c.customerName}`,
    });
  }
  for (const b of orderedBills(data.bills)) {
    lines.push({
      item: `${b.checks.inPurchaseTax ? "ใบกำกับภาษีซื้อ" : "บิลค่าใช้จ่าย"} ${b.sellerName ?? ""}`.trim(),
      ref: b.billNo ?? "",
      amount: b.totalAmount,
      note: b.checks.inPurchaseTax ? "" : b.vatAmount ? "ไม่ลงภาษีซื้อ" : "",
    });
  }
  if (payroll) lines.push({ item: `Slip เงินเดือน (${payroll.items.length} คน)`, ref: "", amount: round2(payroll.items.reduce((a, it) => a + it.salary + it.otherIncome, 0)), note: "รวมรายได้ก่อนหัก" });
  for (const c of [...whtIssued].sort((a, b) => a.certificateNo.localeCompare(b.certificateNo))) {
    lines.push({ item: `ใบหักภาษี ณ ที่จ่าย ${c.certificateNo} (ของบริษัท)`, ref: "", amount: c.totalPaid, note: `${c.payeeName} · หักภาษี ${formatMoney(c.totalTax)}` });
  }
  for (const d of data.documents) {
    lines.push({ item: d.title, ref: "", amount: null, note: [d.note ?? "", d.hasFile || docNames.has(d.id) ? "" : "ส่งตัวจริง"].filter(Boolean).join(" · ") });
  }
  return lines;
}

export function handoffSheetHtml(src: MonthSources, files: { purchasePdf: boolean; docNames: Map<string, string> }): string {
  const lines = handoffLines(src, files.docNames);
  const minRows = 25; // เว้นบรรทัดว่างให้เขียนเพิ่มด้วยมือได้ เหมือนใบเดิม
  const rows = [...lines, ...Array.from({ length: Math.max(0, minRows - lines.length) }, () => null)]
    .map((l, i) => (l ? `<tr><td class="c">${i + 1}</td><td>${esc(l.item)}</td><td class="nw">${esc(l.ref)}</td><td class="n">${l.amount === null ? "" : formatMoney(l.amount)}</td><td>${esc(l.note)}</td></tr>` : `<tr class="blank"><td></td><td></td><td></td><td></td><td></td></tr>`))
    .join("");
  const company = COMPANY_PROFILE;
  return `<!doctype html><html lang="th"><head><meta charset="utf-8">${NO_AUTO_LINK_HEAD}<title>ใบนำส่งเอกสาร ${esc(monthLabel(src.data.month))}</title>
<link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;600;700&display=swap" rel="stylesheet">
<style>
body{font-family:Sarabun,sans-serif;font-size:10pt;color:#000;margin:0}
.head{display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:5mm}
h1{font-size:16pt;margin:0}
.meta{text-align:right;line-height:1.5}
table{width:100%;border-collapse:collapse}
th,td{border:.5pt solid #000;padding:1.3mm 2mm;text-align:left;vertical-align:top}
th{font-weight:600;text-align:center}
tr.blank td{height:6mm}
.c{text-align:center;width:10mm}
.nw{white-space:nowrap}
.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.sign{display:grid;grid-template-columns:1fr 1fr;gap:24mm;margin-top:14mm;text-align:center;break-inside:avoid}
.sign .l{border-bottom:.5pt dotted #000;height:12mm;margin-bottom:2mm}
</style></head><body>
<div class="head"><div><h1>ใบนำส่งเอกสาร</h1>${esc(company.nameTh)}</div>
<div class="meta">ประจำเดือน ${esc(monthLabel(src.data.month))}<br>วันที่ ${esc(isoToDisplayDate(todayIso()))}</div></div>
<table><thead><tr><th class="c">ลำดับ</th><th>รายการ</th><th style="width:25mm">ฉบับที่อ้างอิง</th><th style="width:22mm">จำนวนเงิน</th><th style="width:40mm">หมายเหตุ</th></tr></thead><tbody>${rows}</tbody></table>
<div class="sign"><div><div class="l"></div>ลงนามผู้ส่งเอกสาร<br>วันที่ ......../......../............</div><div><div class="l"></div>ลงนามผู้รับเอกสาร<br>วันที่ ......../......../............</div></div>
</body></html>`;
}

export interface MonthlyPackage {
  blob: Blob;
  fileName: string;
  sizeBytes: number;
  warnings: string[];
}

export async function buildMonthlyPackage(src: MonthSources, onProgress: (t: string) => void): Promise<MonthlyPackage> {
  const { data } = src;
  const files: Zippable = {};
  const warnings: string[] = [];
  const add = (name: string, bytes: Uint8Array) => (files[name] = [bytes, { level: 0 }]);

  // 1) ฝั่งขาย
  const sales = await collectSalesFiles(src.taxInvoices, onProgress, "01-sales/");
  Object.assign(files, sales.files);
  warnings.push(...sales.warnings);

  // 1b) 50 ทวิ ที่ได้รับเดือนนี้ของใบกำกับเดือนก่อน
  for (const c of src.whtReceived) {
    if (!c.hasFile) continue;
    onProgress(`ดึง 50 ทวิ ที่ได้รับเพิ่ม ${c.certificateNo ?? ""}...`);
    try {
      const blob = await fetchAuthedBlob(whtCertificateFilePath(c.id));
      const t = blob.type || "";
      const ext = t.includes("pdf") ? "pdf" : t.includes("png") ? "png" : t.includes("webp") ? "webp" : "jpg";
      const tvs = c.taxInvoices.map((x) => x.taxInvoiceNo).join("+") || "no-tv";
      add(`01-sales/50tawi-received/${tvs}_${(c.certificateNo ?? "").replace(/[^w.-]+/g, "-") || c.id.slice(-6)}.${ext}`, new Uint8Array(await blob.arrayBuffer()));
    } catch (err) {
      warnings.push(`ดึงไฟล์ 50 ทวิ ${c.certificateNo ?? c.customerName} ไม่สำเร็จ: ${err instanceof Error ? err.message : "ไม่ทราบสาเหตุ"}`);
    }
  }

  // 2) บิลซื้อ
  const bills = orderedBills(data.bills);
  const merged = await mergeBillFiles(bills, onProgress, warnings);
  onProgress("สร้าง Excel รายงานภาษีซื้อ...");
  add("02-purchases/purchase-tax-report.xlsx", await buildPurchaseTaxExcel(bills, merged.pageOf));
  if (merged.pdf) add("02-purchases/purchase-bills.pdf", merged.pdf);
  const red = bills.filter((b) => b.checks.level === "error").length;
  if (red) warnings.push(`บิลซื้อ ${red} ใบมีปัญหาสีแดง (ไม่เข้าภาษีซื้อ) - อยู่ในชีท "บิลอื่น"`);

  // 3) เงินเดือน
  if (src.payroll) {
    onProgress("สร้าง PDF สลิปเงินเดือน...");
    const signature = await hrApi.getSignature().catch(() => null);
    const pdf = await htmlToPdfBlob(payslipDocumentHtml(src.payroll, src.payroll.items, { signature }), { orientation: "portrait", marginMm: 10 });
    add("03-payroll/payslips.pdf", new Uint8Array(await pdf.arrayBuffer()));
    add("03-payroll/payroll-summary.xlsx", await buildPayrollExcel(src.payroll));
    if (src.payroll.status === "DRAFT") warnings.push("รอบเงินเดือนยังเป็นร่าง (ยังไม่อนุมัติ)");
  }

  // 4) 50 ทวิ ที่บริษัทออก
  if (src.whtIssued.length) {
    onProgress("สร้าง PDF 50 ทวิ ที่บริษัทออก...");
    const signature = await hrApi.getSignature().catch(() => null);
    const pdf = await htmlToPdfBlob(whtDocumentHtml(src.whtIssued, { signature, assetBase: window.location.origin }), { orientation: "portrait", marginMm: 6 });
    add("04-wht-issued/wht-certificates.pdf", new Uint8Array(await pdf.arrayBuffer()));
  }

  // 5) เอกสารอื่นๆ
  const docNames = new Map<string, string>();
  let i = 0;
  for (const d of data.documents) {
    if (!d.hasFile) continue;
    onProgress(`ดึงเอกสารอื่นๆ ${i + 1}...`);
    try {
      const blob = await fetchAuthedBlob(monthlyAccountingApi.documentFilePath(d.id));
      const name = docFileName(i, { ...d, mimeType: blob.type || d.mimeType });
      add(name, new Uint8Array(await blob.arrayBuffer()));
      docNames.set(d.id, name);
      i += 1;
    } catch (err) {
      warnings.push(`ดึงเอกสาร "${d.title}" ไม่สำเร็จ: ${err instanceof Error ? err.message : "ไม่ทราบสาเหตุ"}`);
    }
  }

  // 0) ใบนำส่ง
  onProgress("สร้างใบนำส่ง...");
  const sheet = await htmlToPdfBlob(handoffSheetHtml(src, { purchasePdf: !!merged.pdf, docNames }), { orientation: "portrait", marginMm: 12 });
  add("00-handoff-sheet.pdf", new Uint8Array(await sheet.arrayBuffer()));

  const p = purchaseTotals(data.bills);
  const s = salesTotals(src.taxInvoices);
  files["summary.txt"] = strToU8(
    [
      `ชุดส่งบัญชีประจำเดือน ${data.month}`,
      `ภาษีขาย: ${s.count} ใบ · ก่อน VAT ${s.base.toFixed(2)} · VAT ${s.vat.toFixed(2)}`,
      `ภาษีซื้อ: ${p.inTaxCount} ใบ · ก่อน VAT ${p.base.toFixed(2)} · VAT ${p.vat.toFixed(2)} (บิลอื่นที่ไม่เข้าภาษีซื้อ ${p.count - p.inTaxCount} ใบ)`,
      `เงินเดือน: ${src.payroll ? `${src.payroll.items.length} คน` : "ไม่มีรอบเงินเดือน"} · 50 ทวิ ที่บริษัทออก ${src.whtIssued.length} ใบ · เอกสารอื่นๆ ${data.documents.length} รายการ`,
      ...(warnings.length ? ["", "ข้อควรตรวจ:", ...warnings.map((w) => `- ${w}`)] : []),
      "",
      "00-handoff-sheet.pdf = ใบนำส่ง (รายการทั้งหมด + ช่องลงชื่อ)",
      "01-sales/ = รายงานภาษีขาย + สำเนาใบกำกับ + 50 ทวิ ที่ลูกค้าหัก",
      "01-sales/50tawi-received/ = 50 ทวิ ที่เพิ่งได้รับเดือนนี้ ของใบกำกับเดือนก่อน",
      "02-purchases/ = รายงานภาษีซื้อ (Excel) + ไฟล์บิลซื้อรวม PDF",
      "03-payroll/ = สลิปเงินเดือน + สรุปเงินเดือน",
      "04-wht-issued/ = 50 ทวิ ที่บริษัทออก",
      "05-other-docs/ = เอกสารอื่นๆ (ชื่อเอกสารดูในใบนำส่ง)",
    ].join("\r\n"),
  );

  onProgress("รวมเป็นไฟล์ ZIP...");
  const blob = new Blob([zipSync(files) as BlobPart], { type: "application/zip" });
  return { blob, fileName: `ชุดส่งบัญชี-${data.month}.zip`, sizeBytes: blob.size, warnings };
}
