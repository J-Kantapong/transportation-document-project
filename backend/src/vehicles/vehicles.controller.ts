import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import type { CreateVehiclesDto } from './dto/create-vehicles.dto.js';
import type { UpdateTransferNoticeDto } from './dto/update-transfer-notice.dto.js';
import type { CorrectTransferNoticeDto } from './dto/correct-transfer-notice.dto.js';
import type { UpdateInspectionSentDto } from './dto/update-inspection-sent.dto.js';
import type { CorrectInspectionSentDto } from './dto/correct-inspection-sent.dto.js';
import type { CancelInspectionSentDto } from './dto/cancel-inspection-sent.dto.js';
import type { UpdateInspectionResultDto } from './dto/update-inspection-result.dto.js';
import type { CorrectInspectionResultDto } from './dto/correct-inspection-result.dto.js';
import type { UpdateVehicleDto } from './dto/update-vehicle.dto.js';
import type { DeleteVehicleDto } from './dto/delete-vehicle.dto.js';
import { VehiclesService } from './vehicles.service.js';
import { AfterTransferService } from './after-transfer.service.js';

@Controller('api/vehicles')
export class VehiclesController {
  constructor(
    private readonly vehiclesService: VehiclesService,
    private readonly afterTransfer: AfterTransferService,
  ) {}

  @Get()
  findAll(
    @Query('q') q?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('offset') offset?: string,
    @Query('limit') limit?: string,
  ) {
    return this.vehiclesService.findAll({ q, from, to, offset, limit });
  }

  @Post()
  create(@Body() body: CreateVehiclesDto) {
    return this.vehiclesService.createBatch(body);
  }

  // ยื่นเอกสารจดทะเบียน (Step 4): คิวรถที่ยื่นได้ ณ วันที่ยื่น (submitDate ค.ศ. YYYY-MM-DD, ไม่ส่ง = วันนี้)
  @Get('submission-queue')
  async submissionQueue(@Query('submitDate') submitDate?: string) {
    return { vehicles: await this.vehiclesService.findSubmissionQueue(submitDate) };
  }

  // ยื่นเอกสารจดทะเบียน (Step 4): ค้นหาด้วยเลขตัวถังเพื่อดูว่าทำไมรถคันนั้นไม่อยู่ในคิว (submitBlockReason)
  @Get('search')
  async search(@Query('chassis') chassis = '', @Query('submitDate') submitDate?: string) {
    return { vehicles: await this.vehiclesService.searchByChassis(chassis, submitDate) };
  }

  // หน้าคีย์รถ: รุ่นที่รู้จักของเลขตัวถังนี้ (ยี่ห้อ / CC / ประเภทรถ ที่เคยคีย์) - ดู VehiclesService.knownModel
  @Get('known-model')
  knownModel(@Query('chassis') chassis?: string, @Query('excludeId') excludeId?: string) {
    return this.vehiclesService.knownModel(chassis, excludeId);
  }

  @Post('lookup-by-chassis')
  lookupByChassis(@Body() body: { chassisList?: unknown; submitDate?: unknown }) {
    const chassisList = Array.isArray(body?.chassisList) ? body.chassisList.filter((c): c is string => typeof c === 'string') : [];
    return this.vehiclesService.lookupByChassis(chassisList, typeof body?.submitDate === 'string' ? body.submitDate : undefined);
  }

  // รถที่ถูกลบไว้ + กู้คืน (ADMIN เท่านั้น - ดู auth/access-policy.ts) ต้องประกาศก่อน ':id' ไม่งั้นถูกจับเป็น id
  @Get('deleted')
  async findDeleted() {
    return { vehicles: await this.vehiclesService.findDeleted() };
  }

  @Post(':id/restore')
  restoreVehicle(@Param('id') id: string) {
    return this.vehiclesService.restoreVehicle(id);
  }

  @Patch(':id')
  updateVehicle(@Param('id') id: string, @Body() body: UpdateVehicleDto) {
    return this.vehiclesService.updateVehicle(id, body);
  }

  // ลบข้อมูลรถ (ซ่อน) - ต้องส่งเหตุผล (remark) มาด้วยทุกครั้ง
  @Delete(':id')
  deleteVehicle(@Param('id') id: string, @Body() body: DeleteVehicleDto) {
    return this.vehiclesService.deleteVehicle(id, body);
  }

  @Get('transfer-notice/pending')
  async findPendingTransferNotice() {
    return { vehicles: await this.vehiclesService.findPendingTransferNotice() };
  }

