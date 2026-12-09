// จับคู่ 50 ทวิ ที่ลูกค้าส่งมา กับใบกำกับภาษี (TV) ที่รอ 50 ทวิ (ผู้ใช้ 2026-12-10) - ไม่ใช้ AI
// ลูกค้าเดียวกัน (เลขผู้เสียภาษีผู้จ่าย) + ภาษีที่หักรวมของชุด TV = ภาษีที่หักในใบ (1 ใบครอบคลุมหลาย TV ได้)
// ยอดที่จ่ายตรงกับค่าบริการรวม และวันที่ตรงกับวันออก TV = มั่นใจขึ้น

export interface PendingTv {
  id: string;
  taxInvoiceNo: string;
  invoiceNo: string | null;
  issueDate: string; // YYYY-MM-DD
  serviceTotal: number;
  whtAmount: number;
}

export interface CertReading {
  whtAmount: number;
  paidAmount: number | null;
  date: string | null; // YYYY-MM-DD
}

export interface TvMatch {
  tvs: PendingTv[];
  paidMatches: boolean; // ยอดที่จ่ายในใบ = ค่าบริการรวมของชุด (คลาดได้ 1 บาท)
  dateMatches: boolean; // วันที่ในใบตรงกับวันออก TV ใบใดใบหนึ่ง
}

const cents = (n: number) => Math.round(n * 100);

// ลองทุกชุดของ TV (ใหม่สุดก่อน ไม่เกิน 18 ใบ / ชุดละไม่เกิน 8 ใบ) ที่ภาษีหักรวมเท่ากับในใบพอดี
export function matchCertificate(cert: CertReading, candidates: PendingTv[], limit = 5): TvMatch[] {
  const target = cents(cert.whtAmount);
  if (target <= 0) return [];
  const pool = [...candidates]
    .filter((t) => t.whtAmount > 0 && cents(t.whtAmount) <= target)
    .sort((a, b) => b.issueDate.localeCompare(a.issueDate) || b.taxInvoiceNo.localeCompare(a.taxInvoiceNo))
    .slice(0, 18);
  const found: PendingTv[][] = [];
  const pick: PendingTv[] = [];
  const walk = (start: number, left: number) => {
    if (found.length >= 50) return;
    if (left === 0) {
      found.push([...pick]);
      return;
    }
    if (pick.length >= 8) return;
    for (let i = start; i < pool.length; i++) {
      const c = cents(pool[i].whtAmount);
      if (c > left) continue;
      pick.push(pool[i]);
      walk(i + 1, left - c);
      pick.pop();
    }
  };
  walk(0, target);

  const scored = found.map((tvs) => {
    const service = tvs.reduce((s, t) => s + t.serviceTotal, 0);
    const paidMatches = cert.paidAmount !== null && Math.abs(service - cert.paidAmount) <= 1;
    const dateMatches = !!cert.date && tvs.some((t) => t.issueDate === cert.date);
    return { tvs: [...tvs].sort((a, b) => a.taxInvoiceNo.localeCompare(b.taxInvoiceNo)), paidMatches, dateMatches };
  });
  // ตรงยอดที่จ่าย > ตรงวันที่ > ใช้ TV น้อยใบ
  scored.sort((a, b) => Number(b.paidMatches) - Number(a.paidMatches) || Number(b.dateMatches) - Number(a.dateMatches) || a.tvs.length - b.tvs.length);
  // มีชุดที่ตรงยอดที่จ่ายแล้ว = ตัดชุดที่ไม่ตรงทิ้ง (ภาษีเท่ากันโดยบังเอิญ)
  const best = scored.some((s) => s.paidMatches) ? scored.filter((s) => s.paidMatches) : scored;
  return best.slice(0, limit);
}

// ปุ่มบันทึก: "wt|ok|<บิลที่รับมา>|<เลข TV คั่นด้วย ,>" (postback ไม่เกิน 300 ตัวอักษร)
export function certPostback(billId: string, tvNos: string[]): string | null {
  const data = `wt|ok|${billId}|${tvNos.join(',')}`;
  return data.length <= 300 ? data : null;
}

export function parseCertPostback(data: string | undefined): { action: 'ok'; billId: string; tvNos: string[] } | { action: 'fill'; billId: string; certId: string } | null {
  const parts = (data ?? '').split('|');
  if (parts[0] !== 'wt' || parts.length !== 4) return null;
  const [, action, billId, rest] = parts;
  if (!/^[\w-]{1,60}$/.test(billId) || !rest) return null;
  if (action === 'ok') {
    const tvNos = rest.split(',').filter((x) => /^[\w-]{1,30}$/.test(x));
    return tvNos.length ? { action, billId, tvNos } : null;
  }
  if (action === 'fill' && /^[\w-]{1,60}$/.test(rest)) return { action, billId, certId: rest };
  return null;
}
