import * as process from 'node:process';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { Injectable, Logger } from '@nestjs/common';
import { RECEIPT_MODEL } from '../receipts/receipt-extractor.js';
import { PURCHASE_BILL_PROMPT, PurchaseBillReadingSchema, type PurchaseBillReading } from './purchase-bill-extraction.js';

// ตัวอ่านบิลซื้อด้วย AI (ผู้ใช้ 2026-12-09 "หลักๆ อยากใช้ OCR ช่วย") - รูป JPEG/PNG/WebP หรือ PDF
// ใช้รุ่นเดียวกับใบเสร็จขนส่ง (อ่านเอกสารไทยแม่นที่สุดในการทดสอบ) · ไม่มี ANTHROPIC_API_KEY = เก็บไฟล์อย่างเดียว คนกรอกเอง
export const PURCHASE_BILL_EXTRACTOR = Symbol('PURCHASE_BILL_EXTRACTOR');

export type PurchaseBillExtraction =
  | { reading: PurchaseBillReading; usage: { inputTokens: number; outputTokens: number; cachedTokens: number } }
  | { error: string };

export interface PurchaseBillExtractor {
  readonly source: string; // NONE หรือ model id
  extract(file: Buffer, mimeType: string): Promise<PurchaseBillExtraction | null>;
}

@Injectable()
export class NoAiPurchaseBillExtractor implements PurchaseBillExtractor {
  readonly source = 'NONE';
  extract(): Promise<null> {
    return Promise.resolve(null);
  }
}

// รูปส่งให้ AI ได้ไม่เกิน 5 MB (base64) - หน้าเว็บย่อรูปก่อนอัพอยู่แล้ว ตัวนี้กันรูปจากทางอื่น
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

@Injectable()
export class ClaudePurchaseBillExtractor implements PurchaseBillExtractor {
  readonly source = RECEIPT_MODEL;
  private readonly logger = new Logger(ClaudePurchaseBillExtractor.name);
  private readonly client = new Anthropic();

  async extract(file: Buffer, mimeType: string): Promise<PurchaseBillExtraction> {
    const isPdf = mimeType === 'application/pdf';
    if (!isPdf && file.length > MAX_IMAGE_BYTES) return { error: 'รูปใหญ่เกิน 5 MB ให้ AI อ่านไม่ได้' };
    const data = file.toString('base64');
    try {
      const response = await this.client.messages.parse({
        model: RECEIPT_MODEL,
        max_tokens: 8000,
        output_config: { effort: 'medium', format: zodOutputFormat(PurchaseBillReadingSchema) },
        // prompt ซ้ำทุกใบ -> cache; ไฟล์ที่เปลี่ยนทุกใบอยู่หลัง breakpoint
        system: [{ type: 'text', text: PURCHASE_BILL_PROMPT, cache_control: { type: 'ephemeral' } }],
        messages: [
          {
            role: 'user',
            content: [
              isPdf
                ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
                : { type: 'image', source: { type: 'base64', media_type: mimeType as 'image/jpeg' | 'image/png' | 'image/webp', data } },
              { type: 'text', text: 'อ่านเอกสารนี้' },
            ],
          },
        ],
      });
      if (response.stop_reason === 'refusal') return { error: 'AI ปฏิเสธการอ่านไฟล์นี้' };
      if (response.stop_reason === 'max_tokens') return { error: 'AI อ่านไม่จบ (เอกสารยาวเกิน)' };
      const parsed = response.parsed_output;
      if (!parsed) return { error: 'AI ตอบกลับในรูปแบบที่อ่านไม่ได้' };
      return {
        reading: parsed,
        usage: {
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
          cachedTokens: response.usage.cache_read_input_tokens ?? 0,
        },
      };
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) return { error: 'API key ไม่ถูกต้อง' };
      if (err instanceof Anthropic.RateLimitError) return { error: 'AI ใช้งานเกินโควต้าชั่วคราว กดอ่านใหม่ภายหลัง' };
      if (err instanceof Anthropic.APIError) {
        this.logger.warn(`อ่านบิลซื้อไม่สำเร็จ: ${err.status} ${err.message}`);
        return { error: `AI อ่านไม่สำเร็จ (${err.status ?? 'เชื่อมต่อไม่ได้'})` };
      }
      throw err;
    }
  }
}

export const purchaseBillExtractorProvider = {
  provide: PURCHASE_BILL_EXTRACTOR,
  useFactory: (): PurchaseBillExtractor => (process.env.ANTHROPIC_API_KEY ? new ClaudePurchaseBillExtractor() : new NoAiPurchaseBillExtractor()),
};
