"use client";

// ป๊อปอัพเลือก "หลังแจ้งย้าย" (ผู้ใช้ 2026-12-04): บันทึกแจ้งย้ายเสร็จแล้วถามทันทีว่าคันนี้ ส่งซับจด (จดต่อ) หรือ ลูกค้าจดเอง (จบที่แจ้งย้าย)
// - mode "choose": หลังกดบันทึก (ทีละคัน / บันทึกทั้งหมด) เลือกทีละคันหรือกดทั้งหมดทีเดียว · "เลือกทีหลัง" = รถไปรอในแท็บ 2
// - mode "edit": ปุ่ม แก้ ในตารางที่ดำเนินการแล้ว เปลี่ยนการเลือก / วันที่ส่งคืน / กลับไปรอเลือก (เหตุผลบังคับ)
// กติกาฝั่ง backend: backend/src/vehicles/after-transfer.service.ts (choose / change)
import { useEffect, useRef, useState } from "react";
import { DateInput } from "@/components/DateInput";
import { Icon } from "@/components/Icon";
import { Notice, Req } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { displayDateToIso, formatDateDigitsCe, isoToDisplayDate, todayIso } from "@/lib/date";
import { toast } from "@/lib/toast";

type Decision = "CONTINUE" | "RETURN";
type Choice = Decision | "LATER";

export interface AfterTransferChoiceVehicle {
  id: string;
  chassis: string;
  customerName: string;
  registrationProvince: string | null;
  viaSupplier?: boolean;
  transferCompletedDate: string | null;
  afterTransfer?: Decision | null;
  returnedToCustomerDate?: string | null;
  returnedToCustomerNote?: string | null;
}

// ป้ายของทางเลือก "จดต่อ" ตามจังหวัด: จังหวัดอื่น = ส่งซับจด, สมุทรปราการ = ตรวจรถที่ออฟฟิศแล้วจดต่อ
export const continueLabel = (v: { viaSupplier?: boolean }) => (v.viaSupplier ? "ส่งซับจด" : "จดต่อ (ตรวจรถ)");
export const RETURN_LABEL = "ลูกค้าจดเอง / จบที่แจ้งย้าย";

