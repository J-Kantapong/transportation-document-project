// ส่งบิลซื้อทางไลน์เลขา (รอบ 2, ผู้ใช้ 2026-12-09): ส่งรูป/PDF มาเฉยๆ ไม่ต้องพิมพ์คำสั่ง -> เป็นบิลซื้อของเดือน
// ฟังก์ชันล้วน (ไม่แตะฐานข้อมูล): คำสั่ง "บัญชี" / ปุ่มในการ์ด / การ์ดสรุป / เตือนสิ้นเดือน
import { baht, text, TONES, urlFor } from '../secretary/card-parts.js';
import type { LineMessage } from '../secretary/line-client.js';

const MONTH_NAMES: Array<[RegExp, number]> = [
  [/^(ม\.?ค\.?|มกรา(คม)?)$/, 1],
  [/^(ก\.?พ\.?|กุมภา(พันธ์)?)$/, 2],
  [/^(มี\.?ค\.?|มีนา(คม)?)$/, 3],
  [/^(เม\.?ย\.?|เมษา(ยน)?)$/, 4],
  [/^(พ\.?ค\.?|พฤษภา(คม)?)$/, 5],
  [/^(มิ\.?ย\.?|มิถุนา(ยน)?)$/, 6],
  [/^(ก\.?ค\.?|กรกฎา(คม)?)$/, 7],
  [/^(ส\.?ค\.?|สิงหา(คม)?)$/, 8],
  [/^(ก\.?ย\.?|กันยา(ยน)?)$/, 9],
  [/^(ต\.?ค\.?|ตุลา(คม)?)$/, 10],
  [/^(พ\.?ย\.?|พฤศจิกา(ยน)?)$/, 11],
  [/^(ธ\.?ค\.?|ธันวา(คม)?)$/, 12],
];
const SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

export const monthText = (month: string) => `${SHORT[Number(month.slice(5, 7)) - 1]} ${Number(month.slice(0, 4)) + 543}`;

export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export const monthsBetween = (from: string, to: string) =>
  (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));

// "บัญชี" = เดือนนี้ · "บัญชี เดือนก่อน" · "บัญชี พ.ย." · "บัญชี พ.ย. 69" / "บัญชี พฤศจิกายน 2569" / "บัญชี 11/2569"
// null = ไม่ใช่คำสั่งนี้ · { month: null } = ขึ้นต้นด้วย "บัญชี" แต่อ่านเดือนไม่ออก
export function parseAccountingCommand(typed: string, today: string): { month: string | null } | null {
  const t = typed.trim().replace(/\s+/g, ' ');
  const m = /^บัญชี(?:\s*เดือน)?\s*(.*)$/.exec(t);
  if (!m) return null;
  const rest = m[1].trim();
  const thisMonth = today.slice(0, 7);
  if (!rest || rest === 'นี้') return { month: thisMonth };
  if (/^(ก่อน|ที่แล้ว|เดือนก่อน|เดือนที่แล้ว)$/.test(rest)) return { month: shiftMonth(thisMonth, -1) };

  let monthNo: number | null = null;
  let yearRaw: string | undefined;
  const numeric = /^(\d{1,2})\s*[/-]\s*(\d{2,4})$/.exec(rest);
  if (numeric) {
    monthNo = Number(numeric[1]);
    yearRaw = numeric[2];
  } else {
    const [name, year, ...extra] = rest.split(' ');
    if (extra.length) return { month: null };
    monthNo = MONTH_NAMES.find(([re]) => re.test(name))?.[1] ?? null;
    yearRaw = year;
  }
  if (!monthNo || monthNo < 1 || monthNo > 12) return { month: null };

  let year: number;
  if (yearRaw === undefined) {
    year = Number(today.slice(0, 4));
    if (monthNo > Number(today.slice(5, 7))) year -= 1; // เดือนที่ยังไม่ถึง = ของปีก่อน
  } else {
    if (!/^\d{2}$|^\d{4}$/.test(yearRaw)) return { month: null };
    const y = Number(yearRaw);
    year = yearRaw.length === 2 ? 2500 + y - 543 : y > 2400 ? y - 543 : y;
  }
  return { month: `${year}-${String(monthNo).padStart(2, '0')}` };
}

// ปุ่มในการ์ด: ab|prev|<ชุด> ย้ายทั้งชุดไปเดือนก่อน · ab|undo|<ชุด> ถามก่อน · ab|undogo|<ชุด> ยกเลิกจริง
export type BillPostbackAction = 'prev' | 'undo' | 'undogo';
export interface BillPostback {
  action: BillPostbackAction;
  batch: string;
}
export function parseBillPostback(data: string | undefined): BillPostback | null {
  const [prefix, action, batch, ...rest] = (data ?? '').split('|');
  if (prefix !== 'ab' || rest.length || !batch || !/^[\w-]{1,80}$/.test(batch)) return null;
  if (action !== 'prev' && action !== 'undo' && action !== 'undogo') return null;
  return { action, batch };
}

