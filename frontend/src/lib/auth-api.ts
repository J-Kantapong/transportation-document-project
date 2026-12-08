import { request } from './api';
import type { AuthUser, UserRole, UserStatus } from './auth';

// ดู backend/src/auth (register/login/me), backend/src/admin-users, backend/src/portal

export type StaffRegisterInput = {
  kind: 'STAFF';
  name: string;
  displayName: string;
  email: string;
  phone: string;
  password: string;
  confirmPassword: string;
  requestedRole: UserRole;
};

export type CustomerRegisterInput = {
  kind: 'CUSTOMER';
  name: string;
  company: string;
  email: string;
  phone: string;
  password: string;
  confirmPassword: string;
};

export type PortalStepState = 'DONE' | 'CURRENT' | 'PENDING' | 'FAILED';

export interface PortalStep {
  key: string;
  title: string;
  state: PortalStepState;
  date: string | null;
  note: string | null;
}

export interface PortalVehicle {
  id: string;
  date: string;
  chassis: string;
  brandName: string;
  color: string | null;
  body: string | null;
  registrationProvince: string | null;
  plate: string | null;
  steps: PortalStep[];
  currentStep: string;
  deliveredDate: string | null;
  plateDeliveredDate: string | null;
  deliveryConfirmedAt: string | null;
}

export const authApi = {
  register: (data: StaffRegisterInput | CustomerRegisterInput) =>
    request<{ user: AuthUser }>('/api/auth/register', { method: 'POST', body: JSON.stringify(data) }),
  login: (email: string, password: string) =>
    request<{ token: string; user: AuthUser }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  // token = token ใหม่ที่มี roles ล่าสุด หมดอายุเวลาเดิม (AppShell เก็บแทนเมื่อ Admin เปลี่ยนบทบาท)
  me: () => request<{ user: AuthUser; token?: string }>('/api/auth/me'),
  // ล็อกอินมือถือด้วย QR (ผู้ใช้ 2026-12-08): qrCreate = เครื่องที่ล็อกอินอยู่ขอรหัสใช้ครั้งเดียว 2 นาที · qrRedeem = มือถือแลกรหัสเป็น token
  qrCreate: () => request<{ code: string; expiresAt: string }>('/api/auth/qr', { method: 'POST' }),
  qrRedeem: (code: string) =>
    request<{ token: string; user: AuthUser }>('/api/auth/qr/redeem', { method: 'POST', body: JSON.stringify({ code }) }),
  // หน้า login แสดง QR (ผู้ใช้ 2026-12-08): qrRequest/qrPoll = เครื่องที่ยังไม่ล็อกอิน · qrDescribe/qrApprove = มือถือที่ล็อกอินอยู่
  qrRequest: () => request<{ id: string; secret: string; expiresAt: string }>('/api/auth/qr/request', { method: 'POST' }),
  qrPoll: (id: string, secret: string) =>
    request<{ status: 'PENDING' | 'EXPIRED' } | { status: 'APPROVED'; token: string; user: AuthUser }>('/api/auth/qr/poll', {
      method: 'POST',
      body: JSON.stringify({ id, secret }),
    }),
  qrDescribe: (id: string) =>
    request<{ ip: string | null; device: string | null; createdAt: string }>('/api/auth/qr/request/describe', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  qrApprove: (id: string) => request<{ ok: true }>('/api/auth/qr/request/approve', { method: 'POST', body: JSON.stringify({ id }) }),
  changePassword: (data: { currentPassword: string; password: string; confirmPassword: string }) =>
    request<{ ok: true }>('/api/auth/change-password', { method: 'POST', body: JSON.stringify(data) }),

  // Admin
  listUsers: (status?: UserStatus) => request<{ users: AuthUser[] }>(`/api/admin/users${status ? `?status=${status}` : ''}`),
  updateUser: (id: string, data: { status?: UserStatus; roles?: UserRole[]; customerId?: string | null }) =>
    request<{ user: AuthUser }>(`/api/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),

  // Portal ลูกค้า
  portalCompany: () =>
    request<{ customer: { id: string; name: string; company: string | null; branch: string | null } }>('/api/portal/company'),
  portalVehicles: () => request<{ vehicles: PortalVehicle[] }>('/api/portal/vehicles'),
  portalConfirmDelivery: (vehicleId: string) =>
    request<{ vehicle: PortalVehicle }>(`/api/portal/vehicles/${vehicleId}/confirm-delivery`, { method: 'POST' }),
};
