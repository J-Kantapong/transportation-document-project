"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { api, ApiError, type TransferNoticeVehicle } from "@/lib/api";
import { canEditTransferNotice, getCachedUser, type UserRole } from "@/lib/auth";
import { displayDateToIso, formatDateDigitsCe, isoToDisplayDate, todayIso } from "@/lib/date";
import { DateInput } from "@/components/DateInput";
import { Icon } from "@/components/Icon";
import { LoadingState, Notice, PageHeader, Req } from "@/components/ui";
import { toast } from "@/lib/toast";
import { confirmDates } from "@/lib/date-check";
import { SupplierRouteHint } from "@/components/SupplierRouteHint";
import { TransferReceiptAttachButton, TransferReceiptCell } from "@/components/TransferNoticeReceipts";
import { PageTabs } from "@/components/PageTabs";
import { transferNoticeTabs } from "@/components/AfterTransferPage";
import { AfterTransferChoiceDialog, continueLabel, type AfterTransferChoiceVehicle } from "@/components/AfterTransferChoiceDialog";

// ต้องถามหลังบันทึก = งานแจ้งย้ายที่เพิ่งติ๊กดำเนินการแล้ว (ผู้ใช้ 2026-12-04)
const asksAfterTransfer = (v: TransferNoticeVehicle, done: boolean) => done && !!v.needsAfterTransferChoice && !v.transferDone;

// ข้อความช่อง "หลังแจ้งย้าย" ของตารางที่ดำเนินการแล้ว
function afterTransferText(v: TransferNoticeVehicle): string {
  if (v.afterTransfer === "CONTINUE") return continueLabel(v);
  if (v.afterTransfer === "RETURN") {
    const day = v.returnedToCustomerDate ? ` ${isoToDisplayDate(v.returnedToCustomerDate)}` : "";
    return `ลูกค้าจดเอง${day}${v.delivered ? " · ส่งงานแล้ว" : ""}`;
  }
  return "รอเลือก";
}

// แก้การเลือกได้: จดต่อ = ก่อนส่งตรวจ / ยื่น / ส่งซับ · ลูกค้าจดเอง = ก่อนออกใบส่งงาน (backend บังคับเหมือนกัน)
const afterTransferEditable = (v: TransferNoticeVehicle) =>
  v.afterTransfer === "CONTINUE" ? !v.submitted && !v.inspectionSentDate : v.afterTransfer === "RETURN" ? !v.delivered : !v.submitted && !v.inspectionSentDate;

// งานแจ้งย้าย (จดต่างจังหวัด) ต้องแนบใบเสร็จแจ้งย้ายก่อนติ๊กดำเนินการแล้ว (ผู้ใช้ 2026-10-08) - backend บังคับเหมือนกัน
const receiptMissing = (v: TransferNoticeVehicle) => !!v.receiptRequired && !v.transferReceipt;
// แนบใบเสร็จ / บันทึกยอดได้: ยังไม่มีใบ หรือข้ามใบเสร็จไว้แต่จะเก็บเงินลูกค้า (ผู้ใช้ 2026-12-10)
const canAddReceipt = (v: TransferNoticeVehicle) =>
  !v.transferReceipt && (!!v.receiptRequired || (v.status === "แจ้งย้าย" && !!v.transferReceiptWaivedReason));

interface RowState {
  done: boolean;
  completedDateText: string;
  costText: string;
  // ข้ามใบเสร็จแจ้งย้าย (ผู้ใช้ 2026-10-19): ติ๊กแล้วต้องระบุเหตุผล - backend บังคับเหมือนกัน
  waive: boolean;
  waiveReason: string;
  saving: boolean;
  message: { text: string; error?: boolean };
}

// งานแจ้งย้ายที่ยังไม่มีใบเสร็จ: ดำเนินการแล้วได้เมื่อติ๊กข้ามพร้อมเหตุผลเท่านั้น (คืนข้อความ error ถ้ายังไม่ครบ)
function waiveProblem(v: TransferNoticeVehicle, row: RowState): string | null {
  if (!row.done || !receiptMissing(v)) return null;
  if (!row.waive) return "งานแจ้งย้ายต้องแนบใบเสร็จ หรือติ๊กข้ามใบเสร็จพร้อมเหตุผล";
  if (!row.waiveReason.trim()) return "กรุณาระบุเหตุผลที่ข้ามใบเสร็จแจ้งย้าย";
  return null;
}

function toRowState(vehicle: TransferNoticeVehicle): RowState {
  return {
    waive: false,
    waiveReason: "",
    done: vehicle.transferDone,
    completedDateText: isoToDisplayDate(vehicle.transferCompletedDate ?? ""),
    costText: vehicle.transferCost ?? vehicle.suggestedCost ?? "",
    saving: false,
    message: { text: "" },
  };
}

// แถวที่ผู้ใช้แก้จริงเทียบกับตอนโหลด - "บันทึกทั้งหมด" ส่งเฉพาะแถวเหล่านี้ (พบ 2026-09-27: เดิมส่งทุกแถวบนจอ
// หน้าที่เปิดค้างไว้จึงบันทึกทับคันที่คนอื่นเพิ่งทำเสร็จให้กลับเป็นยังไม่เสร็จ)
function isRowChanged(row: RowState, loaded: RowState | undefined): boolean {
  return !loaded || row.done !== loaded.done || row.completedDateText !== loaded.completedDateText || row.costText !== loaded.costText || row.waive !== loaded.waive || row.waiveReason !== loaded.waiveReason;
}

const COMPLETED_DETAIL_FIELDS: Array<[string, (v: TransferNoticeVehicle) => string]> = [
  ["วันที่รับงาน", (v) => isoToDisplayDate(v.date) || v.date],
  ["ชื่อลูกค้า", (v) => v.customerName],
  ["เลขตัวถัง", (v) => v.chassis],
  ["ยี่ห้อ", (v) => v.brandName],
  ["ประเภทรถ", (v) => v.body ?? ""],
  ["จังหวัดที่จดทะเบียน", (v) => v.registrationProvince ?? ""],
  ["สถานะ", (v) => v.status ?? ""],
  ["วันที่เสร็จ", (v) => (v.transferCompletedDate ? isoToDisplayDate(v.transferCompletedDate) : "")],
  ["ค่าใช้จ่าย", (v) => (v.transferCost ? `${v.transferCost} บาท` : "")],
  ["ใบเสร็จแจ้งย้าย (Bill)", (v) => (v.transferBillCost ? `${v.transferBillCost} บาท` : "")],
];

