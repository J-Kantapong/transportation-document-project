"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DateInput } from "@/components/DateInput";
import { Icon } from "@/components/Icon";
import { EmptyState, LoadingState, Notice, PageHeader, Req } from "@/components/ui";
import { ApiError, fetchAuthedBlob } from "@/lib/api";
import { confirmDialog, promptDialog } from "@/lib/confirm-dialog";
import { displayDateToIso, formatDateDigitsCe, isoToDisplayDate, todayIso } from "@/lib/date";
import { monthLabel, STATUS_LABEL } from "@/lib/hr-api";
import { formatMoney } from "@/lib/invoice";
import {
  DOCUMENT_CATEGORY_SUGGESTIONS,
  monthlyAccountingApi,
  PURCHASE_BILL_FIELDS,
  PURCHASE_FIELD_LABEL,
  type AccountingDocument,
  type AccountingMonthData,
  type PurchaseBill,
  type PurchaseBillField,
} from "@/lib/monthly-accounting-api";
import { buildMonthlyPackage, handoffSheetHtml, loadMonthSources, purchaseTotals, salesTotals, type MonthSources } from "@/lib/monthly-accounting-package";
import { downloadBlob, downloadHtmlAsPdf } from "@/lib/pdf-export";
import { compressReceiptImage, compressedFileName } from "@/lib/receipt-image";
import { toast } from "@/lib/toast";

// ส่งบัญชีประจำเดือน (ผู้ใช้ 2026-12-09) - ADMIN เท่านั้น
// เลือกเดือน -> เห็นทุกหมวด · อัพบิลซื้อ (AI อ่าน) / กรอกเอง · เอกสารอื่นๆ · ใบนำส่ง + ZIP · กด "ส่งแล้ว" ล็อกเดือน

const errText = (e: unknown) => (e instanceof Error ? e.message : "ดำเนินการไม่สำเร็จ");

// รูปย่อก่อนอัพ (ประหยัดเวลาอัพ + ค่า AI) · PDF ส่งตามเดิม
async function prepareFile(file: File): Promise<{ blob: Blob; name: string }> {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return { blob: file, name: file.name };
  return { blob: await compressReceiptImage(file), name: compressedFileName(file) };
}

