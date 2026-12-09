// การ์ดไลน์ของ 50 ทวิ ที่ลูกค้าส่งมา (ผู้ใช้ 2026-12-10): บอกว่าตรงกับ TV ไหน แล้วกด "บันทึก" ก่อนจึงเข้าระบบ
import { baht, text, TONES, urlFor } from '../secretary/card-parts.js';
import type { LineMessage } from '../secretary/line-client.js';
import { postback, uriButton } from './line-intake.js';
import { certPostback, type TvMatch } from './wht-match.js';

export interface CertProposal {
  billId: string;
  payerName: string | null;
  certificateNo: string | null;
  date: string | null; // YYYY-MM-DD
  paidAmount: number | null;
  whtAmount: number | null;
  // ตรง = มีชุด TV ให้เลือก · already = บันทึกไว้แล้ว · none = หาไม่เจอ (เหตุผลใน reason)
  status: 'match' | 'already' | 'none';
  matches: TvMatch[];
  reason?: string;
  already?: { certId: string; tvNos: string[]; missing: string[] };
  warnings: string[];
}

const dmy = (iso: string | null) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${Number(iso.slice(0, 4)) + 543}` : '-');

function tvLine(m: TvMatch) {
  const service = m.tvs.reduce((s, t) => s + t.serviceTotal, 0);
  return `${m.tvs.map((t) => `${t.taxInvoiceNo}${t.invoiceNo ? ` (${t.invoiceNo})` : ''}`).join(' + ')} · ค่าบริการ ${baht(service)}`;
}

export function buildCertCard(p: CertProposal, baseUrl?: string): LineMessage {
  const tone = p.status === 'match' && p.matches.length === 1 ? TONES.success : p.status === 'none' ? TONES.danger : TONES.warning;
  const head = p.status === 'already' ? 'บันทึกไว้แล้ว' : p.status === 'none' ? 'จับคู่ไม่ได้' : p.matches.length === 1 ? 'ตรงกับใบกำกับ' : `ตรงได้ ${p.matches.length} แบบ - เลือก`;
  const body: Array<Record<string, unknown>> = [
    text(p.payerName ?? 'ไม่ทราบชื่อผู้จ่าย', { weight: 'bold', size: 'sm' }),
    text(`เลขที่ ${p.certificateNo ?? '-'} · วันที่ ${dmy(p.date)}`, { size: 'xs', color: '#666666' }),
    text(`จ่าย ${p.paidAmount === null ? '-' : baht(p.paidAmount)} · หัก ${p.whtAmount === null ? '-' : baht(p.whtAmount)}`, { size: 'sm' }),
  ];
  const buttons: Array<Record<string, unknown>> = [];
  if (p.status === 'match') {
    p.matches.forEach((m, i) => {
      body.push(text(`${p.matches.length > 1 ? `แบบที่ ${i + 1}: ` : ''}${tvLine(m)}${m.paidMatches ? '' : ' (ยอดที่จ่ายไม่ตรง)'}`, { size: 'sm', margin: 'md' }));
      const data = certPostback(p.billId, m.tvs.map((t) => t.taxInvoiceNo));
      if (data) buttons.push(postback(p.matches.length > 1 ? `บันทึกแบบที่ ${i + 1}` : 'บันทึก', data, i === 0));
    });
  } else if (p.status === 'already' && p.already) {
    body.push(text(`${p.already.tvNos.join(' + ')} มี 50 ทวิ ใบนี้แล้ว`, { size: 'sm', margin: 'md' }));
    if (p.already.missing.length) {
      body.push(text(`ที่บันทึกไว้ยังไม่มี${p.already.missing.join(', ')}`, { size: 'xs', color: '#666666' }));
      buttons.push(postback(`เติม${p.already.missing.join('/')}`.slice(0, 20), `wt|fill|${p.billId}|${p.already.certId}`, true));
    }
  } else if (p.reason) body.push(text(p.reason, { size: 'sm', margin: 'md' }));
  for (const w of p.warnings) body.push(text(w, { size: 'xs', color: TONES.danger.fg, margin: 'sm' }));
  const page = urlFor(baseUrl, '/accounting/tax-invoices/wht');
  if (page && p.status !== 'already') buttons.push(uriButton('เลือกเองในเว็บ', page));
  const bubble: Record<string, unknown> = {
    type: 'bubble',
    size: 'kilo',
    header: { type: 'box', layout: 'vertical', backgroundColor: tone.bg, contents: [text(`50 ทวิ · ${head}`, { weight: 'bold', size: 'md' })] },
    body: { type: 'box', layout: 'vertical', spacing: 'xs', contents: body },
  };
  if (buttons.length) bubble.footer = { type: 'box', layout: 'vertical', spacing: 'sm', contents: buttons.slice(0, 4) };
  return { type: 'flex', altText: `50 ทวิ ${p.payerName ?? ''} ${head}`.trim(), contents: bubble };
}
