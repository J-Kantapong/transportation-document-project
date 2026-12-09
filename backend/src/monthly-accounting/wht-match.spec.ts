import { describe, expect, it } from 'vitest';
import { certPostback, matchCertificate, parseCertPostback, type PendingTv } from './wht-match.js';

const tv = (no: string, date: string, service: number, wht: number): PendingTv => ({ id: no, taxInvoiceNo: no, invoiceNo: null, issueDate: date, serviceTotal: service, whtAmount: wht });

// ยอดจริงของลูกค้า 2 ราย (ตัวอย่าง 50 ทวิ 3 ใบที่ผู้ใช้ส่งมา 2026-12-10) - สมมติว่ายังรอ 50 ทวิ ทุกใบ
const SPAC = [
  tv('TV2026-125', '2026-10-02', 17859.88, 535.8),
  tv('TV2026-133', '2026-10-19', 34962.73, 1048.88),
  tv('TV2026-134', '2026-10-19', 8789.76, 263.69),
  tv('TV2026-135', '2026-10-19', 15836.51, 475.1),
  tv('TV2026-136', '2026-10-19', 12294.44, 368.83),
  tv('TV2026-144', '2026-11-02', 24654.31, 739.63),
  tv('TV2026-149', '2026-11-16', 13813.14, 414.39),
  tv('TV2026-157', '2026-12-01', 15626.24, 468.79),
];
const TWE = [
  tv('TV2026-126', '2026-10-03', 40390, 1211.7),
  tv('TV2026-127', '2026-10-09', 55705, 1671.15),
  tv('TV2026-128', '2026-10-14', 39450, 1183.5),
  tv('TV2026-143', '2026-11-02', 70625, 2118.75),
  tv('TV2026-147', '2026-11-16', 36080, 1082.4),
  tv('TV2026-148', '2026-11-16', 19825, 594.75),
  tv('TV2026-156', '2026-11-30', 49970, 1499.1),
  tv('TV2026-158', '2026-12-04', 55860, 1675.8),
];

describe('matchCertificate', () => {
  it('ตัวอย่างจริง 3 ใบ ได้ TV เดียวที่ถูก', () => {
    const a = matchCertificate({ whtAmount: 739.63, paidAmount: 24654.31, date: '2026-11-02' }, SPAC);
    expect(a.map((m) => m.tvs.map((t) => t.taxInvoiceNo))).toEqual([['TV2026-144']]);
    expect(a[0]).toMatchObject({ paidMatches: true, dateMatches: true });
    const b = matchCertificate({ whtAmount: 2118.75, paidAmount: 70625, date: '2026-11-02' }, TWE);
    expect(b.map((m) => m.tvs.map((t) => t.taxInvoiceNo))).toEqual([['TV2026-143']]);
    const c = matchCertificate({ whtAmount: 414.39, paidAmount: 13813.14, date: '2026-11-16' }, SPAC);
    expect(c.map((m) => m.tvs.map((t) => t.taxInvoiceNo))).toEqual([['TV2026-149']]);
  });

  it('ใบเดียวครอบคลุมหลาย TV', () => {
    const m = matchCertificate({ whtAmount: 1082.4 + 594.75, paidAmount: 36080 + 19825, date: '2026-11-16' }, TWE);
    expect(m[0].tvs.map((t) => t.taxInvoiceNo)).toEqual(['TV2026-147', 'TV2026-148']);
    expect(m[0].paidMatches).toBe(true);
  });

  it('ภาษีเท่ากันโดยบังเอิญ: ตัดชุดที่ยอดจ่ายไม่ตรงทิ้ง', () => {
    const pool = [tv('A', '2026-11-01', 1000, 30), tv('B', '2026-11-02', 450, 15), tv('C', '2026-11-03', 450, 15)];
    const m = matchCertificate({ whtAmount: 30, paidAmount: 1000, date: null }, pool);
    expect(m.map((x) => x.tvs.map((t) => t.taxInvoiceNo))).toEqual([['A']]);
  });

  it('ตรงหลายแบบ = ส่งให้เลือก, ไม่ตรง = ว่าง', () => {
    const pool = [tv('A', '2026-11-01', 500, 15), tv('B', '2026-11-02', 500, 15)];
    expect(matchCertificate({ whtAmount: 15, paidAmount: 500, date: null }, pool)).toHaveLength(2);
    expect(matchCertificate({ whtAmount: 999.99, paidAmount: null, date: null }, SPAC)).toEqual([]);
  });
});

describe('cert postback', () => {
  it('ไปกลับได้', () => {
    const data = certPostback('cmabc123', ['TV2026-147', 'TV2026-148'])!;
    expect(parseCertPostback(data)).toEqual({ action: 'ok', billId: 'cmabc123', tvNos: ['TV2026-147', 'TV2026-148'] });
    expect(parseCertPostback('wt|fill|cmabc|cmcert')).toEqual({ action: 'fill', billId: 'cmabc', certId: 'cmcert' });
    expect(parseCertPostback('ab|prev|x')).toBeNull();
    expect(parseCertPostback('wt|ok|x|')).toBeNull();
  });
});
