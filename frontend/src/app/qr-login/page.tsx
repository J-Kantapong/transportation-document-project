"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
import { Notice } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { clearSession, homeFor, saveSession } from "@/lib/auth";
import { authApi } from "@/lib/auth-api";

// หน้าที่มือถือเปิดจาก QR ล็อกอิน (ผู้ใช้ 2026-12-08): อ่านรหัสจากหลัง # ของลิงก์ -> แลกเป็น token (POST) -> เข้าหน้าแรกของบทบาท
export default function QrLoginPage() {
  const [error, setError] = useState("");
  const started = useRef(false); // กัน React strict mode แลกรหัสสองรอบ (รหัสใช้ได้ครั้งเดียว)

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const code = window.location.hash.replace(/^#/, "");
    // ลบรหัสออกจากแถบที่อยู่/ประวัติทันที
    window.history.replaceState(null, "", window.location.pathname);
    if (!code) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setError("ไม่พบรหัส QR กรุณาสแกน QR ใหม่จากหน้าเว็บบนคอมพิวเตอร์");
      return;
    }
    authApi
      .qrRedeem(code)
      .then(({ token, user }) => {
        clearSession();
        saveSession(token, user);
        // full reload ให้ proxy.ts เห็น cookie
        window.location.href = homeFor(user.roles);
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : "ล็อกอินด้วย QR ไม่สำเร็จ"));
  }, []);

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="brand">
          <div className="mark">
            <Icon name="card" />
          </div>
          <div>
            <strong>
              ทะเบียน<span style={{ color: "#2854d9" }}>.</span>
            </strong>
            <small>TRANSPORT WORKSPACE</small>
          </div>
        </div>
        <h1>ล็อกอินด้วย QR</h1>
        {error ? (
          <>
            <Notice tone="error">{error}</Notice>
            <div className="auth-footer">
              <Link href="/login">เข้าสู่ระบบด้วยอีเมลและรหัสผ่าน</Link>
            </div>
          </>
        ) : (
          <p>กำลังเข้าสู่ระบบ…</p>
        )}
      </div>
    </div>
  );
}
