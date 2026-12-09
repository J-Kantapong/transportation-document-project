import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service.js';
import { AttemptLimiter, waitMinutes } from './attempt-limiter.js';
import { authSecret, TOKEN_TTL_SECONDS } from './auth-config.js';
import { type PublicUser, toPublicUser, USER_SELECT } from './auth.types.js';
import { resignToken, signToken } from './jwt.js';
import { hashPassword, verifyPassword } from './password.js';

const bad = (error: string) => new BadRequestException({ error });
const tooMany = (error: string) => new HttpException({ error }, HttpStatus.TOO_MANY_REQUESTS);

// จำกัดการเดารหัสผ่าน (พบ 2026-09-27): ผิด 5 ครั้งใน 15 นาทีจากอีเมล + IP เดียวกัน = รอจนครบ 15 นาที
// สมัครได้ 20 ครั้งต่อชั่วโมงต่อ IP (สมัครทุกครั้งคำนวณ scrypt + บอกได้ว่าอีเมลไหนมีบัญชีแล้ว)
// เผื่อพนักงานทั้งออฟฟิศสมัครพร้อมกันผ่าน IP เดียว (NAT) - ครั้งที่ข้อมูลไม่ครบไม่นับ
export const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60_000;
export const REGISTER_MAX_PER_IP = 20;
const REGISTER_WINDOW_MS = 60 * 60_000;
// ล็อกอินมือถือด้วย QR (ผู้ใช้ 2026-12-08): รหัสใช้ได้ครั้งเดียว อายุ 2 นาที / แลกรหัสผิด 20 ครั้งใน 15 นาทีต่อ IP = รอ
export const QR_TTL_MS = 2 * 60_000;
export const QR_REDEEM_MAX_FAILURES = 20;
export const QR_REQUEST_MAX_PER_IP = 30; // ขอ QR จากหน้า login ต่อ IP ต่อ 15 นาที
const hashCode = (code: string) => createHash('sha256').update(code).digest('hex');

// hash หลอกรูปแบบเดียวกับของจริง: อีเมลที่ไม่มีในระบบก็คำนวณ scrypt เท่ากัน จับเวลาตอบแล้วเดาไม่ได้ว่าอีเมลไหนมีบัญชี
const DUMMY_HASH = `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`;

const text = (max: number) => z.string().trim().max(max, `ข้อความยาวเกิน ${max} ตัวอักษร`);
const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(250)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'กรุณาตรวจสอบอีเมล');
const password = z.string().min(8, 'รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร').max(200, 'รหัสผ่านยาวเกินไป');

// ช่องสมัครสมาชิก (ผู้ใช้ตกลง 2026-09-22): พนักงาน = ชื่อ-นามสกุล, ชื่อเล่น (ไม่บังคับ), อีเมล, เบอร์โทร, รหัสผ่าน x2,
// ตำแหน่งที่ขอ | ลูกค้า = ชื่อผู้ติดต่อ, บริษัท/ร้าน, เบอร์โทร, อีเมล, รหัสผ่าน x2 - ไม่ขอเลขบัตรประชาชน
const base = {
  name: text(250).min(1, 'กรุณากรอกชื่อ'),
  email,
  phone: text(50).min(1, 'กรุณากรอกเบอร์โทรศัพท์'),
  password,
  confirmPassword: z.string(),
};
const RegisterSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('STAFF'),
      displayName: text(100).optional(),
      requestedRole: z.enum(['STAFF_ENTRY', 'STAFF_CAR', 'STAFF_MOTO', 'ACCOUNTANT', 'DELIVERY'], { message: 'กรุณาเลือกตำแหน่งที่ขอ' }),
      ...base,
    }),
    z.object({ kind: z.literal('CUSTOMER'), company: text(250).min(1, 'กรุณากรอกชื่อบริษัท/ร้าน'), ...base }),
  ])
  .refine((v) => v.password === v.confirmPassword, { message: 'รหัสผ่านทั้งสองช่องไม่ตรงกัน' });

const QrRedeemSchema = z.object({ code: z.string().trim().min(20, 'รหัส QR ไม่ถูกต้อง').max(100, 'รหัส QR ไม่ถูกต้อง') });

const QrIdSchema = z.object({ id: z.string().trim().min(10, 'QR ไม่ถูกต้อง').max(60, 'QR ไม่ถูกต้อง') });
const QrPollSchema = QrIdSchema.extend({ secret: z.string().trim().min(20, 'QR ไม่ถูกต้อง').max(100, 'QR ไม่ถูกต้อง') });

