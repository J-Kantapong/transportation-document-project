"use client";

// หน้าแจ้งย้าย/ตัดบัญชี แท็บ "แจ้งย้ายแล้ว รอเลือก" (ผู้ใช้ 2026-12-02 แบบ ก แล้วย้ายจากหน้าตรวจรถมาหน้าแจ้งย้ายวันเดียวกัน): รถแจ้งย้ายทุกคันที่ทำขั้น 2 เสร็จต้องเลือกก่อนเดินต่อ
// - จดต่อ: เข้าคิวตรวจรถ (สมุทรปราการ) หรือคิวส่งซับที่หน้ายื่นเอกสาร (จังหวัดอื่น) ตามเดิม
// - ส่งคืนลูกค้าจดเอง: ข้ามขั้น 3-7 -> หน้า Delivery ออกใบส่งงาน DL -> วางบิล (ใบเสร็จแจ้งย้าย + ค่าแจ้งย้ายของลูกค้า)
// กติกาอยู่ที่ backend/src/vehicles/after-transfer.ts · สิทธิ์เลือก/ย้อน = สิทธิ์เดียวกับหน้าแจ้งย้าย (canEditTransferNotice: ADMIN / STAFF_ENTRY / STAFF_MOTO เฉพาะมอเตอร์ไซค์)
import { useEffect, useMemo, useState } from "react";
import { PageTabs } from "@/components/PageTabs";
import { DateInput } from "@/components/DateInput";
import { Icon } from "@/components/Icon";
import { EmptyState, LoadingState, Notice, PageHeader, Req } from "@/components/ui";
import { api, ApiError, type AfterTransferVehicle } from "@/lib/api";
import { canEditTransferNotice, getCachedUser, type UserRole } from "@/lib/auth";
import { displayDateToIso, formatDateDigitsCe, isoToDisplayDate, todayIso } from "@/lib/date";
import { confirmDialog, promptDialog } from "@/lib/confirm-dialog";
import { toast } from "@/lib/toast";
import { formatMoney } from "@/lib/invoice";

export const TRANSFER_NOTICE_HREF = "/registration/new-vehicle/transfer-notice";
export const AFTER_TRANSFER_HREF = `${TRANSFER_NOTICE_HREF}/after-transfer`;

// แท็บของหน้าแจ้งย้าย/ตัดบัญชี (ใช้ทั้งหน้าหลักและแท็บรอเลือก) - count = จำนวนรอเลือก (null = ยังไม่รู้)
export function transferNoticeTabs(active: "notice" | "after", count?: number | null) {
  return [
    { href: TRANSFER_NOTICE_HREF, label: "1. แจ้งย้าย/ตัดบัญชี", selected: active === "notice" },
    { href: AFTER_TRANSFER_HREF, label: `2. แจ้งย้ายแล้ว รอเลือก${count ? ` (${count})` : ""}`, selected: active === "after" },
  ];
}

const dmy = (iso: string | null) => (iso ? isoToDisplayDate(iso) : "—");

function receiptText(v: AfterTransferVehicle): string {
  if (v.transferBillCost !== null) return `${formatMoney(v.transferBillCost)} บาท`;
  if (v.transferReceiptWaivedReason) return `ข้ามใบเสร็จ (${v.transferReceiptWaivedReason})`;
  return "ไม่มีใบเสร็จ";
}