  // ดำเนินการแล้ว: ทีละ 100 คัน ทำเสร็จล่าสุดก่อน -> { vehicles, hasMore } (q ค้นเลขตัวถัง/ลูกค้า ฯลฯ, offset โหลดเพิ่ม)
  @Get('transfer-notice/completed')
  findRecentlyCompletedTransferNotice(@Query('q') q?: string, @Query('offset') offset?: string, @Query('limit') limit?: string) {
    return this.vehiclesService.findRecentlyCompletedTransferNotice({ q, offset, limit });
  }

  @Patch(':id/transfer-notice')
  async updateTransferNotice(@Param('id') id: string, @Body() body: UpdateTransferNoticeDto) {
    return { vehicle: await this.vehiclesService.updateTransferNotice(id, body) };
  }

  // แก้วันที่/ค่าใช้จ่าย หรือยกเลิกสถานะของคันที่ดำเนินการแล้ว (ต้องมีเหตุผล - ผู้ใช้ 2026-09-27) สิทธิ์เท่ากับ PATCH ด้านบน
  @Patch(':id/transfer-notice/correct')
  async correctTransferNotice(@Param('id') id: string, @Body() body: CorrectTransferNoticeDto) {
    return { vehicle: await this.vehiclesService.correctTransferNotice(id, body) };
  }

  // หลังแจ้งย้าย: จดต่อ / ส่งคืนลูกค้าจดเอง (ผู้ใช้ 2026-12-02) - แท็บของหน้าแจ้งย้าย, กติกาใน after-transfer.ts
  @Get('transfer-notice/after-transfer')
  async afterTransferList() {
    return this.afterTransfer.list();
  }

  @Post('transfer-notice/after-transfer')
  async afterTransferChoose(@Body() body: { vehicleIds?: unknown; decision?: unknown; date?: unknown; note?: unknown }) {
    return this.afterTransfer.choose(body);
  }

  // แก้การเลือก (ผู้ใช้ 2026-12-04) - decision null = กลับไปรอเลือก, เหตุผลบังคับ
  @Post(':id/after-transfer/change')
  async afterTransferChange(@Param('id') id: string, @Body() body: { decision?: unknown; date?: unknown; note?: unknown; remark?: unknown }) {
    return this.afterTransfer.change(id, body);
  }

  @Post(':id/after-transfer/undo')
  async afterTransferUndo(@Param('id') id: string, @Body() body: { remark?: unknown }) {
    return this.afterTransfer.undo(id, body);
  }

  @Get('inspection/pending-send')
  async findPendingInspectionSend() {
    return { vehicles: await this.vehiclesService.findPendingInspectionSend() };
  }

  @Get('inspection/pending-result')
  async findPendingInspectionResult() {
    return { vehicles: await this.vehiclesService.findPendingInspectionResult() };
  }

  @Get('inspection/completed')
  async findRecentlyCompletedInspection() {
    return { vehicles: await this.vehiclesService.findRecentlyCompletedInspection() };
  }

  @Patch(':id/inspection-sent')
  async updateInspectionSent(@Param('id') id: string, @Body() body: UpdateInspectionSentDto) {
    return { vehicle: await this.vehiclesService.updateInspectionSent(id, body) };
  }

  // แก้ประเภท/วันที่ส่งตรวจ และยกเลิกส่งตรวจ ของรถที่ยังรอผล (ต้องมีเหตุผล) - สิทธิ์เท่ากับขั้น 1-3 คือ ADMIN + STAFF_ENTRY
  @Patch(':id/inspection-sent-correction')
  async correctInspectionSent(@Param('id') id: string, @Body() body: CorrectInspectionSentDto) {
    return { vehicle: await this.vehiclesService.correctInspectionSent(id, body) };
  }

  @Post(':id/inspection-sent/cancel')
  async cancelInspectionSent(@Param('id') id: string, @Body() body: CancelInspectionSentDto) {
    return { vehicle: await this.vehiclesService.cancelInspectionSent(id, body) };
  }

  @Patch(':id/inspection-result')
  async updateInspectionResult(@Param('id') id: string, @Body() body: UpdateInspectionResultDto) {
    return { vehicle: await this.vehiclesService.updateInspectionResult(id, body) };
  }

  // แก้ไขผลตรวจที่บันทึกไปแล้ว (ต้องมีเหตุผลที่แก้) - สิทธิ์เท่ากับขั้น 1-3 คือ ADMIN + STAFF_ENTRY
  @Patch(':id/inspection-result-correction')
  async correctInspectionResult(@Param('id') id: string, @Body() body: CorrectInspectionResultDto) {
    return { vehicle: await this.vehiclesService.correctInspectionResult(id, body) };
  }
}
