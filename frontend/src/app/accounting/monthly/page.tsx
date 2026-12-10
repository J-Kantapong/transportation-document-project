"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { MonthlyAccountingPage } from "@/components/MonthlyAccountingPage";

// ?month=YYYY-MM = เปิดเดือนนั้นเลย (ลิงก์จากการ์ดในไลน์เลขา) - useSearchParams ต้องอยู่ใต้ Suspense ตอน prerender
export default function Page() {
  return (
    <Suspense>
      <WithMonth />
    </Suspense>
  );
}

function WithMonth() {
  const month = useSearchParams().get("month");
  return <MonthlyAccountingPage initialMonth={month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : undefined} />;
}
