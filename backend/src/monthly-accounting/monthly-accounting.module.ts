import { Module } from '@nestjs/common';
import { receiptStorageProvider } from '../receipts/receipt-storage.js';
import { MonthlyAccountingController } from './monthly-accounting.controller.js';
import { MonthlyAccountingService } from './monthly-accounting.service.js';
import { purchaseBillExtractorProvider } from './purchase-bill-extractor.js';

@Module({
  controllers: [MonthlyAccountingController],
  providers: [MonthlyAccountingService, receiptStorageProvider, purchaseBillExtractorProvider],
  // รอบ 2-3: เลขาไลน์ / อีเมลส่งบิลเข้ามาที่ service นี้
  exports: [MonthlyAccountingService],
})
export class MonthlyAccountingModule {}
