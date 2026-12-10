import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module.js';
import { receiptStorageProvider } from '../receipts/receipt-storage.js';
import { MonthlyAccountingController } from './monthly-accounting.controller.js';
import { MonthlyAccountingService } from './monthly-accounting.service.js';
import { purchaseBillExtractorProvider } from './purchase-bill-extractor.js';
import { WhtIntakeService } from './wht-intake.service.js';

@Module({
  imports: [BillingModule],
  controllers: [MonthlyAccountingController],
  providers: [MonthlyAccountingService, WhtIntakeService, receiptStorageProvider, purchaseBillExtractorProvider],
  // รอบ 2-3: เลขาไลน์ / อีเมลส่งบิลเข้ามาที่ service นี้
  exports: [MonthlyAccountingService, WhtIntakeService],
})
export class MonthlyAccountingModule {}
