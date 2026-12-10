// One-off (user 2026-12-10): bill PB2026-019 (SPI, ISSUED) charged the 2 government cars registered in สมุทรปราการ
// (กธ 3150 รย.1, บน 2429 รย.3) a service fee of 655; the SPI rate for these is now 2,500. Same effect as editing the
// line amounts on the bill-edit page: line serviceFee, bill totals, and one AuditLog 'update' row with a remark.
//
// From the repo root:
//   node backend/scripts/fix-pb2026-019-gov-fee.mjs                      dry run: reads production (read-only user)
//   node backend/scripts/fix-pb2026-019-gov-fee.mjs --apply-production   writes on production in one transaction
//
// Safety: stops unless the bill is still ISSUED, untouched since 2026-11-24 (updatedAt), has no tax invoice, and both
// lines still show 655.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const APPLY = process.argv.includes('--apply-production');
const INVOICE_NO = 'PB2026-019';
const EXPECTED_UPDATED_AT = '2026-11-24T03:05:52.626Z';
const REMARK = 'รถราชการจดสมุทรปราการ ค่าบริการ รย.1 / รย.3 คันละ 2,500 (ผู้ใช้ 2026-12-10) แทน 655';
const FIXES = [
  { plate: 'กธ 3150', chassis: 'MR03A8JV100203872', from: 655, to: 2500 },
  { plate: 'บน 2429', chassis: 'MR0AB9DA901511773', from: 655, to: 2500 },
];

function fail(message) {
  console.error(message);
  process.exit(1);
}
function envUrls() {
  const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.env'), 'utf8');
  const clean = (v) => v.trim().replace(/^(['"])(.*)\1$/, '$2');
  let readOnly = '';
  const owners = [];
  for (const line of text.split(/\r?\n/)) {
    const ro = line.match(/^\s*PROD_READONLY_DATABASE_URL\s*=\s*(.*)$/);
    if (ro) readOnly = clean(ro[1]);
    const db = line.match(/^\s*#?\s*DATABASE_URL\s*=\s*(.*)$/);
    if (db) owners.push(clean(db[1]));
  }
  return { readOnly, owners };
}
const host = (url) => new URL(url).hostname.replace('-pooler', '');
const { readOnly, owners } = envUrls();
if (!readOnly) fail('ยังไม่ได้ตั้ง PROD_READONLY_DATABASE_URL ใน backend/.env');
const writeUrl = owners.find((u) => host(u) === host(readOnly));
if (APPLY && !writeUrl) fail('ไม่พบ DATABASE_URL ของ production ใน backend/.env');

const n = Number;
const round2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;

const client = new pg.Client({ connectionString: APPLY ? writeUrl : readOnly });
await client.connect();
try {
  await client.query(APPLY ? 'BEGIN' : 'BEGIN TRANSACTION READ ONLY');
  const inv = (await client.query(`select * from "Invoice" where "invoiceNo" = $1 ${APPLY ? 'for update' : ''}`, [INVOICE_NO])).rows[0];
  if (!inv) throw new Error(`ไม่พบบิล ${INVOICE_NO}`);
  if (inv.status !== 'ISSUED') throw new Error(`บิลสถานะ ${inv.status} ไม่ใช่รอรับเงิน - ไม่แก้`);
  if (inv.updatedAt.toISOString() !== EXPECTED_UPDATED_AT) throw new Error(`บิลถูกแก้ไปแล้ว (${inv.updatedAt.toISOString()}) - ไม่แก้`);
  const tv = await client.query('select count(*)::int c from "TaxInvoice" where "invoiceId" = $1', [inv.id]);
  if (tv.rows[0].c) throw new Error('บิลมีใบกำกับแล้ว - ไม่แก้');

  const lines = (await client.query('select * from "InvoiceLine" where "invoiceId" = $1', [inv.id])).rows;
  const items = (await client.query('select kind, amount from "InvoiceItem" where "invoiceId" = $1', [inv.id])).rows;
  const changes = {};
  for (const f of FIXES) {
    const l = lines.find((x) => x.chassis === f.chassis);
    if (!l || l.plateText !== f.plate) throw new Error(`ไม่พบรถ ${f.plate} ในบิล`);
    if (n(l.serviceFee) !== f.from) throw new Error(`${f.plate} ค่าบริการในบิลเป็น ${l.serviceFee} ไม่ใช่ ${f.from} - ไม่แก้`);
    l.serviceFee = f.to;
    f.id = l.id;
    changes[`รถ ${f.plate} · serviceFee`] = { from: f.from, to: f.to };
  }

  // Same as computeInvoiceTotals in src/billing/billing-calculator.ts, with the bill's own VAT / WHT rates.
  const itemSum = (k) => items.filter((i) => i.kind === k).reduce((s, i) => s + n(i.amount), 0);
  const extrasSum = (Array.isArray(inv.extras) ? inv.extras : []).reduce((s, e) => s + n(e.amount), 0);
  const feeTotal = round2(lines.reduce((s, l) => s + n(l.receiptAmount) + n(l.swapReceiptAmount ?? 0) + n(l.transferReceiptAmount ?? 0), 0) + itemSum('FEE'));
  const serviceTotal = round2(lines.reduce((s, l) => s + n(l.serviceFee), 0) + extrasSum + itemSum('SERVICE'));
  const goodsTotal = round2(itemSum('GOODS'));
  const vatAmount = round2(((serviceTotal + goodsTotal) * n(inv.vatRate)) / 100);
  const whtAmount = round2((serviceTotal * n(inv.whtRate)) / 100);
  const netTotal = round2(round2(feeTotal + serviceTotal + goodsTotal + vatAmount) - whtAmount);
  if (feeTotal !== n(inv.feeTotal) || goodsTotal !== n(inv.goodsTotal)) throw new Error('คำนวณยอดค่าธรรมเนียมไม่ตรงกับบิลเดิม - ไม่แก้');
  const totals = { serviceTotal, vatAmount, whtAmount, netTotal };
  for (const [k, v] of Object.entries(totals)) if (v !== n(inv[k])) changes[k] = { from: n(inv[k]), to: v };

  console.log(`${APPLY ? 'กำลังแก้' : 'ทดลอง (ยังไม่แก้จริง)'} ${INVOICE_NO}:`);
  for (const [k, v] of Object.entries(changes)) console.log(`  ${k}: ${v.from} -> ${v.to}`);

  if (APPLY) {
    for (const f of FIXES) await client.query('update "InvoiceLine" set "serviceFee" = $2 where id = $1', [f.id, f.to]);
    await client.query(
      'update "Invoice" set "serviceTotal" = $2, "vatAmount" = $3, "whtAmount" = $4, "netTotal" = $5, "updatedAt" = now() where id = $1',
      [inv.id, serviceTotal, vatAmount, whtAmount, netTotal],
    );
    await client.query(
      `insert into "AuditLog" (id, entity, "entityId", action, remark, changes, "editedById", "createdAt") values ($1, 'Invoice', $2, 'update', $3, $4, null, now())`,
      [`c${randomBytes(12).toString('hex')}`, inv.id, REMARK, JSON.stringify(changes)],
    );
    await client.query('COMMIT');
    console.log('บันทึกแล้ว (มีประวัติใน AuditLog ของบิล)');
  } else {
    console.log('ยังไม่ได้แก้อะไร - ถ้าถูกต้องให้รัน: node backend/scripts/fix-pb2026-019-gov-fee.mjs --apply-production');
  }
} catch (error) {
  console.error(`ผิดพลาด: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.query('ROLLBACK').catch(() => {});
  await client.end().catch(() => {});
}