async function openFile(path: string) {
  const blob = await fetchAuthedBlob(path);
  const url = URL.createObjectURL(blob);
  window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const money = (n: number | null) => (n === null ? "-" : formatMoney(n));

export function MonthlyAccountingPage({ initialMonth }: { initialMonth?: string } = {}) {
  const [month, setMonth] = useState(initialMonth ?? todayIso().slice(0, 7));
  const [data, setData] = useState<AccountingMonthData | null>(null);
  const [sources, setSources] = useState<MonthSources | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [filter, setFilter] = useState<"all" | "error" | "warn">("all");
  const [editing, setEditing] = useState<PurchaseBill | "new" | null>(null);
  const [addingDoc, setAddingDoc] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);

  const reload = useCallback(
    async (m = month) => {
      try {
        const d = await monthlyAccountingApi.getMonth(m);
        setData(d);
        setError("");
        // ข้อมูลจากระบบเดิม (ขาย/เงินเดือน/50 ทวิ) - โหลดไม่ได้ก็ยังใช้หน้าบิลซื้อได้
        loadMonthSources(m, d)
          .then((s) => setSources(s))
          .catch((e) => setError(`โหลดข้อมูลฝั่งขาย/เงินเดือนไม่สำเร็จ: ${errText(e)}`));
      } catch (e) {
        setError(errText(e));
      }
    },
    [month],
  );

  // เปลี่ยนเดือน: ล้างข้อมูลเดือนเก่าทันที (ไม่ให้กดสร้างชุดของเดือนเก่าระหว่างโหลด)
  function changeMonth(m: string) {
    if (!m || m === month) return;
    setData(null);
    setSources(null);
    setMonth(m);
  }

  useEffect(() => {
    // Standard fetch-on-mount / on month change; state is only set after the await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    reload(month);
  }, [month, reload]);

  // บิลที่ AI กำลังอ่าน -> โหลดซ้ำทุก 4 วินาทีจนอ่านเสร็จ
  const pending = data?.bills.some((b) => b.readStatus === "PENDING") ?? false;
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => {
      monthlyAccountingApi
        .getMonth(month)
        .then((d) => {
          setData(d);
          setSources((s) => (s ? { ...s, data: d } : s));
        })
        .catch(() => undefined);
    }, 4000);
    return () => clearInterval(t);
  }, [pending, month]);

  // queue page กลับมาที่แท็บ -> โหลดใหม่ (ข้อมูลอาจเปลี่ยนจากเครื่องอื่น)
  useEffect(() => {
    const onFocus = () => reload(month);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [month, reload]);

  const locked = !!data?.lock;
  const bills = useMemo(() => data?.bills ?? [], [data]);
  const shownBills = useMemo(() => (filter === "all" ? bills : bills.filter((b) => b.checks.level === filter)), [bills, filter]);
  const totals = purchaseTotals(bills);
  const sales = sources ? salesTotals(sources.taxInvoices) : null;

  async function upload(list: FileList | File[]) {
    const files = [...list];
    if (!files.length) return;
    setBusy(`กำลังเตรียมไฟล์ ${files.length} ไฟล์…`);
    setError("");
    try {
      const prepared: Array<{ blob: Blob; name: string }> = [];
      for (const f of files) prepared.push(await prepareFile(f));
      setBusy(`กำลังอัพ ${files.length} ไฟล์…`);
      const r = await monthlyAccountingApi.uploadBills(month, prepared);
      if (r.created) toast.success(r.aiEnabled ? `อัพแล้ว ${r.created} ไฟล์ - กำลังอ่านบิล` : `อัพแล้ว ${r.created} ไฟล์`);
      if (r.skipped.length) setError(`ข้ามไป ${r.skipped.length} ไฟล์: ${r.skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}`);
      await reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy("");
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function cancelBill(b: PurchaseBill) {
    const remark = await promptDialog(`ยกเลิกบิล ${b.billNo ?? b.originalName ?? ""} - ใส่เหตุผล`, { confirmLabel: "ยกเลิกบิล", danger: true });
    if (!remark?.trim()) return;
    try {
      await monthlyAccountingApi.cancelBill(b.id, remark.trim());
      toast.success("ยกเลิกบิลแล้ว");
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  }

  async function reread(b: PurchaseBill) {
    try {
      await monthlyAccountingApi.rereadBill(b.id);
      toast.info("กำลังอ่านบิลใหม่ (ช่องที่แก้เองไว้จะไม่เปลี่ยน)");
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  }

  async function cancelDoc(d: AccountingDocument) {
    const remark = await promptDialog(`ยกเลิกเอกสาร "${d.title}" - ใส่เหตุผล`, { confirmLabel: "ยกเลิกเอกสาร", danger: true });
    if (!remark?.trim()) return;
    try {
      await monthlyAccountingApi.cancelDocument(d.id, remark.trim());
      toast.success("ยกเลิกเอกสารแล้ว");
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  }

  async function downloadPackage() {
    if (!sources || !data) return;
    if (pending) return setError("รอให้อ่านบิลเสร็จก่อน");
    if (totals.red || totals.yellow) {
      const ok = await confirmDialog(`ยังมีบิลที่มีปัญหา ${totals.red} ใบ และต้องตรวจ ${totals.yellow} ใบ - ทำชุดส่งบัญชีเลยไหม?`, { confirmLabel: "ทำเลย" });
      if (!ok) return;
    }
    setError("");
    try {
      const pkg = await buildMonthlyPackage({ ...sources, data }, setBusy);
      downloadBlob(pkg.blob, pkg.fileName);
      const mb = (pkg.sizeBytes / 1024 / 1024).toFixed(1);
      toast.success(`ได้ชุดส่งบัญชีแล้ว (${mb} MB)`);
      if (pkg.warnings.length) setError(`ควรดูก่อนส่ง: ${pkg.warnings.join(" · ")}`);
      else if (pkg.sizeBytes > 20 * 1024 * 1024) setError(`ไฟล์ ${mb} MB ใหญ่เกินจะแนบอีเมล (20 MB) - อัพขึ้น Google Drive แล้วส่งลิงก์แทน`);
    } catch (e) {
      setError(`ทำชุดส่งบัญชีไม่สำเร็จ: ${errText(e)}`);
    } finally {
      setBusy("");
    }
  }

  async function downloadHandoff() {
    if (!sources || !data) return;
    setBusy("กำลังทำใบนำส่ง…");
    try {
      await downloadHtmlAsPdf(handoffSheetHtml({ ...sources, data }, { purchasePdf: bills.some((b) => b.hasFile), docNames: new Map() }), `ใบนำส่งเอกสารบัญชี-${month}.pdf`, { orientation: "portrait", marginMm: 12 });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy("");
    }
  }

  async function send() {
    const note = await promptDialog(`ส่งบัญชีเดือน ${monthLabel(month)} แล้วใช่ไหม? กดแล้วเดือนนี้จะเพิ่มหรือแก้บิลไม่ได้ (หมายเหตุ ไม่ใส่ก็ได้ เช่น ส่งอีเมลถึงใคร)`, {
      confirmLabel: "ส่งแล้ว",
    });
    if (note === null) return;
    try {
      setData(await monthlyAccountingApi.send(month, note.trim()));
      toast.success("บันทึกแล้ว เดือนนี้ล็อกแล้ว");
    } catch (e) {
      setError(errText(e));
    }
  }

  async function unsend() {
    const remark = await promptDialog("ปลดล็อกเดือนนี้ - ใส่เหตุผล (เช่น มีบิลมาเพิ่ม)", { confirmLabel: "ปลดล็อก", danger: true });
    if (!remark?.trim()) return;
    try {
      setData(await monthlyAccountingApi.unsend(month, remark.trim()));
      toast.success("ปลดล็อกแล้ว");
    } catch (e) {
      setError(errText(e));
    }
  }

  return (
    <section className="content">
      <PageHeader
        title="ส่งบัญชีประจำเดือน"
        subtitle="เอกสารที่ต้องส่งสำนักงานบัญชีของเดือนนี้ พิมพ์ใบนำส่งและโหลดไฟล์ทั้งหมดได้จากที่นี่"
        actions={
          <>
            <input type="month" value={month} onChange={(e) => changeMonth(e.target.value)} aria-label="เดือน" />
            <button type="button" className="secondary" onClick={downloadHandoff} disabled={!sources || !!busy}>
              <Icon name="printer" />
              ใบนำส่ง (PDF)
            </button>
            <button type="button" className="primary" onClick={downloadPackage} disabled={!sources || !!busy}>
              <Icon name="download" />
              ชุดส่งบัญชี (ZIP)
            </button>
          </>
        }
      />

      <Notice tone="error">{error}</Notice>
      {busy && <LoadingState label={busy} inline />}
      {data?.lock && (
        <Notice
          tone="success"
          action={
            <button type="button" className="secondary danger" onClick={unsend}>
              ปลดล็อก
            </button>
          }
        >
          ส่งบัญชีเดือนนี้แล้ว {isoToDisplayDate(data.lock.sentAt.slice(0, 10))}
          {data.lock.sentBy ? ` โดย ${data.lock.sentBy}` : ""}
          {data.lock.note ? ` · ${data.lock.note}` : ""} - เดือนนี้แก้ไม่ได้แล้ว
        </Notice>
      )}
      {data && !data.aiEnabled && <Notice tone="info">ตอนนี้ระบบยังอ่านบิลให้ไม่ได้ - อัพไฟล์ได้ แต่ต้องกรอกข้อมูลเอง</Notice>}

      {!data ? (
        !error && <LoadingState />
      ) : (
        <>
          {/* สรุปทุกหมวดของเดือน */}
          <section className="panel" style={{ marginTop: 12 }}>
            <div className="panel-head">
              <h2>สรุป {monthLabel(month)}</h2>
              {!locked && (
                <button type="button" className="primary" onClick={send} disabled={pending || !!busy}>
                  <Icon name="check-circle" />
                  ส่งแล้ว (ล็อกเดือน)
                </button>
              )}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 10, padding: "0 23px 20px" }}>
              <SummaryCard title="ใบกำกับภาษีขาย" value={sales ? `${sales.count} ใบ` : "…"} sub={sales ? `VAT ${formatMoney(sales.vat)}` : ""} href="/accounting/tax-invoices" />
              <SummaryCard title="50 ทวิ ที่ลูกค้าหัก" value={sales ? `${sales.whtFiles} ใบ` : "…"} sub={sales ? `ภาษีถูกหัก ${formatMoney(sales.wht)}${sources?.whtReceived.length ? ` · ได้รับของเดือนก่อน ${sources.whtReceived.length} ใบ` : ""}` : ""} href="/accounting/tax-invoices/wht" />
              <SummaryCard
                title="บิลซื้อ (เข้าภาษีซื้อ)"
                value={`${totals.inTaxCount} / ${totals.count} ใบ`}
                sub={`VAT ซื้อ ${formatMoney(totals.vat)}`}
                tone={totals.red ? "error" : totals.yellow ? "warn" : undefined}
                note={totals.red || totals.yellow ? `มีปัญหา ${totals.red} · ต้องตรวจ ${totals.yellow}` : undefined}
              />
              <SummaryCard
                title="เงินเดือน"
                value={!sources ? "…" : sources.payroll ? `${sources.payroll.items.length} คน` : "ไม่มีรอบ"}
                sub={sources?.payroll ? STATUS_LABEL[sources.payroll.status] : ""}
                tone={sources && (!sources.payroll || sources.payroll.status === "DRAFT") ? "warn" : undefined}
                href="/hr/payroll"
              />
              <SummaryCard title="50 ทวิ ที่บริษัทออก" value={sources ? `${sources.whtIssued.length} ใบ` : "…"} href="/hr/wht" />
              <SummaryCard title="เอกสารอื่นๆ" value={`${data.documents.length} รายการ`} />
            </div>
          </section>

          {/* บิลซื้อ */}
          <section
            className="panel"
            style={{ marginTop: 12, outline: dragOver ? "2px dashed var(--brand)" : undefined }}
            onDragOver={(e) => {
              if (locked) return;
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              if (!locked) upload(e.dataTransfer.files);
            }}
          >
            <div className="panel-head" style={{ flexWrap: "wrap", gap: 8 }}>
              <h2>บิลซื้อ / ใบกำกับภาษีซื้อ</h2>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <select value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} aria-label="กรอง">
                  <option value="all">ทั้งหมด ({bills.length})</option>
                  <option value="error">มีปัญหา ({totals.red})</option>
                  <option value="warn">ต้องตรวจ ({totals.yellow})</option>
                </select>
                {!locked && (
                  <>
                    <button type="button" className="secondary" onClick={() => setEditing("new")}>
                      <Icon name="plus" />
                      เพิ่มเอง
                    </button>
                    <button type="button" className="primary" onClick={() => fileRef.current?.click()} disabled={!!busy}>
                      <Icon name="upload" />
                      อัพบิล (รูป / PDF)
                    </button>
                    <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp,application/pdf" multiple hidden onChange={(e) => e.target.files && upload(e.target.files)} />
                  </>
                )}
              </div>
            </div>
            {!locked && <p className="muted" style={{ padding: "0 23px", marginTop: 0 }}>ลากไฟล์มาวางตรงนี้ได้ ทีละหลายไฟล์ หรือถ่ายรูปส่งเข้าไลน์เลขาก็ได้ ระบบจะอ่านบิลให้ แล้วเช็คว่าเป็นชื่อบริษัท VAT ถูก และไม่ซ้ำ</p>}
            {bills.length > 0 && (
              <p className="muted" style={{ padding: "0 23px" }}>
                เข้าภาษีซื้อ {totals.inTaxCount} ใบ · ก่อน VAT {formatMoney(totals.base)} · VAT {formatMoney(totals.vat)} · รวม {formatMoney(totals.total)}
              </p>
            )}
            {shownBills.length === 0 ? (
              <EmptyState>{bills.length ? "ไม่มีบิลในกลุ่มนี้" : "ยังไม่มีบิลซื้อในเดือนนี้"}</EmptyState>
            ) : (
              <div style={{ display: "grid" }}>
                {shownBills.map((b) => (
                  <BillRow key={b.id} bill={b} locked={locked} aiEnabled={data.aiEnabled} onEdit={() => setEditing(b)} onCancel={() => cancelBill(b)} onReread={() => reread(b)} onError={setError} />
                ))}
              </div>
            )}
          </section>

          {/* เอกสารอื่นๆ */}
          <section className="panel" style={{ marginTop: 12 }}>
            <div className="panel-head">
              <h2>เอกสารอื่นๆ</h2>
              {!locked && (
                <button type="button" className="secondary" onClick={() => setAddingDoc(true)}>
                  <Icon name="plus" />
                  เพิ่มเอกสาร
                </button>
              )}
            </div>
            {data.documents.length === 0 ? (
              <EmptyState>ยังไม่มีเอกสารอื่นๆ (เช่น Statement ธนาคาร ค่าน้ำไฟ สัญญา)</EmptyState>
            ) : (
              <div style={{ display: "grid" }}>
                {data.documents.map((d) => (
                  <div key={d.id} style={{ padding: "10px 23px", borderTop: "1px solid #f0f2f6", display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <span>
                      <span className="badge">{d.category}</span> <b>{d.title}</b>
                      {d.note && <span className="muted"> · {d.note}</span>}
                    </span>
                    <span>
                      {d.hasFile && (
                        <button type="button" className="text-button" onClick={() => openFile(monthlyAccountingApi.documentFilePath(d.id)).catch((e) => setError(errText(e)))}>
                          <Icon name="eye" />
                          ดูไฟล์
                        </button>
                      )}
                      {!locked && (
                        <button type="button" className="text-button danger" onClick={() => cancelDoc(d)}>
                          <Icon name="trash" />
                          ยกเลิก
                        </button>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {editing && (
        <BillDialog
          month={month}
          bill={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            toast.success("บันทึกแล้ว");
            await reload();
          }}
        />
      )}
      {addingDoc && (
        <DocumentDialog
          month={month}
          onClose={() => setAddingDoc(false)}
          onSaved={async () => {
            setAddingDoc(false);
            toast.success("เพิ่มเอกสารแล้ว");
            await reload();
          }}
        />
      )}
    </section>
  );
}

function SummaryCard({ title, value, sub, note, tone, href }: { title: string; value: string; sub?: string; note?: string; tone?: "error" | "warn"; href?: string }) {
  const border = tone === "error" ? "var(--danger)" : tone === "warn" ? "var(--warn)" : "var(--line)";
  const body = (
    <div style={{ border: `1px solid ${border}`, borderRadius: 10, padding: "12px 14px", height: "100%" }}>
      <div className="muted" style={{ fontSize: 13 }}>
        {title}
      </div>
      <div style={{ fontSize: 20, fontWeight: 700, margin: "2px 0" }}>{value}</div>
      {sub && <div className="muted" style={{ fontSize: 13 }}>{sub}</div>}
      {note && <div style={{ fontSize: 13, color: tone === "error" ? "var(--danger)" : "var(--warn)", fontWeight: 600 }}>{note}</div>}
    </div>
  );
  return href ? (
    <a href={href} style={{ color: "inherit", textDecoration: "none" }}>
      {body}
    </a>
  ) : (
    body
  );
}

const LEVEL_TEXT = { error: "มีปัญหา", warn: "ต้องตรวจ", ok: "เรียบร้อย" } as const;

function BillRow({
  bill: b,
  locked,
  aiEnabled,
  onEdit,
  onCancel,
  onReread,
  onError,
}: {
  bill: PurchaseBill;
  locked: boolean;
  aiEnabled: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onReread: () => void;
  onError: (m: string) => void;
}) {
  const reading = b.readStatus === "PENDING";
  return (
    <div style={{ padding: "10px 23px", borderTop: "1px solid #f0f2f6" }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <span>
          <b>{b.sellerName ?? (reading ? "กำลังอ่านบิล…" : b.originalName ?? "ยังไม่มีชื่อผู้ขาย")}</b>
          {b.billNo && <> · {b.billNo}</>}
          {b.billDate && <> · {isoToDisplayDate(b.billDate)}</>}
        </span>
        {reading ? (
          <span className="badge">
            <Icon name="loader" className="spin" size={14} /> กำลังอ่าน
          </span>
        ) : (
          <span className={b.checks.level === "ok" ? "badge done" : b.checks.level === "warn" ? "badge warn" : "badge alert"}>
            {LEVEL_TEXT[b.checks.level]}
            {b.checks.inPurchaseTax ? " · เข้าภาษีซื้อ" : ""}
          </span>
        )}
      </div>
      {!reading && (
        <div className="muted" style={{ fontSize: 13 }}>
          ก่อน VAT {money(b.baseAmount)} · VAT {money(b.vatAmount)} · รวม {money(b.totalAmount)}
          {b.buyerName && <> · ผู้ซื้อ {b.buyerName}</>}
          {b.source === "MANUAL" && <> · กรอกเอง</>}
          {b.source === "LINE" && <> · ส่งจากไลน์</>}
        </div>
      )}
      {b.checks.issues.filter((i) => i.code !== "reading").length > 0 && (
        <ul style={{ margin: "4px 0", paddingLeft: 18, fontSize: 13 }}>
          {b.checks.issues
            .filter((i) => i.code !== "reading")
            .map((i) => (
              <li key={i.code} style={{ color: i.level === "error" ? "var(--danger)" : i.level === "warn" ? "var(--warn)" : undefined }}>
                {i.text}
              </li>
            ))}
        </ul>
      )}
      {b.note && <div className="muted" style={{ fontSize: 13 }}>หมายเหตุ: {b.note}</div>}
      <div>
        {b.hasFile && (
          <button type="button" className="text-button" onClick={() => openFile(monthlyAccountingApi.billFilePath(b.id)).catch((e) => onError(errText(e)))}>
            <Icon name="eye" />
            ดูไฟล์
          </button>
        )}
        {!locked && (
          <>
            <button type="button" className="text-button" onClick={onEdit} disabled={reading}>
              <Icon name="pencil" />
              แก้
            </button>
            {aiEnabled && b.hasFile && !reading && (
              <button type="button" className="text-button" onClick={onReread}>
                <Icon name="refresh" />
                AI อ่านใหม่
              </button>
            )}
            <button type="button" className="text-button danger" onClick={onCancel}>
              <Icon name="trash" />
              ยกเลิก
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// ---------- กรอก / แก้บิล ----------

type FormState = Record<PurchaseBillField, string> & { note: string; month: string };

function toForm(b: PurchaseBill | null, month: string): FormState {
  const f = {} as FormState;
  for (const k of PURCHASE_BILL_FIELDS) {
    const v = b?.[k];
    f[k] = v === null || v === undefined ? "" : k === "billDate" ? isoToDisplayDate(String(v)) : String(v);
  }
  f.note = b?.note ?? "";
  f.month = b?.month ?? month;
  return f;
}

function BillDialog({ month, bill, onClose, onSaved }: { month: string; bill: PurchaseBill | null; onClose: () => void; onSaved: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [form, setForm] = useState<FormState>(() => toForm(bill, month));
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<{ url: string; pdf: boolean } | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  // แสดงไฟล์บิลข้างฟอร์ม ให้กรอก/ตรวจโดยไม่ต้องสลับหน้าต่าง
  useEffect(() => {
    let url = "";
    let cancelled = false;
    (async () => {
      let blob: Blob | null = file;
      if (!blob && bill?.hasFile) blob = await fetchAuthedBlob(monthlyAccountingApi.billFilePath(bill.id)).catch(() => null);
      if (!blob || cancelled) return;
      url = URL.createObjectURL(blob);
      setPreview({ url, pdf: blob.type.includes("pdf") });
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [bill, file]);

  const set = (k: keyof FormState, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const base = Number(form.baseAmount.replace(/,/g, ""));

  async function save() {
    setError("");
    const dateIso = form.billDate ? displayDateToIso(form.billDate.replace(/\D/g, "")) : "";
    if (form.billDate && !dateIso) return setError("วันที่บิลไม่ถูกต้อง (วว/ดด/ปปปป)");
    const input: Record<string, string | number | null> = {};
    for (const k of PURCHASE_BILL_FIELDS) {
      const raw = form[k].trim();
      if (k === "billDate") input[k] = dateIso || null;
      else if (k === "baseAmount" || k === "vatAmount" || k === "totalAmount") {
        if (raw && !Number.isFinite(Number(raw.replace(/,/g, "")))) return setError(`${PURCHASE_FIELD_LABEL[k]}ต้องเป็นตัวเลข`);
        input[k] = raw ? Number(raw.replace(/,/g, "")) : null;
      } else input[k] = raw || null;
    }
    setSaving(true);
    try {
      if (bill) {
        // ส่งเฉพาะช่องที่เปลี่ยน - backend จดว่าช่องไหนแก้มือ (AI อ่านซ้ำไม่ทับ)
        const before = toForm(bill, month);
        const changed: Record<string, string | number | null> = {};
        for (const k of PURCHASE_BILL_FIELDS) if (form[k].trim() !== before[k].trim()) changed[k] = input[k];
        await monthlyAccountingApi.updateBill(bill.id, {
          ...changed,
          ...(form.note.trim() !== (bill.note ?? "") ? { note: form.note.trim() || null } : {}),
          ...(form.month !== bill.month ? { month: form.month } : {}),
          expectedUpdatedAt: bill.updatedAt,
        });
      } else {
        const filled = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null));
        await monthlyAccountingApi.createBill(form.month, { ...filled, note: form.note.trim() || null }, file ? await prepareFile(file) : null);
      }
      onSaved();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409 ? `${e.message}` : errText(e));
    } finally {
      setSaving(false);
    }
  }

  const field = (k: PurchaseBillField, opts: { req?: boolean; inputMode?: "decimal" | "numeric"; hint?: string } = {}) => (
    <label className="field">
      {PURCHASE_FIELD_LABEL[k]} {opts.req && <Req />}
      {bill?.manualFields.includes(k) && <span className="badge" style={{ marginLeft: 6 }}>แก้มือ</span>}
      <input value={form[k]} inputMode={opts.inputMode} onChange={(e) => set(k, e.target.value)} />
      {opts.hint && <span className="muted" style={{ fontSize: 12 }}>{opts.hint}</span>}
    </label>
  );

  return (
    <dialog ref={ref} onClose={onClose} style={{ width: "min(1100px, 96vw)", maxHeight: "94vh", overflow: "auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h2 style={{ margin: 0 }}>{bill ? "แก้บิลซื้อ" : "เพิ่มบิลซื้อเอง"}</h2>
        <button type="button" className="close" aria-label="ปิด" onClick={() => ref.current?.close()}>
          <Icon name="x" />
        </button>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: preview ? "minmax(0, 1fr) minmax(0, 1fr)" : "1fr", gap: 16, marginTop: 12 }}>
        {preview && (
          <div style={{ border: "1px solid var(--line)", borderRadius: 8, overflow: "auto", maxHeight: "72vh", background: "#f7f8fa" }}>
            {preview.pdf ? <iframe src={preview.url} title="ไฟล์บิล" style={{ width: "100%", height: "70vh", border: 0 }} /> : <img src={preview.url} alt="รูปบิล" style={{ width: "100%", display: "block" }} />}
          </div>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 12px", alignContent: "start" }}>
          <div style={{ gridColumn: "1 / -1" }}>{field("sellerName", { req: true })}</div>
          {field("sellerTaxId", { inputMode: "numeric", req: true })}
          {field("sellerBranch", { hint: "ว่าง = สำนักงานใหญ่" })}
          {field("billNo", { req: true })}
          <label className="field">
            {PURCHASE_FIELD_LABEL.billDate} <Req />
            {bill?.manualFields.includes("billDate") && <span className="badge" style={{ marginLeft: 6 }}>แก้มือ</span>}
            <DateInput value={form.billDate} onChange={(v) => set("billDate", formatDateDigitsCe(v.replace(/\D/g, "")))} placeholder="วว/ดด/ปปปป" />
          </label>
          {field("baseAmount", { inputMode: "decimal", req: true })}
          {field("vatAmount", { inputMode: "decimal", hint: Number.isFinite(base) && base > 0 ? `7% = ${(base * 0.07).toFixed(2)}` : "ไม่มี VAT ใส่ 0" })}
          {field("totalAmount", { inputMode: "decimal", req: true })}
          <div />
          {field("buyerName", { hint: "ต้องเป็นชื่อบริษัท" })}
          {field("buyerTaxId", { inputMode: "numeric" })}
          <label className="field" style={{ gridColumn: "1 / -1" }}>
            หมายเหตุ
            <input value={form.note} onChange={(e) => set("note", e.target.value)} />
          </label>
          {bill && (
            <label className="field">
              ส่งในเดือน
              <input type="month" value={form.month} onChange={(e) => e.target.value && set("month", e.target.value)} />
            </label>
          )}
          {!bill && (
            <label className="field">
              แนบไฟล์ (ไม่บังคับ)
              <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </label>
          )}
        </div>
      </div>
      <Notice tone="error">{error}</Notice>
      <div className="dialog-actions">
        <button type="button" className="secondary" onClick={() => ref.current?.close()}>
          ยกเลิก
        </button>
        <button type="button" className="primary" onClick={save} disabled={saving}>
          {saving ? "กำลังบันทึก…" : "บันทึก"}
        </button>
      </div>
    </dialog>
  );
}

function DocumentDialog({ month, onClose, onSaved }: { month: string; onClose: () => void; onSaved: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [category, setCategory] = useState("");
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  async function save() {
    if (!category.trim()) return setError("กรุณาใส่หมวด");
    if (!file && !note.trim()) return setError("แนบไฟล์ หรือเขียนหมายเหตุ (เช่น ส่งต้นฉบับทางไปรษณีย์)");
    setSaving(true);
    setError("");
    try {
      await monthlyAccountingApi.createDocument(month, { category: category.trim(), title: title.trim(), note: note.trim() }, file ? await prepareFile(file) : null);
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog ref={ref} onClose={onClose} style={{ width: "min(560px, 94vw)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h2 style={{ margin: 0 }}>เพิ่มเอกสารอื่นๆ</h2>
        <button type="button" className="close" aria-label="ปิด" onClick={() => ref.current?.close()}>
          <Icon name="x" />
        </button>
      </div>
      <label className="field">
        หมวด <Req />
        <input list="accounting-doc-categories" value={category} onChange={(e) => setCategory(e.target.value)} />
        <datalist id="accounting-doc-categories">
          {DOCUMENT_CATEGORY_SUGGESTIONS.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </label>
      <label className="field">
        ชื่อเอกสาร
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="ว่าง = ใช้ชื่อไฟล์" />
      </label>
      <label className="field">
        หมายเหตุ
        <input value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <label className="field">
        ไฟล์ (รูป / PDF)
        <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </label>
      <Notice tone="error">{error}</Notice>
      <div className="dialog-actions">
        <button type="button" className="secondary" onClick={() => ref.current?.close()}>
          ยกเลิก
        </button>
        <button type="button" className="primary" onClick={save} disabled={saving}>
          {saving ? "กำลังบันทึก…" : "บันทึก"}
        </button>
      </div>
    </dialog>
  );
}
