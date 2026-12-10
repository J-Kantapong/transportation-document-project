// One-off (user 2026-12-10): SPI government cars (tax-exempt) registered in สมุทรปราการ are charged a service fee of
// 2,500 for รย.1 and รย.3 and 3,000 for รย.2, receipt billed separately. Done as 3 SPI rate rows limited to
// registrationProvince = สมุทรปราการ (user chose this quick way: the rows look at the province only, not at tax-exempt,
// so a non-government SPI car registered in สมุทรปราการ would get the same price; on 2026-12-10 SPI had none).
//
// From the repo root:
//   node backend/scripts/set-spi-gov-samutprakan-rates.mjs                      dry run: reads production (read-only user)
//   node backend/scripts/set-spi-gov-samutprakan-rates.mjs --apply-production   adds the rows on production in one transaction
//
// Safety: it refuses to write unless the SPI table on production is exactly the 20 rows set on 2026-11-17 and
// 2026-12-10 (set-spi-rates.mjs + set-spi-m20a-rate.mjs).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const APPLY = process.argv.includes('--apply-production');
const CUSTOMER = 'SPI';

function fail(message) {
  console.error(message);
  process.exit(1);
}

// Only the two lines this script needs are read from .env, so the other secrets never enter the process.
function envUrls() {
  const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.env'), 'utf8');
  const clean = (v) => v.trim().replace(/^(['"])(.*)\1$/, '$2');
  let readOnly = '';
  const owners = [];
  for (const line of text.split(/\r?\n/)) {
    const ro = line.match(/^\s*PROD_READONLY_DATABASE_URL\s*=\s*(.*)$/);
    if (ro) readOnly = clean(ro[1]);
    const db = line.match(/^\s*#?\s*DATABASE_URL\s*=\s*(.*)$/); // active or commented-out
    if (db) owners.push(clean(db[1]));
  }
  return { readOnly, owners };
}

const host = (url) => new URL(url).hostname.replace('-pooler', '');
const { readOnly, owners } = envUrls();
if (!readOnly) fail('ยังไม่ได้ตั้ง PROD_READONLY_DATABASE_URL ใน backend/.env');
const writeUrl = owners.find((u) => host(u) === host(readOnly));
if (APPLY && !writeUrl) fail('ไม่พบ DATABASE_URL ของ production ใน backend/.env (บรรทัดที่ host เดียวกับ PROD_READONLY_DATABASE_URL)');

const row = (ccMin, ccMax, chassisPrefix, bodyPrefix, amount, kind = 'BASE', registrationProvince = null) => ({
  ccMin, ccMax, chassisPrefix, bodyPrefix, amount, includesReceipt: false, kind, registrationProvince,
  vehicleKind: kind === 'URGENT' ? 'ANY' : 'CAR',
});
// Production after set-spi-rates.mjs (2026-11-17), by sortOrder.
const BEFORE = [
  row(1400, 1600, 'MR2B78', null, 401),
  row(1400, 1600, 'MR2A78', null, 599),
  row(1400, 1600, 'MHFAB1', null, 599),
  row(1100, 1300, null, null, 509.5),
  row(2300, 2450, null, null, 655),
  row(2650, 2750, null, null, 655),
  row(2700, 2800, 'MR0YA3', null, 655),
  row(2700, 2800, 'MR04A8', null, 655),
  row(2700, 2800, 'MR05A3', null, 655),
  row(1700, 1900, null, null, 600),
  row(null, null, 'JTMADD', null, 685),
  row(null, null, null, null, 100, 'URGENT'),
  row(2450, 2550, 'MR2AB3', null, 512),
  row(2700, 2800, 'MR01A8', null, 655),
  row(2450, 2550, 'JTNAEA', null, 599),
  row(2700, 2800, 'MR02A8', null, 655),
  row(2700, 2800, 'MR03A8', null, 655),
  row(2700, 2800, 'JTFXB3', null, 1505),
  row(2300, 2450, null, 'รย.3-กระบะบรรทุกมีหลังคาแหนบ', 680),
];
BEFORE.push(row(1900, 2100, 'MHFABB', null, 714)); // M20A 1987cc นั่ง 3 ตอน (2026-12-10)
const SP = 'สมุทรปราการ';
const NEW_ROWS = [
  row(null, null, null, 'รย.1-', 2500, 'BASE', SP),
  row(null, null, null, 'รย.3-', 2500, 'BASE', SP),
  row(null, null, null, 'รย.2-', 3000, 'BASE', SP),
];
const AFTER = [...BEFORE, ...NEW_ROWS];

const num = (v) => (v === null || v === undefined ? null : Number(v));
const same = (a, b) =>
  num(a.ccMin) === num(b.ccMin) && num(a.ccMax) === num(b.ccMax) && (a.chassisPrefix ?? null) === (b.chassisPrefix ?? null) &&
  (a.bodyPrefix ?? null) === (b.bodyPrefix ?? null) && num(a.amount) === num(b.amount) && a.includesReceipt === b.includesReceipt &&
  a.kind === b.kind && a.vehicleKind === b.vehicleKind && (a.registrationProvince ?? null) === (b.registrationProvince ?? null) && !a.vatInclusive;
const show = (r) =>
  `${r.kind === 'BASE' ? 'ราคาหลัก' : r.kind} ${r.registrationProvince ?? ''} CC ${r.ccMin ?? '-'}-${r.ccMax ?? '-'} ตัวถัง ${r.chassisPrefix ?? '-'} ${r.bodyPrefix ?? ''} = ${num(r.amount)}`;

// Same matching rule as suggestRate in src/billing/billing-calculator.ts (specific rows first, then sortOrder).
function suggest(rates, v) {
  const out = !!v.province && v.province !== 'กรุงเทพมหานคร';
  const spec = (r) => (r.registrationProvince ? 2 : 0) + (r.bodyPrefix ? 1 : 0);
  const sorted = rates.map((r, i) => ({ ...r, i })).sort((a, b) => spec(b) - spec(a) || a.i - b.i);
  for (const r of sorted) {
    if (r.kind !== 'BASE') continue;
    if (out && !r.registrationProvince) continue;
    if (r.registrationProvince && r.registrationProvince !== (v.province ?? '')) continue;
    if (r.bodyPrefix && !(v.body ?? '').startsWith(r.bodyPrefix)) continue;
    if (r.ccMin !== null || r.ccMax !== null) {
      if (v.cc === null) continue;
      if (r.ccMin !== null && v.cc < num(r.ccMin)) continue;
      if (r.ccMax !== null && v.cc >= num(r.ccMax)) continue;
    }
    if (r.chassisPrefix && !v.chassis.toUpperCase().startsWith(r.chassisPrefix)) continue;
    return r;
  }
  return null;
}
const total = (r, receipt) => (r ? receipt + num(r.amount) : null);

const client = new pg.Client({ connectionString: APPLY ? writeUrl : readOnly });
await client.connect();
try {
  await client.query(APPLY ? 'BEGIN' : 'BEGIN TRANSACTION READ ONLY');
  const cust = await client.query('select id from "Customer" where name = $1', [CUSTOMER]);
  if (cust.rows.length !== 1) throw new Error(`หาลูกค้า ${CUSTOMER} ไม่เจอ หรือเจอมากกว่า 1 ราย (${cust.rows.length})`);
  const customerId = cust.rows[0].id;
  const current = (
    await client.query(
      `select id, "vehicleKind", "ccMin", "ccMax", "chassisPrefix", "bodyPrefix", "registrationProvince", amount, "vatInclusive", "includesReceipt", kind, "sortOrder"
       from "ServiceFeeRate" where "customerId" = $1 order by "sortOrder" ${APPLY ? 'for update' : ''}`,
      [customerId],
    )
  ).rows;

  if (current.length === AFTER.length && current.every((r, i) => same(r, AFTER[i]))) {
    console.log('มีแถวรถราชการสมุทรปราการอยู่แล้ว ไม่ต้องทำอะไร');
  } else {
    if (current.length !== BEFORE.length || !current.every((r, i) => same(r, BEFORE[i]))) {
      console.log('ตารางราคา SPI ตอนนี้:');
      current.forEach((r, i) => console.log(`  ${i}. ${show(r)}`));
      throw new Error('ตารางราคา SPI บน production ไม่ตรงกับ 20 แถวที่สคริปต์นี้รู้จัก (มีคนแก้ไปแล้ว) - ไม่เขียน');
    }
    NEW_ROWS.forEach((r, i) => console.log(`${APPLY ? 'กำลังเพิ่ม' : 'ทดลอง (ยังไม่เพิ่มจริง)'} แถวที่ ${BEFORE.length + i}: ${show(r)}`));

    // Every SPI car whose price this row changes (billed or not), to show it touches only what it should.
    const cars = (
      await client.query(
        `select v.chassis, v.body, v.cc, v.engine, v."registrationProvince" as province, s."taxExempt" as tax_exempt, coalesce(v."plateCategory",'')||' '||coalesce(v."plateNumber",'') as plate, s."receiptAmount" as receipt
         from "Vehicle" v
         join lateral (select * from "DocumentSubmission" d where d."vehicleId" = v.id order by d."createdAt" desc limit 1) s on true
         where v."customerId" = $1 and v."deletedAt" is null and s."receiptAmount" is not null`,
        [customerId],
      )
    ).rows;
    console.log('รถ SPI ที่ราคาเปลี่ยน:');
    for (const c of cars) {
      const v = { chassis: c.chassis, body: c.body, cc: num(c.cc), province: c.province };
      const before = total(suggest(BEFORE, v), num(c.receipt));
      const after = total(suggest(AFTER, v), num(c.receipt));
      if (before !== after) console.log(`  ${c.plate.padEnd(10)} ${c.engine} ${c.chassis} ใบเสร็จ ${num(c.receipt)}${c.tax_exempt ? ' (ยกเว้นภาษี)' : ' (ไม่ใช่รถยกเว้นภาษี!)'}: ${before ?? 'ไม่มีราคา'} -> ${after}`);
    }

    if (APPLY) {
      for (let i = 0; i < NEW_ROWS.length; i += 1) {
        const r = NEW_ROWS[i];
        await client.query(
          `insert into "ServiceFeeRate" (id, "customerId", label, "vehicleKind", "ccMin", "ccMax", "chassisPrefix", "bodyPrefix", "registrationProvince", amount, "vatInclusive", "includesReceipt", kind, "sortOrder", "createdAt", "updatedAt")
           values ($1, $2, '', $3, $4, $5, $6, $7, $8, $9, false, false, $10, $11, now(), now())`,
          [`c${randomBytes(12).toString('hex')}`, customerId, r.vehicleKind, r.ccMin, r.ccMax, r.chassisPrefix, r.bodyPrefix, r.registrationProvince, r.amount, r.kind, BEFORE.length + i],
        );
      }
      const saved = (
        await client.query(
          `select "vehicleKind", "ccMin", "ccMax", "chassisPrefix", "bodyPrefix", "registrationProvince", amount, "vatInclusive", "includesReceipt", kind
           from "ServiceFeeRate" where "customerId" = $1 order by "sortOrder"`,
          [customerId],
        )
      ).rows;
      if (saved.length !== AFTER.length || !saved.every((r, i) => same(r, AFTER[i]))) throw new Error('ตรวจหลังบันทึกแล้วไม่ตรง - ยกเลิกทั้งหมด');
      await client.query('COMMIT');
      console.log(`บันทึกแล้ว: ตารางราคา ${CUSTOMER} มี ${saved.length} แถว`);
    } else {
      console.log('ยังไม่ได้แก้อะไร - ถ้าถูกต้องให้รัน: node backend/scripts/set-spi-gov-samutprakan-rates.mjs --apply-production');
    }
  }
} catch (error) {
  console.error(`ผิดพลาด: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.query('ROLLBACK').catch(() => {});
  await client.end().catch(() => {});
}