const LoginSchema = z.object({ email, password: z.string().min(1, 'กรุณากรอกรหัสผ่าน') });

const ChangePasswordSchema = z
  .object({ currentPassword: z.string().min(1, 'กรุณากรอกรหัสผ่านเดิม'), password, confirmPassword: z.string() })
  .refine((v) => v.password === v.confirmPassword, { message: 'รหัสผ่านทั้งสองช่องไม่ตรงกัน' });

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw bad(result.error.issues[0]?.message ?? 'กรุณาตรวจสอบข้อมูล');
  return result.data;
}

@Injectable()
export class AuthService {
  private readonly secret = authSecret();
  private readonly loginFailures = new AttemptLimiter(LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS);
  private readonly registrations = new AttemptLimiter(REGISTER_MAX_PER_IP, REGISTER_WINDOW_MS);

  private readonly qrRequests = new AttemptLimiter(QR_REQUEST_MAX_PER_IP, LOGIN_WINDOW_MS);
  private readonly qrFailures = new AttemptLimiter(QR_REDEEM_MAX_FAILURES, LOGIN_WINDOW_MS);

  constructor(private readonly prisma: PrismaService) {}

  // ip = clientIp() ของคำขอ (auth.controller.ts) - ว่าง = ไม่รู้ IP (เช่น script) ไม่จำกัด
  async register(body: unknown, ip = ''): Promise<{ user: PublicUser }> {
    const dto = parse(RegisterSchema, body);
    if (ip) {
      const wait = this.registrations.blockedFor(ip);
      if (wait > 0) throw tooMany(`สมัครจากเครื่องนี้หลายครั้งเกินไป กรุณารอ ${waitMinutes(wait)} นาทีแล้วลองใหม่`);
      this.registrations.hit(ip);
    }
    const exists = await this.prisma.user.findUnique({ where: { email: dto.email }, select: { id: true } });
    if (exists) throw bad('อีเมลนี้ถูกใช้สมัครแล้ว');

    const user = await this.prisma.user.create({
      data: {
        email: dto.email,
        passwordHash: await hashPassword(dto.password),
        name: dto.name,
        phone: dto.phone,
        displayName: dto.kind === 'STAFF' ? dto.displayName || null : null,
        requestedRole: dto.kind === 'STAFF' ? dto.requestedRole : 'CUSTOMER',
        requestedCompany: dto.kind === 'CUSTOMER' ? dto.company : null,
        status: 'PENDING',
        roles: [],
      },
      select: USER_SELECT,
    });
    return { user: toPublicUser(user) };
  }