// วันที่เหลือก่อนสิ้นเดือน (0 = วันสุดท้าย) - เตือนส่งบิลตอนเหลือ 0-3 วัน
export function daysLeftInMonth(today: string): number {
  const [y, m, d] = today.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return last - d;
}

export interface CardBill {
  sellerName: string | null;
  billNo: string | null;
  totalAmount: number | null;
  month: string;
  pages?: number;
  checks: { level: 'error' | 'warn' | 'ok'; issues: Array<{ level: string; text: string }>; inPurchaseTax: boolean };
}

export interface MonthTotals {
  month: string;
  count: number;
  inTax: number;
  vat: number;
  problems: number;
  toCheck: number;
  reading: number;
  documents: number;
  sent: boolean;
}

function statusOf(b: CardBill): { label: string; tone: keyof typeof TONES } {
  const first = (level: string) => b.checks.issues.find((i) => i.level === level)?.text;
  if (b.checks.level === 'error') return { label: first('error') ?? 'มีปัญหา', tone: 'danger' };
  if (b.checks.level === 'warn') return { label: first('warn') ?? 'ต้องตรวจ', tone: 'warning' };
  return { label: b.checks.inPurchaseTax ? 'ลงภาษีซื้อได้' : (first('info') ?? 'เรียบร้อย'), tone: 'success' };
}

const totalsLine = (t: MonthTotals) =>
  `เดือน ${monthText(t.month)}: บิล ${t.count} ใบ · ลงภาษีซื้อ ${t.inTax} ใบ (VAT ${baht(t.vat)})` +
  (t.problems ? ` · มีปัญหา ${t.problems}` : '') +
  (t.toCheck ? ` · ต้องตรวจ ${t.toCheck}` : '') +
  (t.reading ? ` · กำลังอ่าน ${t.reading}` : '');

export function uriButton(label: string, uri: string, primary = false) {
  return { type: 'button', style: primary ? 'primary' : 'secondary', height: 'sm', action: { type: 'uri', label: label.slice(0, 20), uri } };
}
export function postback(label: string, data: string, primary = false) {
  return { type: 'button', style: primary ? 'primary' : 'secondary', height: 'sm', action: { type: 'postback', label: label.slice(0, 20), data, displayText: label } };
}

// การ์ดหลังรับรูป/PDF ครบชุด
export function buildIntakeCard(input: { batch: string; bills: CardBill[]; skipped: Array<{ name: string; reason: string }>; merged: number; totals: MonthTotals[]; baseUrl?: string }): LineMessage {
  const { bills, skipped } = input;
  const months = [...new Set(bills.map((b) => b.month))];
  const title = bills.length ? `รับบิลแล้ว ${bills.length} ใบ` : 'ยังไม่ได้รับบิล';
  const body: Record<string, unknown>[] = [];
  for (const b of bills.slice(0, 12)) {
    const s = statusOf(b);
    const name = [b.sellerName ?? 'อ่านชื่อร้านไม่ออก', b.billNo].filter(Boolean).join(' · ');
    body.push({
      type: 'box',
      layout: 'vertical',
      contents: [
        text(`${name}${b.totalAmount !== null ? `  ${baht(b.totalAmount)}` : ''}`, { size: 'sm', weight: 'bold' }),
        text(`${s.label}${b.pages && b.pages > 1 ? ` · ${b.pages} หน้า` : ''}${months.length > 1 ? ` · เดือน ${monthText(b.month)}` : ''}`, { size: 'xs', color: TONES[s.tone].fg }),
      ],
    });
  }
  if (bills.length > 12) body.push(text(`และอีก ${bills.length - 12} ใบ - ดูในเว็บ`, { size: 'xs', color: '#666666' }));
  if (input.merged) body.push(text(`รวมรูปที่เป็นบิลเดียวกันแล้ว ${input.merged} รูป`, { size: 'xs', color: '#666666' }));
  for (const s of skipped) body.push(text(`ไม่ได้รับ ${s.name}: ${s.reason}`, { size: 'xs', color: TONES.danger.fg }));
  body.push({ type: 'separator', margin: 'md' });
  for (const t of input.totals) body.push(text(totalsLine(t), { size: 'xs', color: '#666666', margin: 'md' }));

  const buttons: Record<string, unknown>[] = [];
  const page = urlFor(input.baseUrl, `/accounting/monthly?month=${months[0] ?? input.totals[0]?.month ?? ''}`);
  if (page) buttons.push(uriButton('ดู / แก้ในเว็บ', page, true));
  if (bills.length) {
    buttons.push(postback('ย้ายไปเดือนก่อน', `ab|prev|${input.batch}`));
    buttons.push(postback('ยกเลิกชุดนี้', `ab|undo|${input.batch}`));
  }
  const bad = bills.some((b) => b.checks.level === 'error');
  const bubble: Record<string, unknown> = {
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: bad ? TONES.warning.bg : TONES.success.bg,
      contents: [
        text(title, { weight: 'bold', size: 'md', color: bad ? TONES.warning.fg : TONES.success.fg }),
        text(months.length ? `เข้าบัญชีเดือน ${months.map(monthText).join(', ')}` : 'ส่งรูปหรือ PDF ของบิลมาได้เลย', { size: 'xs', color: '#666666' }),
      ],
    },
    body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: body },
  };
  if (buttons.length) bubble.footer = { type: 'box', layout: 'vertical', spacing: 'sm', contents: buttons };
  return { type: 'flex', altText: title, contents: bubble };
}

