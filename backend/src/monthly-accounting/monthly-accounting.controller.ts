import { Body, Controller, Get, Param, Patch, Post, StreamableFile, UploadedFile, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import type { UploadedReceiptFile } from '../receipts/receipts.service.js';
import { MAX_ACCOUNTING_FILE_BYTES, MAX_FILES_PER_UPLOAD, MonthlyAccountingService } from './monthly-accounting.service.js';

// ชุดส่งบัญชีประจำเดือน (ผู้ใช้ 2026-12-09) - ADMIN เท่านั้น (access-policy.ts) เพราะหน้าเดียวกันรวมเงินเดือนพนักงาน
@Controller('api/monthly-accounting')
export class MonthlyAccountingController {
  constructor(private readonly service: MonthlyAccountingService) {}

  @Get('months/:month')
  getMonth(@Param('month') month: string) {
    return this.service.getMonth(month);
  }

  @Post('months/:month/send')
  send(@Param('month') month: string, @Body() body: { note?: unknown }) {
    return this.service.send(month, body ?? {});
  }

  @Post('months/:month/unsend')
  unsend(@Param('month') month: string, @Body() body: { remark?: unknown }) {
    return this.service.unsend(month, body ?? {});
  }

  // multipart: files (รูป/PDF หลายไฟล์) -> AI อ่านเบื้องหลัง
  @Post('months/:month/purchase-bills/upload')
  @UseInterceptors(FilesInterceptor('files', MAX_FILES_PER_UPLOAD, { limits: { fileSize: MAX_ACCOUNTING_FILE_BYTES } }))
  uploadBills(@Param('month') month: string, @UploadedFiles() files: UploadedReceiptFile[] | undefined) {
    return this.service.uploadBills(month, files);
  }

  // multipart: ช่องข้อมูลบิล + file (ไม่บังคับ) - กรอกเอง ไม่ให้ AI อ่าน
  @Post('months/:month/purchase-bills')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_ACCOUNTING_FILE_BYTES, files: 1 } }))
  createBill(@Param('month') month: string, @Body() body: Record<string, unknown>, @UploadedFile() file: UploadedReceiptFile | undefined) {
    return this.service.createManualBill(month, body ?? {}, file);
  }

  @Patch('purchase-bills/:id')
  updateBill(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.service.updateBill(id, body ?? {});
  }

  @Post('purchase-bills/:id/cancel')
  cancelBill(@Param('id') id: string, @Body() body: { remark?: unknown }) {
    return this.service.cancelBill(id, body ?? {});
  }

  @Post('purchase-bills/:id/reread')
  rereadBill(@Param('id') id: string) {
    return this.service.rereadBill(id);
  }

  @Get('purchase-bills/:id/file')
  async billFile(@Param('id') id: string) {
    const { data, mimeType, fileName } = await this.service.billFile(id);
    return new StreamableFile(data, { type: mimeType, disposition: `inline; filename="${encodeURIComponent(fileName)}"` });
  }

  // multipart: category, title, note + file (ไม่บังคับ)
  @Post('months/:month/documents')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_ACCOUNTING_FILE_BYTES, files: 1 } }))
  createDocument(@Param('month') month: string, @Body() body: Record<string, unknown>, @UploadedFile() file: UploadedReceiptFile | undefined) {
    return this.service.createDocument(month, body ?? {}, file);
  }

  @Patch('documents/:id')
  updateDocument(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.service.updateDocument(id, body ?? {});
  }

  @Post('documents/:id/cancel')
  cancelDocument(@Param('id') id: string, @Body() body: { remark?: unknown }) {
    return this.service.cancelDocument(id, body ?? {});
  }

  @Get('documents/:id/file')
  async documentFile(@Param('id') id: string) {
    const { data, mimeType, fileName } = await this.service.documentFile(id);
    return new StreamableFile(data, { type: mimeType, disposition: `inline; filename="${encodeURIComponent(fileName)}"` });
  }
}
