"use client";

import QRCode from "qrcode";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "@/lib/api";
import { authApi } from "@/lib/auth-api";
import { Icon } from "./Icon";
import { Notice } from "./ui";

// ล็อกอินมือถือด้วย QR (ผู้ใช้ 2026-12-08): เครื่องที่ล็อกอินอยู่แสดง QR -> มือถือสแกนด้วยกล้อง -> เข้าบัญชีเดียวกันโดยไม่ต้องพิมพ์รหัสผ่าน
// รหัสใน QR ใช้ได้ครั้งเดียวและหมดใน 2 นาที (backend: POST /api/auth/qr) ฝังไว้หลัง # ของลิงก์ จึงไม่ไปอยู่ใน log ของเซิร์ฟเวอร์
export function MobileLoginDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [image, setImage] = useState("");
  const [expiresAt, setExpiresAt] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const generate = useCallback(async () => {
    setLoading(true);
    setError("");
    setImage("");
    try {
      const { code, expiresAt: expires } = await authApi.qrCreate();
      const url = `${window.location.origin}/qr-login#${code}`;
      setImage(await QRCode.toDataURL(url, { width: 260, margin: 1, errorCorrectionLevel: "M" }));
      setExpiresAt(new Date(expires).getTime());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "สร้าง QR ไม่สำเร็จ");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      void generate();
    } else if (!open && dialog.open) {
      dialog.close();
      setImage(""); // ปิดแล้วไม่เก็บ QR ไว้ในหน้า
    }
  }, [open, generate]);

  useEffect(() => {
    if (!open || !expiresAt) return;
    const tick = () => setSecondsLeft(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [open, expiresAt]);

  const expired = Boolean(image) && secondsLeft === 0;

  return (
    <dialog ref={ref} onClose={onClose}>
      <button type="button" className="close" aria-label="ปิด" onClick={onClose}>
        <Icon name="x" />
      </button>
      <h2>ล็อกอินมือถือ</h2>
      <p className="muted" style={{ fontSize: 13, lineHeight: 1.7, marginBottom: 12 }}>
        เปิดกล้องมือถือสแกน QR นี้ จะเข้าสู่ระบบด้วยบัญชีของคุณโดยไม่ต้องพิมพ์รหัสผ่าน · QR ใช้ได้ครั้งเดียวและหมดอายุใน 2 นาที
        อย่าให้ผู้อื่นสแกน
      </p>
      <div style={{ display: "grid", placeItems: "center", minHeight: 270 }}>
        {loading && <span className="muted">กำลังสร้าง QR…</span>}
        {image && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={image} alt="QR ล็อกอินมือถือ" width={260} height={260} style={{ opacity: expired ? 0.15 : 1 }} />
        )}
      </div>
      {image && (
        <p className="muted" style={{ textAlign: "center", marginTop: 8 }}>
          {expired ? "QR หมดอายุแล้ว" : `หมดอายุใน ${secondsLeft} วินาที`}
        </p>
      )}
      <Notice tone="error">{error}</Notice>
      <div className="form-actions">
        <button type="button" className="primary" onClick={() => void generate()} disabled={loading}>
          สร้าง QR ใหม่
        </button>
      </div>
    </dialog>
  );
}
