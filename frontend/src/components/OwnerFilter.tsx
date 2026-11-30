"use client";

import { useEffect, useState } from "react";
import { billingApi, type DocumentCustomer } from "@/lib/billing-api";

// ตัวกรอง "เจ้าของงาน" ของหน้าใบวางบิลและใบกำกับภาษี (ผู้ใช้ 2026-11-30) - ตัวเลือก = ลูกค้าที่เคยมีเอกสารในระบบ
// kind "invoices" = เฉพาะรายที่มีใบวางบิล, "any" = มีใบวางบิลหรือใบกำกับ (หน้าใบกำกับมีทั้งบิลรอออกและใบกำกับกำหนดเอง)
// reloadKey เปลี่ยน = โหลดตัวเลือกใหม่ (เช่น เพิ่งออกบิลใบแรกของลูกค้า)
export function OwnerFilter({
  kind,
  value,
  onChange,
  reloadKey,
}: {
  kind: "invoices" | "any";
  value: string;
  onChange: (customerId: string) => void;
  reloadKey?: unknown;
}) {
  const [customers, setCustomers] = useState<DocumentCustomer[]>([]);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    billingApi
      .documentCustomers()
      .then((r) => {
        if (!live) return;
        setCustomers(r.customers);
        setFailed(false);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [reloadKey]);

  return (
    <label className="field" style={{ minWidth: 220, maxWidth: 420 }}>
      เจ้าของงาน
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{failed ? "ทุกเจ้าของงาน (โหลดรายชื่อไม่สำเร็จ)" : "ทุกเจ้าของงาน"}</option>
        {customers
          .filter((c) => kind === "any" || c.invoices > 0 || c.id === value)
          .map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
              {c.branch ? ` (${c.branch})` : ""}
            </option>
          ))}
      </select>
    </label>
  );
}