export function buildUndoConfirm(batch: string, count: number): LineMessage {
  const bubble = {
    type: 'bubble',
    size: 'kilo',
    body: { type: 'box', layout: 'vertical', contents: [text(`ยกเลิกบิล ${count} ใบที่เพิ่งส่งมาใช่ไหม?`, { size: 'sm' })] },
    footer: { type: 'box', layout: 'vertical', contents: [postback('ยืนยันยกเลิก', `ab|undogo|${batch}`, true)] },
  };
  return { type: 'flex', altText: 'ยืนยันยกเลิกบิล', contents: bubble };
}

// คำตอบคำสั่ง "บัญชี"
export function buildMonthStatusCard(t: MonthTotals, baseUrl?: string): LineMessage {
  const rows: Array<[string, string, keyof typeof TONES]> = [
    ['บิลซื้อ', `${t.count} ใบ`, 'neutral'],
    ['ลงภาษีซื้อ', `${t.inTax} ใบ · VAT ${baht(t.vat)}`, 'success'],
  ];
  if (t.problems) rows.push(['มีปัญหา', `${t.problems} ใบ`, 'danger']);
  if (t.toCheck) rows.push(['ต้องตรวจ', `${t.toCheck} ใบ`, 'warning']);
  if (t.reading) rows.push(['กำลังอ่าน', `${t.reading} ใบ`, 'neutral']);
  rows.push(['เอกสารอื่นๆ', `${t.documents} รายการ`, 'neutral']);
  const page = urlFor(baseUrl, `/accounting/monthly?month=${t.month}`);
  const bubble: Record<string, unknown> = {
    type: 'bubble',
    size: 'kilo',
    header: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: t.sent ? TONES.success.bg : TONES.neutral.bg,
      contents: [text(`บัญชีเดือน ${monthText(t.month)}`, { weight: 'bold', size: 'md' }), text(t.sent ? 'ส่งสำนักงานบัญชีแล้ว' : 'ยังไม่ได้ส่ง', { size: 'xs', color: '#666666' })],
    },
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: rows.map(([k, v, tone]) => ({
        type: 'box',
        layout: 'horizontal',
        contents: [text(k, { size: 'sm', color: '#666666', flex: 2 }), text(v, { size: 'sm', align: 'end', flex: 3, color: tone === 'neutral' ? '#111111' : TONES[tone].fg })],
      })),
    },
  };
  if (page) bubble.footer = { type: 'box', layout: 'vertical', contents: [uriButton('เปิดหน้าส่งบัญชี', page, true)] };
  return { type: 'flex', altText: `บัญชีเดือน ${monthText(t.month)}`, contents: bubble };
}

export function monthEndReminderText(t: MonthTotals, daysLeft: number, baseUrl?: string): string {
  const lines = [
    `🔔 ${daysLeft === 0 ? 'วันนี้สิ้นเดือน' : `อีก ${daysLeft} วันสิ้นเดือน`} - มีบิลซื้อค้างอยู่ไหม? ถ่ายรูปส่งมาในแชทนี้ได้เลย`,
    `ตอนนี้เดือน ${monthText(t.month)} มีบิล ${t.count} ใบ (ลงภาษีซื้อ ${t.inTax} ใบ)${t.problems ? ` · มีปัญหา ${t.problems} ใบ` : ''}`,
  ];
  const page = urlFor(baseUrl, `/accounting/monthly?month=${t.month}`);
  if (page) lines.push(page);
  return lines.join('\n');
}

export const ACCOUNTING_HELP = 'ส่งบิลซื้อ: ถ่ายรูปหรือส่ง PDF มาได้เลย (หลายรูปพร้อมกันได้) · พิมพ์ "บัญชี" ดูสรุปเดือนนี้ หรือ "บัญชี พ.ย." ดูเดือนอื่น';
