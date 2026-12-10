// One-off (user 2026-12-10): bill the 22 SPI cars that SPI paid on 1/12/2569 (RGR52300 reports of 07/10 - 17/11).
// Uses the app's own BillingService (queue() for the suggested prices, createInvoice() to issue), so the bill is
// exactly what the billing page would make with every suggestion accepted.
//
// From the backend folder:
//   npx tsx scripts/bill-spi-2026-12-01.ts                       dry run: reads production with the read-only user
//   npx tsx scripts/bill-spi-2026-12-01.ts --apply-production    issues the bill on production
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APPLY = process.argv.includes('--apply-production');
const ISSUE_DATE = '2026-12-10';
const JOB_LABEL = 'จดทะเบียนรถยนต์';
// engine (no hyphen) -> amount on SPI's paper, paid 1/12
const PAPER: Record<string, number> = {
  A25A0H29776: 5715, '1GD2003927': 6930, '2ZRZ362427': 5149, '2NR6088070': 2400, '2NR6227978': 2598, '2NRY748517': 2598,
  '3NR6275966': 2060, '2NR6218972': 2598, '1GD9800499': 4060, '1GD9802855': 4060, '3NR6263352': 2060, '3NR6268157': 2060,
  '3NR6297967': 2060, '2NR6296974': 2598, M20ANG31988: 6765, '3NR6281337': 2060, '3NR6248804': 2060, A25A0H35525: 5715,
  '2NR6108638': 2400, '2NRY723154': 2598, '3NR6290510': 2060, '2NR6236267': 2598,
};

function envUrls() {
  const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.env'), 'utf8');
  const clean = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, '$2');
  let readOnly = '';
  const owners: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const ro = line.match(/^\s*PROD_READONLY_DATABASE_URL\s*=\s*(.*)$/);
    if (ro) readOnly = clean(ro[1]);
    const db = line.match(/^\s*#?\s*DATABASE_URL\s*=\s*(.*)$/);
    if (db) owners.push(clean(db[1]));
  }
  return { readOnly, owners };
}
const host = (url: string) => new URL(url).hostname.replace('-pooler', '');
const { readOnly, owners } = envUrls();
if (!readOnly) throw new Error('no PROD_READONLY_DATABASE_URL');
const writeUrl = owners.find((u) => host(u) === host(readOnly));
if (APPLY && !writeUrl) throw new Error('no production DATABASE_URL');
process.env.DATABASE_URL = APPLY ? writeUrl : readOnly; // PrismaService reads it in its constructor

const { PrismaService } = await import('../src/prisma/prisma.service.js');
const { BillingService } = await import('../src/billing/billing.service.js');
const prisma = new PrismaService();
const billing = new BillingService(prisma as never);
const norm = (s: string | null) => (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

try {
  const q = await billing.queue();
  const spi = q.customers.find((c) => c.name === 'SPI');
  if (!spi) throw new Error('SPI ไม่อยู่ในคิววางบิล');
  const engines = new Map(
    (await prisma.vehicle.findMany({ where: { id: { in: spi.vehicles.map((v) => v.id) } }, select: { id: true, engine: true } })).map((v) => [v.id, norm(v.engine)]),
  );
  const picked = spi.vehicles.filter((v) => PAPER[engines.get(v.id) ?? ''] !== undefined);
  const missing = Object.keys(PAPER).filter((e) => !picked.some((v) => engines.get(v.id) === e));
  if (missing.length) throw new Error(`ไม่อยู่ในคิววางบิล: ${missing.join(', ')}`);

  let paper = 0;
  let bill = 0;
  const problems: string[] = [];
  const lines = picked.map((v) => {
    const e = engines.get(v.id)!;
    const total = (v.receiptAmount ?? 0) + (v.suggestedServiceFee ?? 0) + (v.transferReceiptAmount ?? 0);
    paper += PAPER[e];
    bill += total;
    const flags = [
      v.account !== 'PERSONAL' && `บัญชี ${v.account}`,
      v.receiptAmountSource !== 'RECEIPT' && `ใบเสร็จ ${v.receiptAmountSource}`,
      v.suggestedServiceFee === null && 'ไม่มีราคา',
      v.ccWarning && `CC ${v.ccWarning}`,
      v.plateSwap && 'มีงานสลับเลข',
      v.inspectionSeparate && `ค่าตรวจแยก ${v.inspectionSeparate}`,
      v.suggestedAddOnIds.length && `ค่าเพิ่ม ${v.suggestedAddOnIds.length}`,
      v.transferReceiptAmount && `แจ้งย้าย ${v.transferReceiptAmount}`,
    ].filter(Boolean);
    if (v.suggestedServiceFee === null || v.receiptAmountSource !== 'RECEIPT' || v.ccWarning || v.plateSwap || v.account !== 'PERSONAL') problems.push(`${v.plateCategory} ${v.plateNumber}`);
    console.log(
      `${`${v.plateCategory} ${v.plateNumber}`.padEnd(10)} ${e.padEnd(12)} ใบเสร็จ ${String(v.receiptAmount).padStart(7)} + ${String(v.suggestedServiceFee).padStart(6)} = ${String(total).padStart(7)}  กระดาษ ${String(PAPER[e]).padStart(5)}  ${total - PAPER[e] ? `ต่าง ${total - PAPER[e]}` : 'ตรง'} ${flags.join(' · ')}`,
    );
    return { vehicleId: v.id, receiptAmount: v.receiptAmount, serviceFee: v.suggestedServiceFee, deduction: 0 };
  });
  console.log(`\nรวม ${lines.length} คัน: บิล ${bill} / กระดาษ ${paper} (ต่าง ${bill - paper}) · เลขบิลถัดไป ${q.suggestedPersonalInvoiceNo} (ล่าสุด ${q.lastPersonalInvoiceNo})`);
  if (problems.length) throw new Error(`มีคันที่ต้องตรวจก่อน: ${problems.join(', ')}`);

  if (APPLY) {
    const invoice = await billing.createInvoice({
      customerId: spi.id,
      invoiceNo: q.suggestedPersonalInvoiceNo,
      issueDate: ISSUE_DATE,
      jobLabel: JOB_LABEL,
      lines,
      extras: [],
    });
    console.log(`ออกบิลแล้ว ${invoice.invoiceNo}: ${invoice.lines.length} คัน ยอด ${invoice.netTotal}`);
  } else {
    console.log('ยังไม่ได้ออกบิล - ถ้าถูกต้องให้รัน: npx tsx scripts/bill-spi-2026-12-01.ts --apply-production');
  }
} finally {
  await prisma.$disconnect();
}