export function AfterTransferChoiceDialog({
  mode,
  vehicles,
  onClose,
  onSaved,
}: {
  mode: "choose" | "edit";
  vehicles: AfterTransferChoiceVehicle[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const first = vehicles[0];
  const [choices, setChoices] = useState<Record<string, Choice>>(() =>
    Object.fromEntries(vehicles.map((v) => [v.id, mode === "edit" ? (v.afterTransfer ?? "LATER") : "LATER"])),
  );
  const [dateText, setDateText] = useState(() => isoToDisplayDate(mode === "edit" && first?.returnedToCustomerDate ? first.returnedToCustomerDate : todayIso()));
  const [note, setNote] = useState(mode === "edit" ? (first?.returnedToCustomerNote ?? "") : "");
  const [remark, setRemark] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const d = dialogRef.current;
    if (d && !d.open) d.showModal();
  }, []);

  const anyReturn = Object.values(choices).includes("RETURN");
  const setAll = (c: Choice) => setChoices(Object.fromEntries(vehicles.map((v) => [v.id, c])));

  async function save() {
    setError("");
    const date = anyReturn ? displayDateToIso(dateText.replace(/\D/g, "")) : "";
    if (anyReturn && !date) return setError("วันที่ส่งคืนไม่ถูกต้อง (วว/ดด/ปปปป)");
    if (anyReturn && date > todayIso()) return setError("วันที่ส่งคืนต้องไม่เกินวันนี้");
    setSaving(true);
    try {
      if (mode === "edit") {
        if (!remark.trim()) {
          setSaving(false);
          return setError("กรุณาระบุเหตุผลที่แก้");
        }
        const c = choices[first.id];
        await api.changeAfterTransfer(first.id, {
          decision: c === "LATER" ? null : c,
          date: c === "RETURN" ? date : undefined,
          note: c === "RETURN" ? note.trim() || undefined : undefined,
          remark: remark.trim(),
        });
        toast.success(`แก้การเลือกของ ${first.chassis} แล้ว`);
      } else {
        const ids = (c: Decision) => vehicles.filter((v) => choices[v.id] === c).map((v) => v.id);
        const cont = ids("CONTINUE");
        const ret = ids("RETURN");
        if (cont.length) await api.chooseAfterTransfer({ vehicleIds: cont, decision: "CONTINUE" });
        if (ret.length) await api.chooseAfterTransfer({ vehicleIds: ret, decision: "RETURN", date, note: note.trim() || undefined });
        const later = vehicles.length - cont.length - ret.length;
        const parts = [cont.length ? `จดต่อ ${cont.length} คัน` : "", ret.length ? `ลูกค้าจดเอง ${ret.length} คัน (ออกใบส่งงานที่หน้า Delivery)` : "", later ? `เลือกทีหลัง ${later} คัน` : ""];
        if (cont.length || ret.length) toast.success(parts.filter(Boolean).join(" · "));
      }
      dialogRef.current?.close();
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "บันทึกไม่สำเร็จ");
      setSaving(false);
    }
  }

  return (
    <dialog ref={dialogRef} onClose={onClose} style={{ maxWidth: 760, width: "calc(100% - 32px)" }}>
      <button type="button" className="close" aria-label="ปิด" onClick={() => dialogRef.current?.close()}>
        <Icon name="x" />
      </button>
      <h2>{mode === "edit" ? "แก้การเลือกหลังแจ้งย้าย" : "แจ้งย้ายเสร็จแล้ว - คันนี้จะไปต่อทางไหน?"}</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        <b>{vehicles.some((v) => v.viaSupplier) ? "ส่งซับจด" : "จดต่อ"}</b> = เดินขั้นต่อไปตามปกติ · <b>{RETURN_LABEL}</b> = ไม่ตรวจ ไม่ยื่น ออกใบส่งงานคืนเอกสารที่หน้า Delivery
        แล้ววางบิลค่าแจ้งย้าย
        {mode === "choose" && " · ยังไม่รู้ = เลือกทีหลัง (รถไปรอในแท็บ 2)"}
      </p>

      {mode === "choose" && vehicles.length > 1 && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", margin: "8px 0" }}>
          <span className="muted" style={{ alignSelf: "center" }}>
            ทั้งหมด:
          </span>
          <button type="button" className="secondary" onClick={() => setAll("CONTINUE")}>
            จดต่อทุกคัน
          </button>
          <button type="button" className="secondary" onClick={() => setAll("RETURN")}>
            ลูกค้าจดเองทุกคัน
          </button>
        </div>
      )}

      <div style={{ overflowX: "auto" }}>
        <table className="inspect-table">
          <thead>
            <tr>
              <th>เลขตัวถัง</th>
              <th>จังหวัดที่จด</th>
              <th>เลือก</th>
            </tr>
          </thead>
          <tbody>
            {vehicles.map((v) => {
              const options: Array<[Choice, string]> = [
                ["CONTINUE", continueLabel(v)],
                ["RETURN", RETURN_LABEL],
                ["LATER", mode === "edit" ? "กลับไปรอเลือก" : "เลือกทีหลัง"],
              ];
              return (
                <tr key={v.id}>
                  <td>
                    {v.chassis}
                    <div className="muted">{v.customerName}</div>
                  </td>
                  <td>{v.registrationProvince ?? "—"}</td>
                  <td>
                    <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                      {options.map(([value, label]) => (
                        <label key={value} style={{ display: "flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
                          <input
                            type="radio"
                            name={`after-transfer-${v.id}`}
                            checked={choices[v.id] === value}
                            onChange={() => setChoices((prev) => ({ ...prev, [v.id]: value }))}
                          />
                          {label}
                        </label>
                      ))}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {anyReturn && (
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginTop: 12 }}>
          <label className="field" style={{ margin: 0 }}>
            วันที่ส่งคืนลูกค้า <Req />
            <DateInput
              value={dateText}
              onChange={(value) => setDateText(formatDateDigitsCe(value.replace(/\D/g, "").slice(0, 8)))}
              style={{ width: 130 }}
              aria-label="วันที่ส่งคืนลูกค้า"
            />
          </label>
          <label className="field" style={{ margin: 0, flex: "1 1 240px" }}>
            หมายเหตุ
            <input type="text" maxLength={300} value={note} placeholder="เช่น งานแจ้งย้ายอย่างเดียว / ลูกค้าไปจดเอง" onChange={(e) => setNote(e.target.value)} />
          </label>
        </div>
      )}

      {mode === "edit" && (
        <label className="field" style={{ marginTop: 12 }}>
          เหตุผลที่แก้ <Req />
          <textarea maxLength={500} value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="เช่น เลือกผิดคัน / ลูกค้าเปลี่ยนใจ" />
        </label>
      )}

      {error && (
        <div style={{ marginTop: 12 }}>
          <Notice tone="error">{error}</Notice>
        </div>
      )}
      <div className="form-actions" style={{ marginTop: 16 }}>
        <button type="button" className="secondary" disabled={saving} onClick={() => dialogRef.current?.close()}>
          {mode === "edit" ? "ยกเลิก" : "เลือกทีหลัง"}
        </button>
        <button type="button" className="primary" disabled={saving || (mode === "edit" && !remark.trim())} onClick={() => void save()}>
          {saving ? "กำลังบันทึก…" : "บันทึก"}
        </button>
      </div>
    </dialog>
  );
}
