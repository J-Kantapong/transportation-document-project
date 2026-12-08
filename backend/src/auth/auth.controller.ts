import { Body, Controller, Get, HttpCode, Logger, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { clientIp, describeIpHeaders } from './attempt-limiter.js';
import { AuthService } from './auth.service.js';
import type { RequestUser } from './auth.types.js';
import { CurrentUser } from './current-user.decorator.js';

// สิทธิ์: register/login เปิดสาธารณะ ที่เหลือต้องล็อกอิน (ดู access-policy.ts)
@Controller('api/auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);
  private ipHeadersLogged = false;

  constructor(private readonly authService: AuthService) {}

  @Post('register')
  register(@Body() body: unknown, @Req() req: Request) {
    return this.authService.register(body, this.ip(req));
  }

  @Post('login')
  @HttpCode(200)
  login(@Body() body: unknown, @Req() req: Request) {
    return this.authService.login(body, this.ip(req));
  }

  // IP ที่ใช้จำกัดจำนวนครั้ง - log รูปแบบ header ของ proxy ครั้งแรกหลังเปิดเครื่อง (ไม่มีตัว IP) ไว้ตรวจว่า clientIp เลือกถูกชั้น
  private ip(req: Request) {
    if (!this.ipHeadersLogged) {
      this.ipHeadersLogged = true;
      this.logger.log(`header IP ของคำขอแรก: ${describeIpHeaders(req)}`);
    }
    return clientIp(req);
  }

  // ล็อกอินมือถือด้วย QR: qr = ผู้ที่ล็อกอินอยู่ขอรหัส · qr/redeem = มือถือแลกรหัส (สาธารณะ จำกัดจำนวนครั้งตาม IP)
  @Post('qr')
  @HttpCode(200)
  createQr(@CurrentUser() user: RequestUser) {
    return this.authService.createQrLogin(user.id);
  }

  @Post('qr/redeem')
  @HttpCode(200)
  redeemQr(@Body() body: unknown, @Req() req: Request) {
    return this.authService.redeemQrLogin(body, this.ip(req));
  }

  // หน้า login แสดง QR: request/poll สาธารณะ (ตรวจ secret) · request/describe + request/approve ต้องล็อกอินอยู่ (มือถือที่สแกน)
  @Post('qr/request')
  @HttpCode(200)
  createQrRequest(@Req() req: Request) {
    return this.authService.createQrRequest(this.ip(req), String(req.headers['user-agent'] ?? ''));
  }

  @Post('qr/poll')
  @HttpCode(200)
  pollQr(@Body() body: unknown) {
    return this.authService.pollQrRequest(body);
  }

  @Post('qr/request/describe')
  @HttpCode(200)
  describeQr(@Body() body: unknown) {
    return this.authService.describeQrRequest(body);
  }

  @Post('qr/request/approve')
  @HttpCode(200)
  approveQr(@CurrentUser() user: RequestUser, @Body() body: unknown) {
    return this.authService.approveQrRequest(user.id, body);
  }

  @Get('me')
  me(@CurrentUser() user: RequestUser) {
    return this.authService.me(user.id, user.tokenExp);
  }

  @Post('change-password')
  @HttpCode(200)
  changePassword(@CurrentUser() user: RequestUser, @Body() body: unknown) {
    return this.authService.changePassword(user.id, body);
  }
}