// รายการที่ดำเนินการแล้วโหลดทีละเท่านี้ (โหลดใหม่หลังแก้ = ได้เท่าที่เปิดดูอยู่ สูงสุด 1,000 - ตรงกับ backend)
const COMPLETED_PAGE_SIZE = 100;

// "✎ แก้" คันที่ดำเนินการแล้ว (ผู้ใช้ 2026-09-27): edit = แก้วันที่เสร็จ/ค่าใช้จ่าย (ได้จนกว่าจะยื่นเอกสาร)
// undo = ยกเลิกสถานะดำเนินการแล้ว รถกลับเข้ารายการต้องดำเนินการ (ได้เฉพาะก่อนส่งตรวจ) - ต้องระบุเหตุผลทุกครั้ง
interface CorrectionState {
  vehicle: TransferNoticeVehicle;
  mode: "edit" | "undo";
  dateText: string;
  costText: string;
  remark: string;
  saving: boolean;
  message: { text: string; error?: boolean };
}

// Validates one row's completed-date/cost text and returns the parsed ISO date, or throws
// with a Thai error message. Shared by the single-row and bulk save paths.
function validateRow(row: RowState): { completedDateIso: string } {
  const completedDateDigits = row.completedDateText.replace(/\D/g, "");
  const completedDateIso = completedDateDigits ? displayDateToIso(completedDateDigits) : "";
  if (completedDateDigits && !completedDateIso) throw new Error("วันที่เสร็จไม่ถูกต้อง");
  // วันที่เสร็จในอนาคต = พิมพ์ผิด ส่งตรวจด้วยวันจริงไม่ได้ และคันที่ดำเนินการแล้วแก้จากหน้านี้ไม่ได้ (backend บังคับเหมือนกัน - พบ 2026-09-27)
  if (completedDateIso && completedDateIso > todayIso()) throw new Error("วันที่เสร็จต้องไม่เกินวันนี้");
  // ดำเนินการแล้วต้องมีวันที่เสร็จ (backend บังคับเหมือนกัน - พบ 2026-09-27)
  if (row.done && !completedDateIso) throw new Error("กรุณาระบุวันที่เสร็จ");
  if (row.costText && !/^\d+(\.\d+)?$/.test(row.costText)) throw new Error("ค่าใช้จ่ายต้องเป็นตัวเลขตั้งแต่ 0");
  return { completedDateIso };
}

