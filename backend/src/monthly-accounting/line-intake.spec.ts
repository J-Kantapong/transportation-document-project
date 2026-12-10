import { describe, expect, it } from 'vitest';
import { buildIntakeCard, daysLeftInMonth, monthsBetween, monthText, parseAccountingCommand, parseBillPostback, shiftMonth } from './line-intake.js';

const TODAY = '2026-12-10';

describe('parseAccountingCommand', () => {
  it('ไม่ใช่คำสั่งนี้', () => {
    expect(parseAccountingCommand('บิลล่าสุด', TODAY)).toBeNull();
    expect(parseAccountingCommand('สรุปเช้า', TODAY)).toBeNull();
  });
  it('บัญชี = เดือนนี้ / เดือนก่อน', () => {
    expect(parseAccountingCommand('บัญชี', TODAY)).toEqual({ month: '2026-12' });
    expect(parseAccountingCommand('บัญชีเดือนนี้', TODAY)).toEqual({ month: '2026-12' });
    expect(parseAccountingCommand('บัญชี เดือนก่อน', TODAY)).toEqual({ month: '2026-11' });
  });
  it('ชื่อเดือนย่อ / เต็ม / ปี พ.ศ.', () => {
    expect(parseAccountingCommand('บัญชี พ.ย.', TODAY)).toEqual({ month: '2026-11' });
    expect(parseAccountingCommand('บัญชี พย', TODAY)).toEqual({ month: '2026-11' });
    expect(parseAccountingCommand('บัญชี พฤศจิกายน 2569', TODAY)).toEqual({ month: '2026-11' });
    expect(parseAccountingCommand('บัญชี ม.ค. 70', TODAY)).toEqual({ month: '2027-01' });
    expect(parseAccountingCommand('บัญชี 11/2569', TODAY)).toEqual({ month: '2026-11' });
  });
  it('เดือนที่ยังไม่ถึง = ของปีก่อน', () => {
    expect(parseAccountingCommand('บัญชี ม.ค.', '2026-03-01')).toEqual({ month: '2026-01' });
    expect(parseAccountingCommand('บัญชี ธ.ค.', '2026-03-01')).toEqual({ month: '2025-12' });
  });
  it('อ่านเดือนไม่ออก', () => {
    expect(parseAccountingCommand('บัญชี อะไรก็ไม่รู้', TODAY)).toEqual({ month: null });
    expect(parseAccountingCommand('บัญชี 13/2569', TODAY)).toEqual({ month: null });
  });
});

describe('parseBillPostback', () => {
  it('อ่านปุ่มของการ์ดบิล', () => {
    expect(parseBillPostback('ab|prev|abc123')).toEqual({ action: 'prev', batch: 'abc123' });
    expect(parseBillPostback('ab|undogo|abc-1')).toEqual({ action: 'undogo', batch: 'abc-1' });
  });
  it('ปุ่มอื่น / ข้อมูลผิด = null', () => {
    expect(parseBillPostback('st|tv|x|2026-12-01|0')).toBeNull();
    expect(parseBillPostback('ab|delete|abc')).toBeNull();
    expect(parseBillPostback('ab|prev|')).toBeNull();
    expect(parseBillPostback('ab|prev|a b')).toBeNull();
  });
});

describe('month helpers', () => {
  it('เลื่อนเดือน / นับเดือน / ชื่อเดือน', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(monthsBetween('2026-07', '2026-12')).toBe(5);
    expect(monthText('2026-12')).toBe('ธ.ค. 2569');
  });
  it('วันที่เหลือก่อนสิ้นเดือน', () => {
    expect(daysLeftInMonth('2026-12-28')).toBe(3);
    expect(daysLeftInMonth('2026-12-31')).toBe(0);
    expect(daysLeftInMonth('2026-02-25')).toBe(3);
  });
});

describe('buildIntakeCard', () => {
  const totals = [{ month: '2026-12', count: 2, inTax: 1, vat: 140, problems: 1, toCheck: 0, reading: 0, documents: 0, sent: false }];
  it('มีปุ่มย้ายเดือน / ยกเลิก และลิงก์เมื่อมีที่อยู่เว็บ', () => {
    const card = buildIntakeCard({
      batch: 'b1',
      bills: [
        { sellerName: 'ร้าน A', billNo: 'IV-1', totalAmount: 2140, month: '2026-12', pages: 2, checks: { level: 'ok', issues: [], inPurchaseTax: true } },
        { sellerName: 'ร้าน B', billNo: 'RC-9', totalAmount: 500, month: '2026-12', checks: { level: 'error', issues: [{ level: 'error', text: 'ผู้ซื้อไม่ใช่บริษัทเรา' }], inPurchaseTax: false } },
      ],
      skipped: [{ name: 'รูปที่ 3', reason: 'ส่งไปแล้ว' }],
      merged: 1,
      totals,
      baseUrl: 'https://example.test',
    });
    const json = JSON.stringify(card);
    expect(card.type).toBe('flex');
    expect(json).toContain('ab|prev|b1');
    expect(json).toContain('ab|undo|b1');
    expect(json).toContain('https://example.test/accounting/monthly?month=2026-12');
    expect(json).toContain('ผู้ซื้อไม่ใช่บริษัทเรา');
    expect(json).toContain('2 หน้า');
    expect(json).toContain('ส่งไปแล้ว');
  });
  it('ไม่มีบิล (ส่งซ้ำหมด) = ไม่มีปุ่มย้าย/ยกเลิก', () => {
    const json = JSON.stringify(buildIntakeCard({ batch: 'b2', bills: [], skipped: [{ name: 'รูปที่ 1', reason: 'ส่งไปแล้ว' }], merged: 0, totals }));
    expect(json).not.toContain('ab|prev');
    expect(json).toContain('ยังไม่ได้รับบิล');
  });
});