export function AfterTransferPage() {
  const [pending, setPending] = useState<AfterTransferVehicle[]>([]);
  const [returned, setReturned] = useState<AfterTransferVehicle[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [roles, setRoles] = useState<UserRole[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [returnForm, setReturnForm] = useState<{ dateText: string; note: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try {
      const data = await api.listAfterTransfer();
      setPending(data.pending);
      setReturned(data.returned);
      // คันที่ติ๊กไว้แต่หายจากคิวแล้ว (คนอื่นเลือกไปก่อน) ไม่ต้องติ๊กค้าง
      setSelected((prev) => new Set(data.pending.filter((v) => prev.has(v.id)).map((v) => v.id)));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "โหลดรายการไม่สำเร็จ");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    // localStorage อ่านได้เฉพาะฝั่ง browser จึงตั้งค่าใน effect (แบบเดียวกับหน้าตรวจรถ)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRoles(getCachedUser()?.roles ?? []);
    void load();
    // คิวโหลดใหม่เมื่อกลับมาที่หน้า (กติกากลาง: queue pages reload on focus)
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // แก้ได้เฉพาะคันที่สิทธิ์ถึง (STAFF_MOTO = มอเตอร์ไซค์) - backend บังคับเหมือนกัน
  const canEditVehicle = (v: AfterTransferVehicle) => canEditTransferNotice(roles, v.body);
  const editable = pending.filter(canEditVehicle);
  const canEdit = editable.length > 0;
  const canUndo = returned.some(canEditVehicle);
  const picked = useMemo(() => pending.filter((v) => selected.has(v.id)), [pending, selected]);
  const allSelected = editable.length > 0 && picked.length === editable.length;

  function toggle(id: string, on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function run(action: () => Promise<unknown>, done: string) {
    setSaving(true);
    setActionError("");
    try {
      await action();
      toast.success(done);
      setReturnForm(null);
      setSelected(new Set());
      await load();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "บันทึกไม่สำเร็จ");
      if (err instanceof ApiError && err.status === 409) await load();
    } finally {
      setSaving(false);
    }
  }

  async function handleContinue() {
    if (!picked.length) return;
    const supplier = picked.filter((v) => v.viaSupplier).length;
    const office = picked.length - supplier;
    const where = [office ? `${office} คันเข้าคิวตรวจรถ` : "", supplier ? `${supplier} คันเข้าคิวส่งซับที่หน้ายื่นเอกสาร` : ""].filter(Boolean).join(", ");
    if (!(await confirmDialog(`จดต่อ ${picked.length} คัน (${where})?`, { confirmLabel: "จดต่อ" }))) return;
    await run(() => api.chooseAfterTransfer({ vehicleIds: picked.map((v) => v.id), decision: "CONTINUE" }), `จดต่อ ${picked.length} คันแล้ว`);
  }

  async function handleReturn() {
    if (!returnForm || !picked.length) return;
    const date = displayDateToIso(returnForm.dateText.replace(/\D/g, ""));
    if (!date) {
      setActionError("วันที่ส่งคืนไม่ถูกต้อง (วว/ดด/ปปปป)");
      return;
    }
    await run(
      () => api.chooseAfterTransfer({ vehicleIds: picked.map((v) => v.id), decision: "RETURN", date, note: returnForm.note.trim() || undefined }),
      `ส่งคืนลูกค้า ${picked.length} คันแล้ว - ออกใบส่งงานที่หน้า Delivery`,
    );
  }

  async function handleUndo(v: AfterTransferVehicle) {
    const remark = await promptDialog(`ย้อนการเลือกของ ${v.chassis} (กลับไปรอเลือก) - เหตุผล`, { confirmLabel: "ย้อน" });
    if (remark === null) return;
    if (!remark.trim()) {
      setActionError("กรุณาระบุเหตุผลที่ย้อนการเลือก");
      return;
    }
    await run(() => api.undoAfterTransfer(v.id, remark.trim()), `ย้อนการเลือกของ ${v.chassis} แล้ว`);
  }

  return (
    <section className="content">
      <PageHeader back={{ href: "/registration/new-vehicle", label: "จดทะเบียนรถใหม่" }} title="แจ้งย้าย/ตัดบัญชี" titleFocus />
      <PageTabs label="ขั้นตอนแจ้งย้าย" tabs={transferNoticeTabs("after", loading ? null : pending.length)} />

      <Notice tone="info">
        รถแจ้งย้ายทุกคันต้องเลือกก่อนไปต่อ: <b>จดต่อ</b> = ตรวจรถ (สมุทรปราการ) หรือส่งซับ (จังหวัดอื่น) ·{" "}
        <b>ส่งคืนลูกค้าจดเอง</b> = ไม่ตรวจ ไม่ยื่น ออกใบส่งงานคืนเอกสารที่หน้า Delivery แล้ววางบิลค่าแจ้งย้าย
      </Notice>

      <div className="panel" style={{ marginTop: 16, marginBottom: 24 }}>
        <h2 style={{ marginTop: 0 }}>แจ้งย้ายแล้ว รอเลือก {pending.length ? `(${pending.length} คัน)` : ""}</h2>
        {loading ? (
          <LoadingState />
        ) : error ? (
          <Notice tone="error">{error}</Notice>
        ) : pending.length === 0 ? (
          <EmptyState>ไม่มีรถรอเลือก</EmptyState>
        ) : (
          <>
            <div style={{ overflowX: "auto" }}>
              <table className="inspect-table">
                <thead>
                  <tr>
                    {canEdit && (
                      <th style={{ width: 32 }}>
                        <input
                          type="checkbox"
                          aria-label="เลือกทั้งหมด"
                          checked={allSelected}
                          onChange={(e) => setSelected(e.target.checked ? new Set(editable.map((v) => v.id)) : new Set())}
                        />
                      </th>
                    )}
                    <th>เลขตัวถัง</th>
                    <th>ลูกค้า</th>
                    <th>จังหวัดที่จด</th>
                    <th>แจ้งย้ายเสร็จ</th>
                    <th>ใบเสร็จแจ้งย้าย</th>
                    <th>ถ้าจดต่อ</th>
                  </tr>
                </thead>
                <tbody>
                  {pending.map((v) => (
                    <tr key={v.id}>
                      {canEdit && (
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`เลือก ${v.chassis}`}
                            disabled={!canEditVehicle(v)}
                            checked={selected.has(v.id)}
                            onChange={(e) => toggle(v.id, e.target.checked)}
                          />
                        </td>
                      )}
                      <td>
                        {v.chassis}
                        <div className="muted">
                          {v.brandName}
                          {v.body ? ` · ${v.body}` : ""}
                        </div>
                      </td>
                      <td>{v.customerName}</td>
                      <td>{v.registrationProvince ?? "—"}</td>
                      <td>{dmy(v.transferCompletedDate)}</td>
                      <td>{v.transferBillCost === null ? <span className="badge warn">{receiptText(v)}</span> : receiptText(v)}</td>
                      <td className="muted">{v.viaSupplier ? "ส่งซับ" : "ตรวจรถที่ออฟฟิศ"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {canEdit && returnForm && (
              <div className="panel" style={{ marginTop: 12, background: "var(--surface-2, #f6f8fb)" }}>
                <b>ส่งคืนลูกค้าจดเอง {picked.length} คัน</b>
                <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginTop: 8 }}>
                  <label className="field">
                    วันที่ส่งคืน <Req />
                    <DateInput
                      value={returnForm.dateText}
                      onChange={(value) => setReturnForm({ ...returnForm, dateText: formatDateDigitsCe(value.replace(/\D/g, "").slice(0, 8)) })}
                      style={{ width: 110 }}
                      aria-label="วันที่ส่งคืน"
                    />
                  </label>
                  <label className="field" style={{ flex: "1 1 240px" }}>
                    หมายเหตุ
                    <input
                      type="text"
                      maxLength={300}
                      value={returnForm.note}
                      placeholder="เช่น ลูกค้าไปจดที่ขนส่งเอง"
                      onChange={(e) => setReturnForm({ ...returnForm, note: e.target.value })}
                    />
                  </label>
                </div>
              </div>
            )}

            {canEdit && (
              <div className="form-actions" style={{ marginTop: 12 }}>
                <span className="form-actions-note">{picked.length ? `เลือก ${picked.length} คัน` : "ติ๊กรถที่จะเลือก"}</span>
                {returnForm ? (
                  <>
                    <button type="button" className="secondary" disabled={saving} onClick={() => setReturnForm(null)}>
                      ยกเลิก
                    </button>
                    <button type="button" className="primary" disabled={saving || !picked.length} onClick={() => void handleReturn()}>
                      ยืนยันส่งคืนลูกค้า
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="secondary"
                      disabled={saving || !picked.length}
                      onClick={() => setReturnForm({ dateText: isoToDisplayDate(todayIso()), note: "" })}
                    >
                      ส่งคืนลูกค้าจดเอง
                    </button>
                    <button type="button" className="primary" disabled={saving || !picked.length} onClick={() => void handleContinue()}>
                      จดต่อ <Icon name="arrow-right" />
                    </button>
                  </>
                )}
              </div>
            )}
          </>
        )}
        {actionError && (
          <div style={{ marginTop: 12 }}>
            <Notice tone="error">{actionError}</Notice>
          </div>
        )}
      </div>

      {returned.length > 0 && (
        <div className="panel" style={{ marginBottom: 24 }}>
          <h2 style={{ marginTop: 0 }}>ส่งคืนลูกค้าแล้ว รอออกใบส่งงาน ({returned.length} คัน)</h2>
          <p className="muted" style={{ marginTop: 0 }}>
            ออกใบส่งงานที่หน้า <a href="/delivery">Delivery</a> แล้วรถจะไปรอวางบิลเอง
          </p>
          <div style={{ overflowX: "auto" }}>
            <table className="inspect-table">
              <thead>
                <tr>
                  <th>เลขตัวถัง</th>
                  <th>ลูกค้า</th>
                  <th>จังหวัดที่จด</th>
                  <th>วันที่ส่งคืน</th>
                  <th>หมายเหตุ</th>
                  <th>ใบเสร็จแจ้งย้าย</th>
                  {canUndo && <th />}
                </tr>
              </thead>
              <tbody>
                {returned.map((v) => (
                  <tr key={v.id}>
                    <td>
                      {v.chassis}
                      <div className="muted">{v.brandName}</div>
                    </td>
                    <td>{v.customerName}</td>
                    <td>{v.registrationProvince ?? "—"}</td>
                    <td>{dmy(v.returnedToCustomerDate)}</td>
                    <td>{v.returnedToCustomerNote || "—"}</td>
                    <td>{receiptText(v)}</td>
                    {canUndo && (
                      <td>
                        <button type="button" className="text-button" disabled={saving || !canEditVehicle(v)} onClick={() => void handleUndo(v)}>
                          ย้อน
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