// Shared table for both "ทั้งหมด" and "ตามวันที่" sections - vehicles is whichever subset the
// caller already filtered; highlightDate (if given) marks rows whose date differs as backlog.
function PendingVehicleTable({
  vehicles,
  rows,
  patchRow,
  onDoneChange,
  onSave,
  onSelectAll,
  bulkSaving,
  highlightDate,
  canEdit,
  picked,
  onPick,
  onReceiptChanged,
}: {
  vehicles: TransferNoticeVehicle[];
  rows: Record<string, RowState>;
  patchRow: (id: string, patch: Partial<RowState>) => void;
  onDoneChange: (id: string, done: boolean) => void;
  onSave: (vehicle: TransferNoticeVehicle) => void;
  onSelectAll: (done: boolean) => void;
  bulkSaving: boolean;
  highlightDate?: string;
  canEdit: (v: TransferNoticeVehicle) => boolean;
  // คันที่เลือกไว้เพื่อแนบใบเสร็จแจ้งย้ายใบเดียวกัน
  picked: Set<string>;
  onPick: (id: string, picked: boolean) => void;
  onReceiptChanged: () => void;
}) {
  // "เลือกทั้งหมด" ติ๊กเฉพาะคันที่ติ๊กดำเนินการแล้วได้ (งานแจ้งย้ายต้องแนบใบเสร็จก่อน)
  const editable = vehicles.filter((v) => canEdit(v) && (!receiptMissing(v) || rows[v.id]?.waive));
  const allSelected = editable.length > 0 && editable.every((v) => rows[v.id]?.done);

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">วันที่รับงาน</th>
            <th scope="col">ชื่อลูกค้า</th>
            <th scope="col">เลขตัวถัง</th>
            <th scope="col">ยี่ห้อ</th>
            <th scope="col">ประเภทรถ</th>
            <th scope="col">จังหวัดที่จดทะเบียน</th>
            <th scope="col">สถานะ</th>
            <th scope="col">ใบเสร็จแจ้งย้าย</th>
            <th scope="col">
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: "inherit" }}>
                <input type="checkbox" checked={allSelected} disabled={!editable.length} onChange={(e) => onSelectAll(e.target.checked)} />
                ดำเนินการแล้ว
              </label>
            </th>
            <th scope="col">วันที่เสร็จ</th>
            <th scope="col">ค่าใช้จ่าย</th>
            <th scope="col"></th>
          </tr>
        </thead>
        <tbody>
          {vehicles.map((v) => {
            const row = rows[v.id];
            if (!row) return null;
            const isBacklog = highlightDate !== undefined && v.date !== highlightDate;
            const readOnly = !canEdit(v);
            return (
              <tr key={v.id} className={isBacklog ? "row-backlog" : undefined} title={isBacklog ? "งานค้าง: ไม่ใช่วันที่รับงานที่เลือก" : undefined}>
                <td>{isoToDisplayDate(v.date) || v.date}</td>
                <td>{v.customerName}</td>
                <td>{v.chassis}</td>
                <td>{v.brandName}</td>
                <td>{v.body || "—"}</td>
                <td>{v.registrationProvince || "—"}</td>
                <td>
                  {v.status || "—"} <SupplierRouteHint province={v.registrationProvince} />
                </td>
                <td>
                  <TransferReceiptCell
                    vehicle={v}
                    canEdit={!readOnly}
                    picked={picked.has(v.id)}
                    onPick={(value) => onPick(v.id, value)}
                    onChanged={onReceiptChanged}
                  />
                  {/* ข้ามใบเสร็จ (ผู้ใช้ 2026-10-19): แจ้งย้ายไปแล้วนอกระบบ/ไม่มีใบเสร็จ - ต้องระบุเหตุผล บันทึกลงประวัติรถ */}
                  {!readOnly && receiptMissing(v) && (
                    <div style={{ marginTop: 4 }}>
                      <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                        <input
                          type="checkbox"
                          checked={row.waive}
                          onChange={(e) =>
                            patchRow(v.id, e.target.checked ? { waive: true } : { waive: false, waiveReason: "", done: false })
                          }
                        />
                        ข้ามใบเสร็จ (ไม่มีใบเสร็จ)
                      </label>
                      {row.waive && (
                        <input
                          type="text"
                          value={row.waiveReason}
                          placeholder="เหตุผล เช่น ทำไปแล้วนอกระบบ"
                          maxLength={200}
                          aria-label="เหตุผลที่ข้ามใบเสร็จแจ้งย้าย"
                          onChange={(e) => patchRow(v.id, { waiveReason: e.target.value })}
                          style={{ width: 170, marginTop: 2, fontSize: 12 }}
                        />
                      )}
                    </div>
                  )}
                </td>
                <td>
                  <input
                    type="checkbox"
                    checked={row.done}
                    disabled={readOnly || (receiptMissing(v) && !row.waive)}
                    title={receiptMissing(v) && !row.waive ? "แนบใบเสร็จแจ้งย้าย หรือติ๊กข้ามใบเสร็จ (ระบุเหตุผล) ก่อนจึงติ๊กดำเนินการแล้วได้" : undefined}
                    onChange={(e) => onDoneChange(v.id, e.target.checked)}
                    aria-label="ดำเนินการแล้ว"
                  />
                </td>
                <td>
                  <DateInput
                    weekday
                    value={row.completedDateText}
                    disabled={readOnly}
                    onChange={(value) =>
                      patchRow(v.id, { completedDateText: formatDateDigitsCe(value.replace(/\D/g, "").slice(0, 8)) })
                    }
                    style={{ width: 110 }}
                  />
                </td>
                <td>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    aria-label="ค่าใช้จ่าย (บาท)"
                    value={row.costText}
                    disabled={readOnly}
                    onChange={(e) => patchRow(v.id, { costText: e.target.value })}
                    style={{ width: 90 }}
                  />
                  {v.suggestedCost && <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>แนะนำ {v.suggestedCost} บาท</div>}
                  {v.receiptRequired && <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>เฉพาะ No bill (ไม่รวมใบเสร็จ)</div>}
                </td>
                <td>
                  {readOnly ? (
                    <span className="muted" style={{ fontSize: 12 }}>ดูอย่างเดียว</span>
                  ) : (
                    <button className="text-button" disabled={row.saving || bulkSaving} onClick={() => onSave(v)}>
                      บันทึก
                    </button>
                  )}
                  {row.message.text && (
                    <div className={row.message.error ? "field-error" : "muted"} style={{ fontSize: 12 }} role="status">
                      {row.message.text}
                    </div>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function TransferNoticePage() {
  const [dateText, setDateText] = useState(() => isoToDisplayDate(todayIso()));
  const dateIso = useMemo(() => displayDateToIso(dateText.replace(/\D/g, "")), [dateText]);

  // ต้องดำเนินการ: ทุกคันที่ยังไม่ตัดบัญชี ไม่จำกัดวันที่รับงาน
  const [pendingVehicles, setPendingVehicles] = useState<TransferNoticeVehicle[]>([]);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  // ค่าแต่ละแถวตอนโหลด - ใช้หาแถวที่ผู้ใช้แก้จริง (isRowChanged)
  const [loadedRows, setLoadedRows] = useState<Record<string, RowState>>({});
  const [pendingLoading, setPendingLoading] = useState(true);
  const [pendingError, setPendingError] = useState("");
  const [bulkSaving, setBulkSaving] = useState(false);
  const [bulkMessage, setBulkMessage] = useState<{ text: string; error?: boolean }>({ text: "" });
  // คันที่เลือกไว้เพื่อแนบใบเสร็จแจ้งย้ายใบเดียวกัน (ผู้ใช้ 2026-10-08: ใบเสร็จ 1 ใบออกรวมหลายคันได้)
  const [receiptPicked, setReceiptPicked] = useState<Set<string>>(new Set());
  // แนบ/แก้/ถอดใบเสร็จแล้วโหลดทั้งสองตาราง (คันที่ดำเนินการแล้วก็แนบย้อนหลังได้)
  function reloadAfterReceipt() {
    void Promise.all([loadPending(), loadCompleted({ keepCount: true })]);
  }
  function pickForReceipt(id: string, value: boolean) {
    setReceiptPicked((prev) => {
      const next = new Set(prev);
      if (value) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  // ตัดบัญชีแล้ว: เรียงตามทำเสร็จล่าสุด ไม่กรองตามวันที่รับงาน - ทีละ 100 คัน + ค้นหาทั้งฐานข้อมูล (ผู้ใช้ 2026-09-27:
  // เดิมแสดงแค่ 100 คันล่าสุด คันที่เก่ากว่านั้นหาไม่เจอจึงแก้ไม่ได้)
  const [completedVehicles, setCompletedVehicles] = useState<TransferNoticeVehicle[]>([]);
  const [completedLoading, setCompletedLoading] = useState(true);
  const [completedLoadingMore, setCompletedLoadingMore] = useState(false);
  const [completedHasMore, setCompletedHasMore] = useState(false);
  const [completedError, setCompletedError] = useState("");
  const [completedSearchText, setCompletedSearchText] = useState("");
  const [completedQuery, setCompletedQuery] = useState("");
  const [completedMessage, setCompletedMessage] = useState<{ text: string; error?: boolean }>({ text: "" });
  // คำขอล่าสุดเท่านั้นที่ได้แสดง (พิมพ์ค้นหาต่อกันเร็วๆ คำตอบเก่าอาจมาทีหลัง)
  const completedRequestRef = useRef(0);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const correctionDialogRef = useRef<HTMLDialogElement>(null);
  const [correction, setCorrection] = useState<CorrectionState | null>(null);

  // บันทึกได้ทุกคัน = ADMIN/STAFF_ENTRY, STAFF_MOTO เฉพาะจักรยานยนต์, บทบาทอื่นดูอย่างเดียว (backend กันอีกชั้น)
  const [roles, setRoles] = useState<UserRole[]>([]);
  const canEdit = (v: TransferNoticeVehicle) => canEditTransferNotice(roles, v.body);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<TransferNoticeVehicle | null>(null);

  // จำนวนรอเลือก จดต่อ / ส่งคืนลูกค้า (ผู้ใช้ 2026-12-02) แสดงบนแท็บที่ 2 - โหลดไม่ได้ก็แค่ไม่แสดงตัวเลข
  const [afterTransferCount, setAfterTransferCount] = useState<number | null>(null);
  // ป๊อปอัพ จดต่อ / ลูกค้าจดเอง - หลังบันทึก (choose) หรือปุ่มแก้ในตารางที่ดำเนินการแล้ว (edit)
  const [choiceDialog, setChoiceDialog] = useState<{ mode: "choose" | "edit"; vehicles: AfterTransferChoiceVehicle[] } | null>(null);
  const toChoice = (v: TransferNoticeVehicle, completedDate?: string): AfterTransferChoiceVehicle => ({
    id: v.id,
    chassis: v.chassis,
    customerName: v.customerName,
    registrationProvince: v.registrationProvince,
    viaSupplier: v.viaSupplier,
    transferCompletedDate: completedDate ?? v.transferCompletedDate,
    afterTransfer: v.afterTransfer ?? null,
    returnedToCustomerDate: v.returnedToCustomerDate ?? null,
    returnedToCustomerNote: v.returnedToCustomerNote ?? null,
  });

  async function loadPending() {
    void api
      .listAfterTransfer()
      .then((d) => setAfterTransferCount(d.pending.length))
      .catch(() => setAfterTransferCount(null));
    setPendingLoading(true);
    setPendingError("");
    try {
      const data = await api.listPendingTransferNotice();
      const loaded = Object.fromEntries(data.vehicles.map((v) => [v.id, toRowState(v)]));
      setPendingVehicles(data.vehicles);
      setRows(loaded);
      setLoadedRows(loaded);
    } catch (err) {
      setPendingError(err instanceof ApiError ? err.message : "โหลดรายการไม่สำเร็จ");
      setPendingVehicles([]);
      setRows({});
      setLoadedRows({});
    } finally {
      setPendingLoading(false);
    }
  }

  // q = คำค้นที่ใช้ (ไม่ส่ง = คำค้นปัจจุบัน) | append = "โหลดเพิ่มอีก 100 คัน" | keepCount = โหลดใหม่หลังบันทึก/แก้
  // ให้ได้เท่าที่เปิดดูอยู่ (สูงสุด 1,000 คัน)
  async function loadCompleted(options: { q?: string; append?: boolean; keepCount?: boolean } = {}) {
    const q = options.q ?? completedQuery;
    const requestId = ++completedRequestRef.current;
    const offset = options.append ? completedVehicles.length : 0;
    const limit = options.keepCount ? Math.min(1000, Math.max(COMPLETED_PAGE_SIZE, completedVehicles.length)) : COMPLETED_PAGE_SIZE;
    if (options.append) setCompletedLoadingMore(true);
    else setCompletedLoading(true);
    setCompletedError("");
    try {
      const data = await api.listRecentlyCompletedTransferNotice({ q, offset, limit });
      if (requestId !== completedRequestRef.current) return;
      setCompletedVehicles((prev) => (options.append ? [...prev, ...data.vehicles] : data.vehicles));
      setCompletedHasMore(data.hasMore);
    } catch (err) {
      if (requestId !== completedRequestRef.current) return;
      setCompletedError(err instanceof ApiError ? err.message : "โหลดรายการไม่สำเร็จ");
      if (!options.append) {
        setCompletedVehicles([]);
        setCompletedHasMore(false);
      }
    } finally {
      if (requestId === completedRequestRef.current) {
        setCompletedLoading(false);
        setCompletedLoadingMore(false);
      }
    }
  }

  // พิมพ์ค้นหาแล้วรอ 300 ms ค่อยค้น (ค้นทั้งฐานข้อมูล ไม่ใช่แค่ที่โหลดมาแล้ว)
  function handleCompletedSearchChange(text: string) {
    setCompletedSearchText(text);
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    searchTimerRef.current = setTimeout(() => {
      const q = text.trim();
      setCompletedQuery(q);
      loadCompleted({ q });
    }, 300);
  }

  useEffect(() => {
    // Standard fetch-on-mount; loadPending()/loadCompleted() set the loading flag before their first await.
    loadPending();
    loadCompleted();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRoles(getCachedUser()?.roles ?? []);
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleDateTextChange(raw: string) {
    setDateText(formatDateDigitsCe(raw.replace(/\D/g, "").slice(0, 8)));
  }

  function patchRow(id: string, patch: Partial<RowState>) {
    setRows((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  }

  function handleDoneChange(id: string, done: boolean) {
    const row = rows[id];
    patchRow(id, {
      done,
      completedDateText: done && !row.completedDateText ? isoToDisplayDate(todayIso()) : row.completedDateText,
    });
  }

  function handleSelectAll(vehicles: TransferNoticeVehicle[], done: boolean) {
    const today = isoToDisplayDate(todayIso());
    setRows((prev) => {
      const next = { ...prev };
      for (const v of vehicles.filter((x) => canEdit(x) && (!receiptMissing(x) || prev[x.id]?.waive))) {
        const row = next[v.id];
        next[v.id] = { ...row, done, completedDateText: done && !row.completedDateText ? today : row.completedDateText };
      }
      return next;
    });
  }

  async function handleSave(vehicle: TransferNoticeVehicle) {
    const id = vehicle.id;
    const row = rows[id];
    if (!row) return;
    let completedDateIso: string;
    try {
      ({ completedDateIso } = validateRow(row));
      const problem = waiveProblem(vehicle, row);
      if (problem) throw new Error(problem);
    } catch (err) {
      patchRow(id, { message: { text: (err as Error).message, error: true } });
      return;
    }

    // วันที่เสร็จตรงกับเสาร์-อาทิตย์ = ถามยืนยันก่อน (ผู้ใช้ 2026-10-13 ดู lib/date-check.ts)
    if (row.done && completedDateIso && !await confirmDates("บันทึกแจ้งย้าย/ตัดบัญชี", [completedDateIso])) return;

    patchRow(id, { saving: true, message: { text: "กำลังบันทึก…" } });
    try {
      await api.updateTransferNotice(id, {
        done: row.done,
        completedDate: completedDateIso || null,
        cost: row.costText || null,
        expectedTransferDone: vehicle.transferDone,
        waiveReceiptReason: row.done && receiptMissing(vehicle) ? row.waiveReason.trim() : undefined,
      });
      // Reload so a completed row moves out of "ต้องดำเนินการ" into "ตัดบัญชีแล้ว" below.
      await Promise.all([loadPending(), loadCompleted({ keepCount: true })]);
      if (asksAfterTransfer(vehicle, row.done)) setChoiceDialog({ mode: "choose", vehicles: [toChoice(vehicle, completedDateIso)] });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "บันทึกไม่สำเร็จ";
      if (err instanceof ApiError && err.status === 409) {
        // มีคนบันทึกคันนี้ไปก่อนแล้ว - โหลดรายการใหม่ (แสดงข้อความที่หัวตาราง เพราะแถวนี้อาจหายไปจากรายการแล้ว)
        setBulkMessage({ text: `เลขตัวถัง ${vehicle.chassis}: ${message}`, error: true });
        await Promise.all([loadPending(), loadCompleted({ keepCount: true })]);
        return;
      }
      patchRow(id, { saving: false, message: { text: message, error: true } });
    }
  }

  async function handleSaveAll(shown: TransferNoticeVehicle[]) {
    const vehicles = shown.filter(canEdit);
    if (bulkSaving || !vehicles.length) return;
    const parsed: Array<{ vehicle: TransferNoticeVehicle; done: boolean; completedDateIso: string; cost: string; waiveReason?: string }> = [];
    for (const v of vehicles) {
      const row = rows[v.id];
      // ส่งเฉพาะแถวที่แก้จริง - แถวที่ไม่ได้แตะไม่ถูกบันทึกทับ
      if (!row || !isRowChanged(row, loadedRows[v.id])) continue;
      try {
        const { completedDateIso } = validateRow(row);
        const problem = waiveProblem(v, row);
        if (problem) throw new Error(problem);
        parsed.push({
          vehicle: v,
          done: row.done,
          completedDateIso,
          cost: row.costText,
          waiveReason: row.done && receiptMissing(v) ? row.waiveReason.trim() : undefined,
        });
      } catch (err) {
        setBulkMessage({ text: `แถวเลขตัวถัง ${v.chassis}: ${(err as Error).message}`, error: true });
        return;
      }
    }
    if (!parsed.length) {
      toast.info("ไม่มีรายการที่เปลี่ยนแปลง");
      return;
    }

    // บันทึกหลายคัน: ยืนยันวันที่เสร็จทุกครั้ง (วันที่ผิดทั้งชุดต้องตามแก้ทีละคัน)
    const doneDates = parsed.filter((p) => p.done && p.completedDateIso).map((p) => p.completedDateIso);
    if (!await confirmDates("บันทึกแจ้งย้าย/ตัดบัญชี", doneDates, { always: true })) return;

    setBulkSaving(true);
    setBulkMessage({ text: "กำลังบันทึกทั้งหมด…" });
    try {
      const results = await Promise.allSettled(
        parsed.map((p) =>
          api.updateTransferNotice(p.vehicle.id, {
            done: p.done,
            completedDate: p.completedDateIso || null,
            cost: p.cost || null,
            expectedTransferDone: p.vehicle.transferDone,
            waiveReceiptReason: p.waiveReason,
          }),
        ),
      );
      // บอกเหตุผลของแถวที่ไม่สำเร็จด้วย (เช่น มีคนบันทึกไปก่อน) - แสดงไม่เกิน 3 แถว
      const failures = results.flatMap((r, i) =>
        r.status === "rejected"
          ? [`${parsed[i].vehicle.chassis}: ${r.reason instanceof ApiError ? r.reason.message : "บันทึกไม่สำเร็จ"}`]
          : [],
      );
      setBulkMessage(
        failures.length
          ? {
              text: `บันทึกสำเร็จ ${parsed.length - failures.length} จาก ${parsed.length} รายการ · ล้มเหลว ${failures.length} รายการ (${failures.slice(0, 3).join(" / ")}${failures.length > 3 ? " …" : ""})`,
              error: true,
            }
          : { text: "" },
      );
      if (!failures.length) toast.success(`บันทึกแล้ว ${parsed.length} รายการ`);
      await Promise.all([loadPending(), loadCompleted({ keepCount: true })]);
      const ask = parsed.filter((p, i) => results[i].status === "fulfilled" && asksAfterTransfer(p.vehicle, p.done));
      if (ask.length) setChoiceDialog({ mode: "choose", vehicles: ask.map((p) => toChoice(p.vehicle, p.completedDateIso)) });
    } finally {
      setBulkSaving(false);
    }
  }

  function openDetail(vehicle: TransferNoticeVehicle) {
    setDetail(vehicle);
    dialogRef.current?.showModal();
  }

  // "✎ แก้" คันที่ดำเนินการแล้ว (ผู้ใช้ 2026-09-27) - เปิดทีละคันใน dialog พร้อมค่าที่บันทึกไว้
  function openCorrection(vehicle: TransferNoticeVehicle) {
    setCorrection({
      vehicle,
      mode: "edit",
      dateText: isoToDisplayDate(vehicle.transferCompletedDate ?? ""),
      costText: vehicle.transferCost ?? "",
      remark: "",
      saving: false,
      message: { text: "" },
    });
    correctionDialogRef.current?.showModal();
  }

  function patchCorrection(patch: Partial<CorrectionState>) {
    setCorrection((prev) => (prev ? { ...prev, ...patch } : prev));
  }

  async function handleCorrectionSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!correction || correction.saving) return;
    const { vehicle, mode } = correction;
    const remark = correction.remark.trim();
    const fail = (text: string) => patchCorrection({ message: { text, error: true } });
    if (!remark) return fail("กรุณาระบุเหตุผลที่แก้");

    // ค่าที่ dialog แสดงอยู่ - มีคนแก้คันนี้ไปก่อน = backend ตอบ 409 ไม่เขียนทับ (ผู้ใช้ 2026-09-27 รอบตรวจ)
    const expected = { expectedCompletedDate: vehicle.transferCompletedDate ?? null, expectedCost: vehicle.transferCost ?? null };
    let body: { done: boolean; completedDate: string | null; cost: string | null; remark: string };
    if (mode === "undo") {
      // ส่งตรวจแล้วยกเลิกสถานะไม่ได้ (backend บังคับเหมือนกัน)
      if (vehicle.inspectionSentDate) return fail("รถคันนี้ส่งตรวจแล้ว - ยกเลิกสถานะไม่ได้");
      body = { done: false, completedDate: null, cost: null, remark };
    } else {
      const digits = correction.dateText.replace(/\D/g, "");
      const completedDateIso = digits ? displayDateToIso(digits) : "";
      if (!digits) return fail("กรุณาระบุวันที่เสร็จ");
      if (!completedDateIso) return fail("วันที่เสร็จไม่ถูกต้อง");
      if (completedDateIso > todayIso()) return fail("วันที่เสร็จต้องไม่เกินวันนี้");
      // ส่งตรวจได้หลังแจ้งย้าย/ตัดบัญชีเสร็จ - วันที่เสร็จจึงต้องไม่หลังวันที่ส่งตรวจ
      if (vehicle.inspectionSentDate && completedDateIso > vehicle.inspectionSentDate) {
        return fail(`วันที่เสร็จต้องไม่หลังวันที่ส่งตรวจ (${isoToDisplayDate(vehicle.inspectionSentDate)})`);
      }
      const cost = correction.costText.trim();
      if (cost && !/^\d+(\.\d+)?$/.test(cost)) return fail("ค่าใช้จ่ายต้องเป็นตัวเลขตั้งแต่ 0");
      if (!await confirmDates("แก้วันที่เสร็จ", [completedDateIso])) return;
      body = { done: true, completedDate: completedDateIso, cost: cost || null, remark };
    }

    patchCorrection({ saving: true, message: { text: "กำลังบันทึก…" } });
    try {
      await api.correctTransferNotice(vehicle.id, { ...body, ...expected });
      correctionDialogRef.current?.close();
      setCorrection(null);
      setCompletedMessage({ text: "" });
      toast.success(
        mode === "undo"
          ? `ยกเลิกสถานะเลขตัวถัง ${vehicle.chassis} แล้ว - รถกลับไปอยู่ในรายการที่ต้องดำเนินการ`
          : `แก้ข้อมูลเลขตัวถัง ${vehicle.chassis} แล้ว`,
      );
      await Promise.all([loadPending(), loadCompleted({ keepCount: true })]);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : "บันทึกไม่สำเร็จ";
      if (err instanceof ApiError && err.status === 409) {
        // มีคนแก้/ส่งตรวจ/ยื่นคันนี้ไปก่อน - ปิด dialog (ค่าที่แสดงเก่าแล้ว กดบันทึกซ้ำก็ 409 อีก) แล้วโหลดรายการใหม่
        // ให้เปิด "แก้" ใหม่จากค่าล่าสุด (ผู้ใช้ 2026-09-27 รอบตรวจ)
        correctionDialogRef.current?.close();
        setCorrection(null);
        setCompletedMessage({ text: `เลขตัวถัง ${vehicle.chassis}: ${message} แล้วกด "แก้" อีกครั้ง`, error: true });
        await Promise.all([loadPending(), loadCompleted({ keepCount: true })]);
        return;
      }
      patchCorrection({ saving: false, message: { text: message, error: true } });
    }
  }

  const byDateVehicles = useMemo(() => pendingVehicles.filter((v) => v.date === dateIso), [pendingVehicles, dateIso]);

  return (
    <section className="content">
      <PageHeader back={{ href: "/registration/new-vehicle", label: "จดทะเบียนรถใหม่" }} title="แจ้งย้าย/ตัดบัญชี" titleFocus />
      <PageTabs label="ขั้นตอนแจ้งย้าย" tabs={transferNoticeTabs("notice", afterTransferCount)} />

      <div className="panel" style={{ marginBottom: 24 }}>
        <div className="panel-head">
          <div>
            <h2>รายการรถที่ต้องดำเนินการทั้งหมด</h2>
            <span className="muted">แถวสีเหลือง = งานค้างที่ไม่ใช่วันที่รับงานที่เลือกไว้ด้านล่าง</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <Notice tone={bulkMessage.error ? "error" : "info"}>{bulkMessage.text}</Notice>
            <TransferReceiptAttachButton
              picked={[...pendingVehicles, ...completedVehicles].filter((v) => receiptPicked.has(v.id) && canAddReceipt(v) && canEdit(v))}
              onDone={(message) => {
                setReceiptPicked(new Set());
                toast.success(message);
                reloadAfterReceipt();
              }}
            />
            <button className="primary" disabled={bulkSaving || !pendingVehicles.some(canEdit)} onClick={() => handleSaveAll(pendingVehicles)}>
              บันทึกทั้งหมด
            </button>
            <button className="text-button" onClick={loadPending}>
              โหลดรายการใหม่
            </button>
          </div>
        </div>

        {pendingLoading ? (
          <LoadingState />
        ) : pendingError ? (
          <Notice tone="error">{pendingError}</Notice>
        ) : !pendingVehicles.length ? (
          <div className="empty-customers">ไม่มีรายการที่ต้องดำเนินการ</div>
        ) : (
          <PendingVehicleTable
            vehicles={pendingVehicles}
            rows={rows}
            patchRow={patchRow}
            onDoneChange={handleDoneChange}
            onSave={handleSave}
            onSelectAll={(done) => handleSelectAll(pendingVehicles, done)}
            bulkSaving={bulkSaving}
            highlightDate={dateIso}
            canEdit={canEdit}
            picked={receiptPicked}
            onPick={pickForReceipt}
            onReceiptChanged={reloadAfterReceipt}
          />
        )}
      </div>

      <div className="panel" style={{ marginBottom: 24 }}>
        <div className="panel-head">
          <h2>รายการรถที่ต้องดำเนินการตามวันที่</h2>
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <Notice tone={bulkMessage.error ? "error" : "info"}>{bulkMessage.text}</Notice>
            <button className="primary" disabled={bulkSaving || !byDateVehicles.some(canEdit)} onClick={() => handleSaveAll(byDateVehicles)}>
              บันทึกทั้งหมด
            </button>
            <button className="text-button" onClick={loadPending}>
              โหลดรายการใหม่
            </button>
          </div>
        </div>
        <div className="panel-head" style={{ paddingTop: 0 }}>
          <label className="field" style={{ margin: 0 }}>
            วันที่รับงาน
            <DateInput
              weekday
              value={dateText}
              onChange={(value) => handleDateTextChange(value)}
              style={{ width: 130 }}
            />
          </label>
        </div>

        {pendingLoading ? (
          <LoadingState />
        ) : pendingError ? (
          <Notice tone="error">{pendingError}</Notice>
        ) : !byDateVehicles.length ? (
          <div className="empty-customers">ไม่มีรถที่ต้องดำเนินการในวันที่เลือก</div>
        ) : (
          <PendingVehicleTable
            vehicles={byDateVehicles}
            rows={rows}
            patchRow={patchRow}
            onDoneChange={handleDoneChange}
            onSave={handleSave}
            onSelectAll={(done) => handleSelectAll(byDateVehicles, done)}
            bulkSaving={bulkSaving}
            canEdit={canEdit}
            picked={receiptPicked}
            onPick={pickForReceipt}
            onReceiptChanged={reloadAfterReceipt}
          />
        )}
      </div>

      <section className="panel customer-list">
        <div className="panel-head">
          <div>
            <h2>รายการที่ตัดบัญชีแล้วล่าสุด</h2>
            <span className="muted">
              <Icon name="pencil" /> แก้ = แก้วันที่เสร็จ/ค่าใช้จ่าย (ได้จนกว่าจะยื่นเอกสาร) หรือยกเลิกสถานะ (ได้เฉพาะก่อนส่งตรวจ) - ต้องระบุเหตุผลทุกครั้ง
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
            <Notice tone={completedMessage.error ? "error" : "info"}>{completedMessage.text}</Notice>
            <input
              type="search"
              value={completedSearchText}
              onChange={(e) => handleCompletedSearchChange(e.target.value)}
              placeholder="ค้นหาเลขตัวถัง / ลูกค้า / ทะเบียน"
              aria-label="ค้นหารายการที่ดำเนินการแล้ว"
              style={{ width: 240 }}
            />
            <button className="text-button" onClick={() => loadCompleted()}>
              โหลดรายการใหม่
            </button>
          </div>
        </div>
        {!completedLoading && !completedError && (
          <p style={{ padding: "0 24px 12px", fontSize: 12 }}>
            {completedQuery ? `พบ ${completedVehicles.length}${completedHasMore ? "+" : ""} รายการที่ตรงกับ "${completedQuery}"` : `แสดง ${completedVehicles.length} รายการล่าสุด`}
            {completedHasMore ? " · ยังมีรายการเก่ากว่านี้" : ""}
          </p>
        )}
        {completedLoading ? (
          <LoadingState />
        ) : completedError ? (
          <Notice tone="error">{completedError}</Notice>
        ) : !completedVehicles.length ? (
          <div className="empty-customers">{completedQuery ? "ไม่พบรายการที่ตรงกับคำค้น" : "ยังไม่มีรายการที่ดำเนินการเสร็จ"}</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">วันที่รับงาน</th>
                  <th scope="col">ชื่อลูกค้า</th>
                  <th scope="col">เลขตัวถัง</th>
                  <th scope="col">ยี่ห้อ</th>
                  <th scope="col">สถานะ</th>
                  <th scope="col">วันที่เสร็จ</th>
                  <th scope="col">ค่าใช้จ่าย</th>
                  <th scope="col">ใบเสร็จแจ้งย้าย</th>
                  <th scope="col">หลังแจ้งย้าย</th>
                  <th scope="col"></th>
                </tr>
              </thead>
              <tbody>
                {completedVehicles.map((v) => (
                  <tr key={v.id}>
                    <td>{isoToDisplayDate(v.date) || v.date}</td>
                    <td>{v.customerName}</td>
                    <td>{v.chassis}</td>
                    <td>{v.brandName}</td>
                    <td>
                      {v.status || "—"} <SupplierRouteHint province={v.registrationProvince} />
                    </td>
                    <td>{v.transferCompletedDate ? isoToDisplayDate(v.transferCompletedDate) : "—"}</td>
                    <td>{v.transferCost ? `${v.transferCost} บาท` : "—"}</td>
                    <td>
                      {/* คันที่ทำแจ้งย้ายไปก่อนมีช่องนี้ แนบใบเสร็จย้อนหลังได้ (ก่อนออกบิล) */}
                      <TransferReceiptCell
                        vehicle={v}
                        canEdit={canEdit(v)}
                        picked={receiptPicked.has(v.id)}
                        onPick={(value) => pickForReceipt(v.id, value)}
                        onChanged={reloadAfterReceipt}
                      />
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      {v.needsAfterTransferChoice ? (
                        <>
                          {v.afterTransfer ? afterTransferText(v) : <span className="badge warn">รอเลือก</span>}
                          {canEdit(v) && afterTransferEditable(v) && (
                            <button
                              className="text-button"
                              style={{ marginLeft: 8 }}
                              onClick={() => setChoiceDialog({ mode: v.afterTransfer ? "edit" : "choose", vehicles: [toChoice(v)] })}
                            >
                              <Icon name="pencil" />
                              {v.afterTransfer ? "แก้" : "เลือก"}
                            </button>
                          )}
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <button className="text-button" onClick={() => openDetail(v)}>
                        ดูข้อมูล
                      </button>
                      {canEdit(v) &&
                        (v.submitted ? (
                          <span className="muted" style={{ fontSize: 12, marginLeft: 8 }} title="ยื่นเอกสารแล้ว - ย้อนกลับไปแก้ขั้นตอนก่อนหน้าไม่ได้">
                            ยื่นแล้ว
                          </span>
                        ) : (
                          <button className="text-button" style={{ marginLeft: 8 }} onClick={() => openCorrection(v)}>
                            <Icon name="pencil" />
                            แก้
                          </button>
                        ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!completedLoading && !completedError && completedHasMore && (
          <div style={{ padding: "12px 24px" }}>
            <button className="text-button" disabled={completedLoadingMore} onClick={() => loadCompleted({ append: true })}>
              {completedLoadingMore ? "กำลังโหลด…" : `โหลดเพิ่มอีก ${COMPLETED_PAGE_SIZE} คัน`}
            </button>
          </div>
        )}
      </section>

      <dialog
        ref={dialogRef}
        onClick={(event) => {
          if (event.target === event.currentTarget) dialogRef.current?.close();
        }}
      >
        <button type="button" className="close" aria-label="ปิด" onClick={() => dialogRef.current?.close()}>
          <Icon name="x" />
        </button>
        {detail && (
          <>
            <h2>รายการที่ตัดบัญชีแล้ว</h2>
            <dl className="customer-detail">
              {COMPLETED_DETAIL_FIELDS.map(([label, getValue]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{getValue(detail) || "—"}</dd>
                </div>
              ))}
            </dl>
          </>
        )}
      </dialog>

      {/* "แก้" คันที่ดำเนินการแล้ว (ผู้ใช้ 2026-09-27): แก้วันที่เสร็จ/ค่าใช้จ่าย หรือยกเลิกสถานะ (เฉพาะก่อนส่งตรวจ) - เหตุผลบังคับ
          backend เก็บลงประวัติการแก้ไขของรถคันนั้น */}
      <dialog
        ref={correctionDialogRef}
        onClick={(event) => {
          if (event.target === event.currentTarget) correctionDialogRef.current?.close();
        }}
        onClose={() => setCorrection(null)}
      >
        <button type="button" className="close" aria-label="ปิด" onClick={() => correctionDialogRef.current?.close()}>
          <Icon name="x" />
        </button>
        {correction && (
          <>
            <h2>แก้แจ้งย้าย/ตัดบัญชีที่ดำเนินการแล้ว</h2>
            <p style={{ margin: "0 0 4px" }}>
              เลขตัวถัง <strong>{correction.vehicle.chassis}</strong> · {correction.vehicle.customerName} ·{" "}
              {correction.vehicle.status || "—"}
            </p>
            <p style={{ margin: "0 0 12px", fontSize: 13, color: "#5a6885" }}>
              บันทึกไว้: เสร็จวันที่{" "}
              {correction.vehicle.transferCompletedDate ? isoToDisplayDate(correction.vehicle.transferCompletedDate) : "—"} · ค่าใช้จ่าย{" "}
              {correction.vehicle.transferCost ? `${correction.vehicle.transferCost} บาท` : "—"}
              {correction.vehicle.inspectionSentDate
                ? ` · ส่งตรวจแล้ววันที่ ${isoToDisplayDate(correction.vehicle.inspectionSentDate)}`
                : " · ยังไม่ได้ส่งตรวจ"}
            </p>
            <form onSubmit={handleCorrectionSubmit}>
              <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 6 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <input
                    type="radio"
                    name="transfer-correction-mode"
                    checked={correction.mode === "edit"}
                    onChange={() => patchCorrection({ mode: "edit", message: { text: "" } })}
                  />
                  แก้วันที่เสร็จ / ค่าใช้จ่าย
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 8, opacity: correction.vehicle.inspectionSentDate ? 0.6 : 1 }}>
                  <input
                    type="radio"
                    name="transfer-correction-mode"
                    checked={correction.mode === "undo"}
                    disabled={Boolean(correction.vehicle.inspectionSentDate)}
                    onChange={() => patchCorrection({ mode: "undo", message: { text: "" } })}
                  />
                  ยกเลิกสถานะดำเนินการแล้ว (รถกลับไปอยู่ในรายการที่ต้องดำเนินการ)
                </label>
                {correction.vehicle.inspectionSentDate && (
                  <span style={{ fontSize: 12, color: "#5a6885", marginLeft: 26 }}>
                    ส่งตรวจแล้ว จึงยกเลิกสถานะไม่ได้ - ถ้าส่งตรวจผิดคัน ให้ &quot;ยกเลิกส่งตรวจ&quot; ที่หน้าตรวจรถก่อน
                  </span>
                )}
              </fieldset>

              {correction.mode === "edit" ? (
                <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginTop: 16 }}>
                  <label className="field" style={{ margin: 0 }}>
                    วันที่เสร็จ <Req />
                    <DateInput
                      weekday
                      value={correction.dateText}
                      onChange={(value) => patchCorrection({ dateText: formatDateDigitsCe(value.replace(/\D/g, "").slice(0, 8)) })}
                      style={{ width: 130 }}
                    />
                  </label>
                  <label className="field" style={{ margin: 0 }}>
                    ค่าใช้จ่าย (บาท)
                    <input
                      type="number"
                      min={0}
                      step="any"
                      value={correction.costText}
                      onChange={(e) => patchCorrection({ costText: e.target.value })}
                      style={{ width: 130 }}
                    />
                    {correction.vehicle.suggestedCost && (
                      <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>แนะนำ {correction.vehicle.suggestedCost} บาท</span>
                    )}
                  </label>
                </div>
              ) : (
                <p style={{ margin: "16px 0 0", fontSize: 13 }}>
                  วันที่เสร็จและค่าใช้จ่ายของคันนี้จะถูกล้าง แล้วรถกลับไปอยู่ในรายการที่ต้องดำเนินการด้านบน
                </p>
              )}

              <label className="field" style={{ marginTop: 16 }}>
                เหตุผลที่แก้ (Remark) <Req />
                <textarea
                  required
                  maxLength={500}
                  value={correction.remark}
                  onChange={(e) => patchCorrection({ remark: e.target.value })}
                  placeholder="ระบุเหตุผล เช่น ติ๊กผิดคัน / พิมพ์วันที่ผิด - จำเป็นต้องกรอกทุกครั้ง"
                />
              </label>
              <Notice tone={correction.message.error ? "error" : "info"}>{correction.message.text}</Notice>
              <div className="form-actions" style={{ marginTop: 16 }}>
                <button
                  type="submit"
                  className={correction.mode === "undo" ? "primary danger" : "primary"}
                  disabled={correction.saving || !correction.remark.trim()}
                >
                  {correction.mode === "undo" ? "ยืนยันยกเลิกสถานะ" : "บันทึกการแก้ไข"}
                </button>
              </div>
            </form>
          </>
        )}
      </dialog>
      {choiceDialog && (
        <AfterTransferChoiceDialog
          key={`${choiceDialog.mode}-${choiceDialog.vehicles.map((v) => v.id).join(",")}`}
          mode={choiceDialog.mode}
          vehicles={choiceDialog.vehicles}
          onClose={() => setChoiceDialog(null)}
          onSaved={() => void Promise.all([loadPending(), loadCompleted({ keepCount: true })])}
        />
      )}
    </section>
  );
}
