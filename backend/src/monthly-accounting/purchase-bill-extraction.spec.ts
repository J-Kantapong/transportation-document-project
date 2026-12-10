import { describe, expect, it } from 'vitest';
import { checkPurchaseBill, isValidThaiTaxId, normalizePurchaseUncertain, readingToFields, type BillForCheck } from './purchase-bill-extraction.js';

const COMPANY = '0115556016801';

const base: BillForCheck = {
  id: 'a',
  month: '2026-12',
  sellerName: 'บริษัท ผู้ขาย จำกัด',
  sellerTaxId: '0105536048014', // หลักตรวจสอบถูก
  billNo: 'INV-001',
  billDate: '2026-12-05',
  baseAmount: 1000,
  vatAmount: 70,
  totalAmount: 1070,
  buyerName: 'บริษัท เทรดอินเตอร์ จำกัด',
  buyerTaxId: COMPANY,
  readStatus: 'DONE',
  readError: null,
  uncertainFields: [],
};

const codes = (b: Partial<BillForCheck>, dups: Array<{ id: string; month: string }> = []) => checkPurchaseBill({ ...base, ...b }, dups, COMPANY);

describe('isValidThaiTaxId', () => {
  it('accepts the company tax id and rejects a wrong check digit', () => {
    expect(isValidThaiTaxId(COMPANY)).toBe(true);
    expect(isValidThaiTaxId('0115556016802')).toBe(false);
    expect(isValidThaiTaxId('12345')).toBe(false);
  });
});

describe('checkPurchaseBill', () => {
  it('a clean company tax invoice is green and counts for purchase tax', () => {
    const r = codes({});
    expect(r.level).toBe('ok');
    expect(r.inPurchaseTax).toBe(true);
  });

  it('a bill to another buyer is red and left out of purchase tax', () => {
    const r = codes({ buyerName: 'นายสมชาย ใจดี', buyerTaxId: '3100100000000' });
    expect(r.level).toBe('error');
    expect(r.issues.map((i) => i.code)).toContain('buyer-not-company');
    expect(r.inPurchaseTax).toBe(false);
  });

  it('company name without tax id is yellow but still counts', () => {
    const r = codes({ buyerTaxId: null });
    expect(r.issues.map((i) => i.code)).toContain('buyer-taxid-missing');
    expect(r.inPurchaseTax).toBe(true);
  });

  it('flags a VAT that is not 7% and a total that does not add up', () => {
    const r = codes({ vatAmount: 50 });
    expect(r.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['vat-rate', 'total']));
  });

  it('no VAT = info only, not in the report', () => {
    const r = codes({ vatAmount: 0, totalAmount: 1000 });
    expect(r.issues.map((i) => i.code)).toContain('no-vat');
    expect(r.inPurchaseTax).toBe(false);
  });

  it('bill dates: earlier month within 6 months ok, older is red, later month warns', () => {
    expect(codes({ billDate: '2026-07-31' }).issues.map((i) => i.code)).toContain('earlier-month');
    expect(codes({ billDate: '2026-06-30' }).issues.map((i) => i.code)).toContain('earlier-month');
    const old = codes({ billDate: '2026-05-31' });
    expect(old.issues.map((i) => i.code)).toContain('too-old');
    expect(old.inPurchaseTax).toBe(false);
    expect(codes({ billDate: '2027-01-02' }).issues.map((i) => i.code)).toContain('future');
  });

  it('duplicate bill is red', () => {
    const r = codes({}, [{ id: 'b', month: '2026-11' }]);
    expect(r.level).toBe('error');
    expect(r.inPurchaseTax).toBe(false);
  });

  it('a bill with no data yet is yellow "fill in", not red', () => {
    const blank = { sellerName: null, sellerTaxId: null, billNo: null, billDate: null, baseAmount: null, vatAmount: null, totalAmount: null, buyerName: null, buyerTaxId: null };
    const r = codes({ ...blank, readStatus: 'FAILED', readError: 'API key ไม่ถูกต้อง' });
    expect(r.level).toBe('warn');
    expect(r.issues.map((i) => i.code)).toEqual(['read-failed', 'empty']);
  });

  it('pending read shows no buyer error yet', () => {
    const r = checkPurchaseBill({ ...base, readStatus: 'PENDING', buyerName: null, buyerTaxId: null, sellerName: null }, [], COMPANY);
    expect(r.issues.map((i) => i.code)).toEqual(['reading']);
    expect(r.inPurchaseTax).toBe(false);
  });
});

describe('readingToFields', () => {
  it('converts a Buddhist-year date and cleans tax ids', () => {
    const f = readingToFields({
      documentType: 'TAX_INVOICE',
      sellerName: '  บริษัท  ก  ',
      sellerTaxId: '0-1055-36048-01-4',
      sellerBranch: null,
      billNo: 'A1',
      billDate: '2569-12-05',
      baseAmount: 100.004,
      vatAmount: 7,
      totalAmount: 107,
      buyerName: null,
      buyerTaxId: null,
      whtAmount: null,
      uncertainFields: [],
    });
    expect(f.sellerName).toBe('บริษัท ก');
    expect(f.sellerTaxId).toBe('0105536048014');
    expect(f.billDate?.toISOString().slice(0, 10)).toBe('2026-12-05');
    expect(f.baseAmount).toBe(100);
  });

  it('maps loose uncertain field names', () => {
    expect(normalizePurchaseUncertain(['vat', 'Invoice No', 'sellerTaxId', 'xyz'])).toEqual(['vatAmount', 'billNo', 'sellerTaxId']);
  });
});
