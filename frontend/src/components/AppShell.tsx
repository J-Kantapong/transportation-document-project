"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { Icon } from "./Icon";
import { FocusVehicleRow } from "./FocusVehicleRow";
import { OldJobFlowBar } from "./OldJobFlowBar";
import { ChangePasswordDialog } from "./ChangePasswordDialog";
import { MobileLoginDialog } from "./MobileLoginDialog";import {
  type RegistrationSubtask,
  NEW_VEHICLE_SUBTASKS,
  OTHER_SUBTASKS,
  MENU_CATEGORIES,
  REGISTRATION_CATEGORIES,
  TRANSFER_TYPES,
  YAMAHA_RELOCATION_SUBTASKS,
  plateSwapSubtasks,
} from "@/lib/categories";
import {
  type AuthUser,
  type UserRole,
  cacheUser,
  canAccessPage,
  clearSession,
  displayName,
  getCachedUser,
  getToken,
  initials,
  isOpenPath,
  PUBLIC_PATHS,
  ROLE_LABELS,
  saveSession,
  tokenHasRoles,
} from "@/lib/auth";
import { authApi } from "@/lib/auth-api";

interface Crumb {
  label: string;
  href?: string; // ไม่มี href = หัวข้อที่ไม่มีหน้าของตัวเอง (เช่น งานบัญชี)
}

// การสลับเลขแยกรถยนต์/มอเตอร์ไซค์ก่อน (ผู้ใช้ 2026-09-28) - รวมงานย่อยของทั้งสองประเภทไว้ค้นหา breadcrumb ในที่เดียว
const SUBTASKS_BY_CATEGORY: Record<string, RegistrationSubtask[]> = {
  "/registration/new-vehicle": NEW_VEHICLE_SUBTASKS,
  "/registration/plate-swap": [...plateSwapSubtasks("car"), ...plateSwapSubtasks("moto")],
  "/registration/yamaha-relocation": YAMAHA_RELOCATION_SUBTASKS,
  "/registration/transfer": TRANSFER_TYPES,
  "/registration/other": OTHER_SUBTASKS,
};

// หน้าย่อยใต้ขั้นตอนที่ควรขึ้นใน breadcrumb ด้วย (รับใบเสร็จ/ป้าย/เล่มแยกหน้ารถยนต์/มอเตอร์ไซค์ ผู้ใช้ 2026-09-25/26)
const DETAIL_CRUMBS: Record<string, string> = {
  "/registration/new-vehicle/receive-receipt/car": "รถยนต์",
  "/registration/new-vehicle/receive-receipt/moto": "มอเตอร์ไซค์",
  "/registration/new-vehicle/receive-plate/car": "รถยนต์",
  "/registration/new-vehicle/receive-plate/moto": "มอเตอร์ไซค์",
  "/registration/new-vehicle/receive-book/car": "รถยนต์",
  "/registration/new-vehicle/receive-book/moto": "มอเตอร์ไซค์",
  "/registration/plate-swap/car": "รถยนต์",
  "/registration/plate-swap/moto": "มอเตอร์ไซค์",
  "/registration/other/cancel-use/car": "รถยนต์",
  "/registration/other/cancel-use/moto": "มอเตอร์ไซค์",
  "/registration/other/move-out/car": "รถยนต์",
  "/registration/other/move-out/moto": "มอเตอร์ไซค์",
};

