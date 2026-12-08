"use client";

import { useEffect, useState } from "react";
import { Notice } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { authApi } from "@/lib/auth-api";

// มือถือที่ล็อกอินอยู่เปิดจาก QR ของหน้า login (ผู้ใช้ 2026-12-08): แสดงว่าคำขอมาจากเครื่อง/IP ไหน แล้วให้กดยืนยันเอง
// (กันถูกหลอกให้สแกน QR ที่คนอื่นเปิดค้างไว้ - ยืนยันแล้วเครื่องนั้นจะเข้าด้วยบัญชีของคุณ)
export default function QrApprovePage() {
  const [id, setId] = useState("");
  const [info, setInfo] = useState<{ ip: string | null; device: string | null } | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "done" | "error">("loading");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const code = window.location.hash.replace(/^#/, "");
    window.history.replaceState(null, "", window.location.pathname);
    if (!code) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setError("ไม่พบ QR กรุณาสแกน QR จากหน้าล็อกอินใหม่");
      setState("error");
      return;
    }
    setId(code);
    authApi
      .qrDescribe(code)
      .then((data) => {
        setInfo(data);
        setState("ready");
      })
      .catch((err) => {
        setError(err instanceof ApiError ? err.message : "ตรวจ QR ไม่สำเร็จ");
        setState("error");
      });
  }, []);

  async function approve() {
    setBusy(true);
    try {
      await authApi.qrApprove(id);
      setState("done");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "ยืนยันไม่สำเร็จ");
      setState("error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" style={{ maxWidth: 480, margin: "24px auto" }}>
      <h1>ล็อกอินอีกเครื่องด้วย QR</h1>
      {state === "loading" && <p className="muted">กำลังตรวจ QR…</p>}
      {state === "ready" && (
        <>
          <p style={{ lineHeight: 1.7, margin: "12px 0" }}>
            มีเครื่องหนึ่งขอเข้าสู่ระบบด้วยบัญชีของคุณ ถ้าคุณเพิ่งเปิดหน้าล็อกอินบนเครื่องนั้นเองให้กดยืนยัน
            <strong> ถ้าไม่ใช่คุณหรือมีคนส่ง QR มาให้ อย่ากดยืนยัน</strong>
          </p>
          <p className="muted" style={{ fontSize: 13, lineHeight: 1.7, wordBreak: "break-word" }}>
            IP ของเครื่องที่ขอ: {info?.ip ?? "ไม่ทราบ"}
            <br />
            อุปกรณ์: {info?.device ?? "ไม่ทราบ"}
          </p>
          <div className="form-actions">
            <button type="button" className="primary" onClick={() => void approve()} disabled={busy}>
              ยืนยันให้เครื่องนั้นเข้าสู่ระบบ
            </button>
          </div>
        </>
      )}
      {state === "done" && <p>ยืนยันแล้ว เครื่องที่ขอจะเข้าสู่ระบบภายในไม่กี่วินาที</p>}
      {state === "error" && <Notice tone="error">{error}</Notice>}
    </section>
  );
}
