import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module.js';
import { MonthlyAccountingModule } from '../monthly-accounting/monthly-accounting.module.js';
import { OverviewModule } from '../overview/overview.module.js';
import { VehicleSearchModule } from '../vehicle-search/vehicle-search.module.js';
import { AiChatService } from './ai-chat.service.js';
import { StatementService } from './statement.service.js';
import { LookupService } from './lookup.service.js';
import { MailService } from './mail.service.js';
import { NotesService } from './notes.service.js';
import { SecretaryController } from './secretary.controller.js';
import { SecretaryService } from './secretary.service.js';

@Module({
  imports: [OverviewModule, BillingModule, VehicleSearchModule, MonthlyAccountingModule],
  controllers: [SecretaryController],
  providers: [SecretaryService, AiChatService, NotesService, StatementService, MailService, LookupService],
  exports: [SecretaryService],
})
export class SecretaryModule {}