function within(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

function breadcrumbs(pathname: string): Crumb[] {
  if (pathname === "/") return [{ label: "ภาพรวม", href: "/" }];
  if (within(pathname, "/activity")) return [{ label: "ภาพรวมการทำงาน", href: "/activity" }];
  if (within(pathname, "/my-work")) return [{ label: "งานของฉัน", href: "/my-work" }];
  if (within(pathname, "/customers")) return [{ label: "ฐานข้อมูลลูกค้า", href: "/customers" }];
  if (within(pathname, "/vehicles")) return [{ label: "ค้นหารถ", href: "/vehicles" }];
  if (within(pathname, "/tools/photo-sheet")) return [{ label: "จัดรูปลง A4", href: "/tools/photo-sheet" }];
  if (within(pathname, "/delivery/report")) return [{ label: "ส่งงานลูกค้า", href: "/delivery" }, { label: "รายงานส่งงาน", href: "/delivery/report" }];
  if (within(pathname, "/delivery")) return [{ label: "ส่งงานลูกค้า", href: "/delivery" }, { label: "Delivery", href: "/delivery" }];
  if (within(pathname, "/accounting/billing")) return [{ label: "งานบัญชี" }, { label: "วางบิล", href: "/accounting/billing" }];
  if (within(pathname, "/accounting/quotations")) return [{ label: "งานบัญชี" }, { label: "ใบเสนอราคา", href: "/accounting/quotations" }];
  if (within(pathname, "/accounting/tax-invoices")) return [{ label: "งานบัญชี" }, { label: "ใบกำกับภาษี", href: "/accounting/tax-invoices" }];
  if (within(pathname, "/accounting/monthly")) return [{ label: "งานบัญชี" }, { label: "ส่งบัญชีประจำเดือน", href: "/accounting/monthly" }];
  if (within(pathname, "/hr/employees")) return [{ label: "ฝ่ายบุคคล" }, { label: "ทะเบียนพนักงาน", href: "/hr/employees" }];
  if (within(pathname, "/hr/payroll")) return [{ label: "ฝ่ายบุคคล" }, { label: "เงินเดือน", href: "/hr/payroll" }];
  if (within(pathname, "/hr/wht")) return [{ label: "งานบัญชี" }, { label: "Withholding Tax", href: "/hr/wht" }];
  if (within(pathname, "/hr/suppliers")) return [{ label: "งานบัญชี" }, { label: "Suppliers", href: "/hr/suppliers" }];
  if (within(pathname, "/admin/users")) return [{ label: "ผู้ดูแลระบบ" }, { label: "จัดการผู้ใช้", href: "/admin/users" }];
  if (within(pathname, "/admin/supplier-rates")) return [{ label: "ผู้ดูแลระบบ" }, { label: "ราคาซับจดต่างจังหวัด", href: "/admin/supplier-rates" }];
  if (within(pathname, "/portal")) return [{ label: "สถานะรถของคุณ", href: "/portal" }];
  const category = REGISTRATION_CATEGORIES.find((c) => within(pathname, c.href));
  if (!category) return [];
  const crumbs: Crumb[] = [{ label: category.title, href: category.href }];
  const subtask = SUBTASKS_BY_CATEGORY[category.href]?.find((s) => within(pathname, s.href));
  const detail = Object.entries(DETAIL_CRUMBS).find(([href]) => within(pathname, href));
  // ทั้งงานย่อยและหน้าย่อยต่างเป็นต้นทางของ pathname อยู่แล้ว จึงเรียงตามความลึกของ path เสมอ
  // (พบ 2026-09-28: การสลับเลขมีประเภทรถอยู่ "เหนือ" งานย่อย /plate-swap/car/old-new แต่เดิมดันงานย่อยขึ้นก่อน
  //  breadcrumb จึงขึ้นสลับกันเป็น "การสลับเลข / รถเก่า กับ รถใหม่ / รถยนต์" - ของรถจดใหม่ลึกกว่าจึงยังอยู่หลังเหมือนเดิม)
  const rest: Crumb[] = [];
  if (subtask) rest.push({ label: subtask.title, href: subtask.href });
  if (detail) rest.push({ label: detail[1], href: detail[0] });
  rest.sort((a, b) => (a.href ?? "").split("/").length - (b.href ?? "").split("/").length);
  return [...crumbs, ...rest];
}

// ทุกส่วนของ breadcrumb กดได้ (ผู้ใช้ 2026-09-24) ยกเว้นหน้าที่อยู่ตอนนี้ และหน้าที่บทบาทนี้เปิดไม่ได้
function Breadcrumb({ pathname, roles, home }: { pathname: string; roles: UserRole[]; home: string | null }) {
  const crumbs = breadcrumbs(pathname);
  const linkable = (href?: string): href is string => !!href && href !== pathname && canAccessPage(href, roles);
  return (
    <nav className="breadcrumb" aria-label="ตำแหน่งหน้า">
      {home && home !== pathname ? <Link href={home}>พื้นที่ทำงาน</Link> : "พื้นที่ทำงาน"}
      {crumbs.map((c, i) => {
        const last = i === crumbs.length - 1;
        const text = last ? <b>{c.label}</b> : c.label;
        return (
          <span key={c.label}>
            &nbsp;/&nbsp; {linkable(c.href) ? <Link href={c.href}>{text}</Link> : text}
          </span>
        );
      })}
    </nav>
  );
}

// เมนูแสดงตามบทบาท (สิทธิ์จริงอยู่ที่ backend + proxy.ts - ตรงนี้แค่ซ่อนเมนูที่ใช้ไม่ได้)
function NavLink({
  href,
  icon,
  label,
  pathname,
  exact,
  onClick,
}: {
  href: string;
  icon: Parameters<typeof Icon>[0]["name"];
  label: string;
  pathname: string;
  exact?: boolean;
  onClick: () => void;
}) {
  const active = exact ? pathname === href : pathname.startsWith(href);
  return (
    <Link href={href} className={`nav${active ? " active" : ""}`} onClick={onClick}>
      <Icon name={icon} />
      {label}
    </Link>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  // หน้า /tv (ใบกำกับจากลิงก์ในไลน์) ก็ไม่มีเมนูของระบบเหมือนหน้า login
  const isPublic = PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`)) || isOpenPath(pathname);

  // เมนูมือถือ: กด Escape ปิดได้ (a11y)
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => {
    if (isPublic || !getToken()) return;
    // แสดงชื่อจาก cache ทันที แล้วดึงข้อมูลสดจาก backend (ถ้า token หมดอายุ request() พาไปหน้า login เอง)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUser(getCachedUser());
    authApi
      .me()
      .then(({ user, token }) => {
        // Admin เปลี่ยนบทบาทระหว่างที่ล็อกอินอยู่ (พบ 2026-09-27): proxy.ts / หน้าแรก / บางหน้าอ่าน roles จาก token ที่ออก
        // ตอนล็อกอิน - เก็บ token ใหม่จาก backend แล้วโหลดหน้าใหม่ครั้งเดียว ทุกส่วนจะใช้สิทธิ์ล่าสุดตรงกัน
        // (โหลดใหม่เฉพาะเมื่อเก็บสำเร็จจริง กันวนโหลดไม่รู้จบถ้าตั้ง cookie ไม่ได้)
        if (token && !tokenHasRoles(getToken(), user.roles)) {
          saveSession(token, user);
          if (tokenHasRoles(getToken(), user.roles)) {
            window.location.reload();
            return;
          }
        }
        cacheUser(user);
        setUser(user);
      })
      .catch(() => {});
  }, [isPublic]);

  if (isPublic) return <>{children}</>;

  const roles: UserRole[] = user?.roles ?? [];
  const has = (...wanted: UserRole[]) => wanted.some((r) => roles.includes(r));
  const isCustomer = has("CUSTOMER");
  const close = () => setOpen(false);
  // ระหว่างยังไม่รู้ roles (โหลดครั้งแรก) ให้แสดงเมนูว่างไว้ก่อน ไม่กะพริบเมนูที่ไม่มีสิทธิ์
  const known = user !== null;
  const blocked = known && !canAccessPage(pathname, roles);
  // "พื้นที่ทำงาน" พาไปหน้าแรกของบทบาทนั้น - พนักงานที่ไม่มีหน้า / ให้เป็นข้อความเฉยๆ
  const home = !known ? null : canAccessPage("/", roles) ? "/" : isCustomer ? "/portal" : null;

  function logout() {
    clearSession();
    // full reload โดยตั้งใจ ให้ proxy.ts เห็นว่า cookie หายแล้วและล้าง state ทุกหน้า
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = "/login";
  }

  return (
    <>
      <aside className={open ? "open" : undefined}>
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
        {known && isCustomer && (
          <>
            <div className="label">ลูกค้า</div>
            <NavLink href="/portal" icon="car" label="สถานะรถของคุณ" pathname={pathname} onClick={close} />
          </>
        )}
        {known && !isCustomer && (
          <>
            <div className="label">พื้นที่ทำงาน</div>
            {has("ADMIN", "ACCOUNTANT") && (
              <NavLink href="/" icon="grid" label="ภาพรวม" pathname={pathname} exact onClick={close} />
            )}
            {has("ADMIN") && <NavLink href="/activity" icon="stack" label="ภาพรวมการทำงาน" pathname={pathname} onClick={close} />}
            {/* งานของฉัน (ผู้ใช้ 2026-10-13): งานติดขัด + ตัวช่วยตรวจ ของบทบาทตัวเอง - พนักงานทุกฝ่าย + ส่งของ */}
            <NavLink href="/my-work" icon="check" label="งานของฉัน" pathname={pathname} onClick={close} />
            {has("ADMIN", "STAFF_ENTRY", "STAFF_CAR", "STAFF_MOTO", "ACCOUNTANT") && (
              <>
                <NavLink href="/customers" icon="card" label="ฐานข้อมูลลูกค้า" pathname={pathname} onClick={close} />
                <NavLink href="/vehicles" icon="search" label="ค้นหารถ" pathname={pathname} onClick={close} />
                <NavLink href="/tools/photo-sheet" icon="stack" label="จัดรูปลง A4" pathname={pathname} onClick={close} />
              </>
            )}
            {has("ADMIN", "STAFF_ENTRY", "STAFF_CAR", "STAFF_MOTO", "ACCOUNTANT", "DELIVERY") && (
              <>
                <div className="label">ประเภทงานทะเบียน</div>
                {/* ซ่อนหมวดที่บทบาทนี้เปิดไม่ได้ (เช่น STAFF_ENTRY กับต่อภาษี) ไม่งั้นกดแล้ว proxy.ts เด้งกลับเงียบๆ (พบ 2026-09-27) */}
                {MENU_CATEGORIES.filter((category) => canAccessPage(category.href, roles)).map((category) => (
                  <NavLink
                    key={category.href}
                    href={category.href}
                    icon={category.icon}
                    label={category.title}
                    pathname={pathname}
                    onClick={close}
                  />
                ))}
              </>
            )}
            {/* ส่งงานลูกค้าเป็นขั้นร่วมของทุกงาน (รถจดใหม่ / สลับเลข / โอน / ต่อภาษี / งานอื่น) จึงเป็นเมนูหลัก ไม่อยู่ใต้จดทะเบียนรถใหม่ (ผู้ใช้ 2026-10-08)
                บัญชีเปิดได้เฉพาะรายงานส่งงาน (อ่านอย่างเดียว) */}
            {has("ADMIN", "STAFF_CAR", "STAFF_MOTO", "DELIVERY", "ACCOUNTANT") && (
              <>
                <div className="label">ส่งงานลูกค้า</div>
                {has("ADMIN", "STAFF_CAR", "STAFF_MOTO", "DELIVERY") && (
                  <NavLink href="/delivery" icon="move" label="Delivery (ส่งงาน)" pathname={pathname} exact onClick={close} />
                )}
                <NavLink href="/delivery/report" icon="stack" label="รายงานส่งงาน / ใบรวมทุกงาน" pathname={pathname} onClick={close} />
              </>
            )}
            {has("ADMIN", "ACCOUNTANT") && (
              <>
                <div className="label">งานบัญชี</div>
                {has("ADMIN", "ACCOUNTANT") && <NavLink href="/accounting/quotations" icon="stack" label="ใบเสนอราคา" pathname={pathname} onClick={close} />}
                {has("ADMIN", "ACCOUNTANT") && <NavLink href="/accounting/billing" icon="stack" label="วางบิล" pathname={pathname} onClick={close} />}
                {has("ADMIN", "ACCOUNTANT") && <NavLink href="/accounting/tax-invoices" icon="stack" label="ใบกำกับภาษี / 50 ทวิ" pathname={pathname} onClick={close} />}
                {/* Withholding Tax (50 ทวิ ที่บริษัทออก) + ทะเบียนผู้รับเงิน: เมนูอยู่งานบัญชี แต่สิทธิ์ยัง ADMIN เท่านั้น (ส่วนพนักงานอ่านเงินเดือน) - URL ยังเป็น /hr/... */}
                {has("ADMIN") && <NavLink href="/hr/wht" icon="stack" label="Withholding Tax" pathname={pathname} onClick={close} />}
                {has("ADMIN") && <NavLink href="/hr/suppliers" icon="users" label="Suppliers" pathname={pathname} onClick={close} />}
                {has("ADMIN") && <NavLink href="/accounting/monthly" icon="file-text" label="ส่งบัญชีประจำเดือน" pathname={pathname} onClick={close} />}
              </>
            )}
            {has("ADMIN") && (
              <>
                <div className="label">ฝ่ายบุคคล</div>
                <NavLink href="/hr/employees" icon="users" label="ทะเบียนพนักงาน" pathname={pathname} onClick={close} />
                <NavLink href="/hr/payroll" icon="stack" label="เงินเดือน" pathname={pathname} onClick={close} />
              </>
            )}
            {has("ADMIN") && (
              <>
                <div className="label">ผู้ดูแลระบบ</div>
                <NavLink href="/admin/users" icon="users" label="จัดการผู้ใช้" pathname={pathname} onClick={close} />
                <NavLink href="/admin/supplier-rates" icon="move" label="ราคาซับจดต่างจังหวัด" pathname={pathname} onClick={close} />
              </>
            )}
          </>
        )}
        <div className="aside-bottom">
          <div className="profile">
            <span className="avatar">{initials(user)}</span>
            <div style={{ minWidth: 0 }}>
              <div className="profile-name">{displayName(user) || "…"}</div>
              <div className="muted">{roles.map((r) => ROLE_LABELS[r]).join(" · ") || "กำลังโหลด"}</div>
            </div>
          </div>
          <div className="profile-actions">
            <button type="button" className="text-button" onClick={() => setQrOpen(true)}>
              ล็อกอินมือถือ
            </button>
            <button type="button" className="text-button" onClick={() => setPasswordOpen(true)}>
              เปลี่ยนรหัสผ่าน
            </button>
            <button type="button" className="text-button" onClick={logout}>
              ออกจากระบบ
            </button>
          </div>
        </div>
      </aside>
      <main>
        <header>
          <div className="screen-title">
            <button className="mobile-menu" aria-label="เปิดเมนู" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              <Icon name="menu" />
            </button>
            <Breadcrumb pathname={pathname} roles={roles} home={home} />
          </div>
          {/* มุมขวาบน (ผู้ใช้ 2026-09-23): ลูกค้าเห็นชื่อบริษัทที่ผูกไว้ ไม่มีบริษัท (พนักงาน) เห็นชื่อ-นามสกุลของตัวเอง
              คนละป้ายกัน - ชื่อบริษัทเป็นป้ายสีน้ำเงิน (status-badge) ส่วนชื่อผู้ใช้เป็นป้ายสีเทา (user-badge) */}
          {user &&
            (user.customerName ? (
              <span className="status-badge">{user.customerName}</span>
            ) : (
              <span className="user-badge">{user.name}</span>
            ))}
        </header>
        {blocked ? (
          <div className="content">
            <div className="empty-page">บัญชีของคุณไม่มีสิทธิ์ใช้งานหน้านี้</div>
          </div>
        ) : (
          <>
            <OldJobFlowBar />
            {children}
            <FocusVehicleRow />
          </>
        )}
      </main>
      <ChangePasswordDialog open={passwordOpen} onClose={() => setPasswordOpen(false)} />
      <MobileLoginDialog open={qrOpen} onClose={() => setQrOpen(false)} />
    </>
  );
}