  async login(body: unknown, ip = ''): Promise<{ token: string; user: PublicUser }> {
    const dto = parse(LoginSchema, body);
    // ตรวจก่อนดูรหัสผ่าน: ถูกจำกัดอยู่ก็ไม่บอกว่ารหัสที่ลองครั้งนี้ถูกหรือผิด
    const key = `${dto.email}|${ip}`;
    const wait = this.loginFailures.blockedFor(key);
    if (wait > 0) throw tooMany(`ลองเข้าสู่ระบบผิดหลายครั้งเกินไป กรุณารอ ${waitMinutes(wait)} นาทีแล้วลองใหม่`);
    // นับก่อนตรวจรหัส กันยิงพร้อมกันหลายคำขอ: ถ้านับหลัง await ทุกคำขอที่มาพร้อมกันผ่านการตรวจด้านบนไปหมด - รหัสถูกค่อยล้าง
    this.loginFailures.hit(key);

    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: { ...USER_SELECT, passwordHash: true },
    });
    const valid = await verifyPassword(dto.password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !valid) throw new UnauthorizedException({ error: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง' });
    this.loginFailures.reset(key);
    if (user.status === 'PENDING') throw new ForbiddenException({ error: 'บัญชีนี้ยังรอผู้ดูแลระบบอนุมัติ' });
    if (user.status === 'REJECTED') throw new ForbiddenException({ error: 'บัญชีนี้ไม่ได้รับการอนุมัติ กรุณาติดต่อผู้ดูแลระบบ' });
    if (user.status === 'DISABLED') throw new ForbiddenException({ error: 'บัญชีนี้ถูกระงับการใช้งาน กรุณาติดต่อผู้ดูแลระบบ' });
    if (user.roles.length === 0) throw new ForbiddenException({ error: 'บัญชีนี้ยังไม่ได้รับบทบาท กรุณาติดต่อผู้ดูแลระบบ' });

    const { passwordHash: _hash, ...rest } = user;
    return { token: signToken(user.id, user.roles, this.secret, TOKEN_TTL_SECONDS), user: toPublicUser(rest) };
  }

  // ส่ง token ที่มี roles ล่าสุดกลับไปด้วย (พบ 2026-09-27): หน้าเว็บ (proxy.ts, หน้าแรก) เลือกหน้าจาก roles ใน token
  // ที่ออกตอนล็อกอิน ถ้า Admin เปลี่ยนบทบาทระหว่างวัน AppShell จะเก็บ token นี้แทน - หมดอายุเวลาเดิม ไม่ต่ออายุการล็อกอิน
  async me(userId: string, tokenExp?: number): Promise<{ user: PublicUser; token: string }> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: USER_SELECT });
    if (!user) throw new UnauthorizedException({ error: 'กรุณาเข้าสู่ระบบ' });
    const token = tokenExp
      ? resignToken(user.id, user.roles, this.secret, tokenExp)
      : signToken(user.id, user.roles, this.secret, TOKEN_TTL_SECONDS);
    return { user: toPublicUser(user), token };
  }

  async changePassword(userId: string, body: unknown): Promise<{ ok: true }> {
    const dto = parse(ChangePasswordSchema, body);
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
    if (!user || !(await verifyPassword(dto.currentPassword, user.passwordHash))) throw bad('รหัสผ่านเดิมไม่ถูกต้อง');
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(dto.password) } });
    return { ok: true };
  }

  // ผู้ใช้ที่ล็อกอินอยู่ขอรหัส QR ให้มือถือ (ใช้ได้ครั้งเดียว 2 นาที) - เก็บแค่ hash ลงฐานข้อมูล รหัสจริงอยู่ใน QR เท่านั้น
  async createQrLogin(userId: string): Promise<{ code: string; expiresAt: string }> {
    const code = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + QR_TTL_MS);
    // รหัสเก่าที่หมดอายุ/ใช้แล้วลบทิ้ง (ตารางไม่โต) + ของผู้ใช้คนนี้ที่ยังไม่ใช้ถูกยกเลิก เหลือ QR ล่าสุดใบเดียว
    await this.prisma.$transaction([
      this.prisma.loginQrCode.deleteMany({
        where: { OR: [{ expiresAt: { lt: new Date() } }, { userId, usedAt: null }] },
      }),
      this.prisma.loginQrCode.create({ data: { codeHash: hashCode(code), userId, expiresAt } }),
    ]);
    return { code, expiresAt: expiresAt.toISOString() };
  }

  // มือถือส่งรหัสจาก QR มาแลกเป็น token (เส้นทางสาธารณะ ใช้ POST เพื่อไม่ให้ตัวพรีวิวลิงก์ใช้รหัสทิ้ง)
  async redeemQrLogin(body: unknown, ip = ''): Promise<{ token: string; user: PublicUser }> {
    const dto = parse(QrRedeemSchema, body);
    if (ip) {
      const wait = this.qrFailures.blockedFor(ip);
      if (wait > 0) throw tooMany(`ลองสแกนผิดหลายครั้งเกินไป กรุณารอ ${waitMinutes(wait)} นาทีแล้วลองใหม่`);
    }
    const invalid = () => {
      if (ip) this.qrFailures.hit(ip);
      return new UnauthorizedException({ error: 'QR นี้หมดอายุหรือถูกใช้ไปแล้ว กรุณาขอ QR ใหม่จากหน้าเว็บบนคอมพิวเตอร์' });
    };
    const codeHash = hashCode(dto.code);
    // ใช้ updateMany แบบมีเงื่อนไข = สองเครื่องแย่งกันสแกน มีเครื่องเดียวที่ได้ (count 1)
    const claimed = await this.prisma.loginQrCode.updateMany({
      where: { codeHash, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    if (claimed.count !== 1) throw invalid();
    const row = await this.prisma.loginQrCode.findUnique({ where: { codeHash }, select: { userId: true } });
    const user = row ? await this.prisma.user.findUnique({ where: { id: row.userId }, select: USER_SELECT }) : null;
    if (!user || user.status !== 'APPROVED' || user.roles.length === 0) throw invalid();
    return { token: signToken(user.id, user.roles, this.secret, TOKEN_TTL_SECONDS), user: toPublicUser(user) };
  }

  // --- หน้า login ขอ QR ให้มือถือที่ล็อกอินอยู่ยืนยัน ---
  // เครื่องที่ยังไม่ล็อกอินเรียก (สาธารณะ จำกัดต่อ IP) ได้ id (ใส่ใน QR) + secret (เก็บในเครื่องนั้น ใช้รอผลและแลก token)
  async createQrRequest(ip = '', agent = ''): Promise<{ id: string; secret: string; expiresAt: string }> {
    if (ip) {
      const wait = this.qrRequests.blockedFor(ip);
      if (wait > 0) throw tooMany(`ขอ QR หลายครั้งเกินไป กรุณารอ ${waitMinutes(wait)} นาทีแล้วลองใหม่`);
      this.qrRequests.hit(ip);
    }
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + QR_TTL_MS);
    await this.prisma.loginQrRequest.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 60 * 60_000) } } });
    const row = await this.prisma.loginQrRequest.create({
      data: { secretHash: hashCode(secret), requestedIp: ip || null, requestedAgent: agent.slice(0, 200) || null, expiresAt },
      select: { id: true },
    });
    return { id: row.id, secret, expiresAt: expiresAt.toISOString() };
  }

  // มือถือที่ล็อกอินอยู่เปิดหน้ายืนยันแล้วดูว่าคำขอมาจากไหน (กันถูกหลอกให้สแกน QR ของคนอื่น)
  async describeQrRequest(body: unknown): Promise<{ ip: string | null; device: string | null; createdAt: string }> {
    const { id } = parse(QrIdSchema, body);
    const row = await this.prisma.loginQrRequest.findUnique({ where: { id } });
    if (!row || row.claimedAt || row.approvedUserId || row.expiresAt <= new Date()) {
      throw bad('QR นี้หมดอายุหรือถูกใช้ไปแล้ว กรุณาให้ผู้ขอสร้าง QR ใหม่');
    }
    return { ip: row.requestedIp, device: row.requestedAgent, createdAt: row.createdAt.toISOString() };
  }

  async approveQrRequest(userId: string, body: unknown): Promise<{ ok: true }> {
    const { id } = parse(QrIdSchema, body);
    const done = await this.prisma.loginQrRequest.updateMany({
      where: { id, approvedUserId: null, claimedAt: null, expiresAt: { gt: new Date() } },
      data: { approvedUserId: userId, approvedAt: new Date() },
    });
    if (done.count !== 1) throw bad('QR นี้หมดอายุหรือถูกใช้ไปแล้ว กรุณาให้ผู้ขอสร้าง QR ใหม่');
    return { ok: true };
  }

  // เครื่องที่ขอ QR ถามผลทุกไม่กี่วินาที: PENDING / EXPIRED / ได้ token (แลกได้ครั้งเดียว)
  async pollQrRequest(body: unknown): Promise<{ status: 'PENDING' | 'EXPIRED' } | { status: 'APPROVED'; token: string; user: PublicUser }> {
    const dto = parse(QrPollSchema, body);
    const row = await this.prisma.loginQrRequest.findUnique({ where: { id: dto.id } });
    if (!row || row.secretHash !== hashCode(dto.secret) || row.claimedAt || (!row.approvedUserId && row.expiresAt <= new Date())) {
      return { status: 'EXPIRED' };
    }
    if (!row.approvedUserId) return { status: 'PENDING' };
    const claimed = await this.prisma.loginQrRequest.updateMany({
      where: { id: row.id, claimedAt: null, approvedUserId: { not: null } },
      data: { claimedAt: new Date() },
    });
    if (claimed.count !== 1) return { status: 'EXPIRED' };
    // อนุมัติแล้วแต่รอแลก token นานเกิน 2 นาทีหลังกดยืนยัน = ไม่ให้เข้า
    if (!row.approvedAt || Date.now() - row.approvedAt.getTime() > QR_TTL_MS) return { status: 'EXPIRED' };
    const user = await this.prisma.user.findUnique({ where: { id: row.approvedUserId }, select: USER_SELECT });
    if (!user || user.status !== 'APPROVED' || user.roles.length === 0) return { status: 'EXPIRED' };
    return { status: 'APPROVED', token: signToken(user.id, user.roles, this.secret, TOKEN_TTL_SECONDS), user: toPublicUser(user) };
  }
}
