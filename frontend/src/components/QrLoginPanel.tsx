"use client";

import QRCode from "qrcode";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
import { Notice } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { homeFor, safeNextPath, saveSession } from "@/lib/auth";
import { authApi } from "@/lib/auth-api";

// หน้า login แสดง QR (ผู้ใช้ 2026-12-08): มือถือที่ล็อกอินอยู่สแกน -> เปิด /qr-approve -> กดยืนยัน -> เครื่องนี้เข้าสู่ระบบเอง
// secret เก็บในหน่วยความจำของแท็บนี้เท่านั้น (ไม่อยู่ใน QR) ใช้ถามผลทุก 2 วินาทีและแลก token ได้ครั้งเดียว
function QrLoginPanel({ next }: { next: string | null }) {
  const [image, setImage] = useState("");
  const [error, setError] = useState("");
  const [expired, setExpired] = useState(false);
  const [loading, setLoading] = useState(false);
  const session = useRef<{ id: string; secret: string; expiresAt: number } | null>(null);

  const generate = useCallback(async () => {
    setLoading(true);
    setError("");
    setExpired(false);
    setImage("");
    session.current = null;
    try {
      const { id, secret, expiresAt } = await authApi.qrRequest();
      session.current = { id, secret, expiresAt: new Date(expiresAt).getTime() };
      setImage(await QRCode.toDataURL(`${window.location.origin}/qr-approve#${id}`, { width: 220, margin: 1, errorCorrectionLevel: "M" }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "สร้าง QR ไม่สำเร็จ");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- สร้าง QR ตอนเปิดแผง
    void generate();
  }, [generate]);

  useEffect(() => {
    if (!image) return;
    let stopped = false;
    const timer = window.setInterval(async () => {
      const current = session.current;
      if (!current || stopped) return;
      if (Date.now() > current.expiresAt + 130_000) {
        setExpired(true);
        return;
      }
      try {
        const result = await authApi.qrPoll(current.id, current.secret);
        if (stopped) return;
        if (result.status === "APPROVED") {
          stopped = true;
          saveSession(result.token, result.user);
          // full reload ให้ proxy.ts เห็น cookie
          window.location.href = safeNextPath(next, result.user.roles) ?? homeFor(result.user.roles);
        } else if (result.status === "EXPIRED") {
          setExpired(true);
        }
      } catch {
        /* เน็ตสะดุด - ลองใหม่รอบหน้า */
      }
    }, 2000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [image, next]);

  return (
    <div style={{ display: "grid", placeItems: "center", gap: 8, marginTop: 14 }}>
      {loading && <span className="muted">กำลังสร้าง QR…</span>}
      {image && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={image} alt="QR ล็อกอิน" width={220} height={220} style={{ opacity: expired ? 0.15 : 1 }} />
      )}
      <p className="muted" style={{ fontSize: 13, lineHeight: 1.7, textAlign: "center" }}>
        {expired
          ? "QR หมดอายุแล้ว"
          : "เปิดระบบนี้บนมือถือที่ล็อกอินอยู่ แล้วสแกน QR ด้วยกล้อง จากนั้นกดยืนยันบนมือถือ (ต้องล็อกอินมือถือไว้ก่อน)"}
      </p>
      <Notice tone="error">{error}</Notice>
      {(expired || error) && (
        <button type="button" className="primary" onClick={() => void generate()} disabled={loading}>
          สร้าง QR ใหม่
        </button>
      )}
    </div>
  );
}

// หน้าต่างซ้อนที่เปิดจากปุ่มเล็กในหน้า login - ปิดแล้วถอด panel ออก (หยุดถามผล/ไม่เก็บ QR ไว้)
export function QrLoginDialog({ open, next, onClose }: { open: boolean; next: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog ref={ref} onClose={onClose}>
      <button type="button" className="close" aria-label="ปิด" onClick={onClose}>
        <Icon name="x" />
      </button>
      <h2>ล็อกอินด้วย QR</h2>
      {open && <QrLoginPanel next={next} />}
    </dialog>
  );
}
