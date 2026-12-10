// One-off (user 2026-12-10): fix 3 SPI engine numbers mistyped at entry, found by comparing SPI's RGR52300
// reports (24/11 and 1/12 payments) with production. Each change is logged to VehicleEditLog in the same transaction.
//
// From the repo root:
//   node backend/scripts/fix-spi-engine-typos.mjs                      dry run: reads production (read-only user)
//   node backend/scripts/fix-spi-engine-typos.mjs --apply-production   writes on production in one transaction
//
// Safety: a car is changed only if it is found by chassis (not deleted) with exactly the wrong engine below;
// if any of the 3 does not match, nothing is written.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const APPLY = process.argv.includes('--apply-production');
const REMARK = 'แก้เลขเครื่องที่พิมพ์ผิดตอนบันทึก ตามรายงาน SPI (RGR52300) รอบจ่าย 24/11 และ 1/12/2569';
const FIXES = [
  { chassis: 'MR2B78D3600006871', plate: '8ขฌ 6543', from: '2NR6208638', to: '2NR6108638' },
  { chassis: 'MHFAB1BY300121293', plate: '8ขญ 9358', from: '2NTY723154', to: '2NRY723154' },
  { chassis: 'JTFXB3AP108012589', plate: '1นฎ 4660', from: '1GGD9779992', to: '1GD9779992' },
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

const client = new pg.Client({ connectionString: APPLY ? writeUrl : readOnly });
await client.connect();
try {
  await client.query(APPLY ? 'BEGIN' : 'BEGIN TRANSACTION READ ONLY');
  const found = [];
  for (const f of FIXES) {
    const rows = (
      await client.query(
        `select v.id, v.engine, coalesce(v."plateCategory",'')||' '||coalesce(v."plateNumber",'') as plate, c.name as customer
         from "Vehicle" v join "Customer" c on c.id = v."customerId"
         where v.chassis = $1 and v."deletedAt" is null ${APPLY ? 'for update of v' : ''}`,
        [f.chassis],
      )
    ).rows;
    if (rows.length !== 1) throw new Error(`${f.chassis}: เจอ ${rows.length} คัน (ต้องเจอ 1)`);
    const v = rows[0];
    if (v.engine === f.to) {
      console.log(`  ${v.plate} ${f.chassis}: แก้แล้ว (${f.to}) ข้าม`);
      continue;
    }
    if (v.engine !== f.from || v.customer !== 'SPI' || v.plate !== f.plate) {
      throw new Error(`${f.chassis}: ข้อมูลไม่ตรงที่คาด (เลขเครื่อง ${v.engine}, ทะเบียน ${v.plate}, ลูกค้า ${v.customer}) - ไม่แก้`);
    }
    const clash = await client.query(
      `select count(*)::int n from "Vehicle" where "deletedAt" is null and id <> $1 and upper(regexp_replace(engine,'[^A-Za-z0-9]','','g')) = $2`,
      [v.id, f.to],
    );
    if (clash.rows[0].n) throw new Error(`${f.to} มีอยู่แล้วในรถคันอื่น - ไม่แก้`);
    found.push({ ...f, id: v.id });
    console.log(`  ${v.plate} ${f.chassis}: ${f.from} -> ${f.to}`);
  }

  if (APPLY) {
    for (const f of found) {
      await client.query(`update "Vehicle" set engine = $2, "updatedAt" = now() where id = $1 and engine = $3`, [f.id, f.to, f.from]);
      await client.query(
        `insert into "VehicleEditLog" (id, "vehicleId", remark, changes, "editedAt", "editedById") values ($1, $2, $3, $4, now(), null)`,
        [`c${randomBytes(12).toString('hex')}`, f.id, REMARK, JSON.stringify({ engine: { from: f.from, to: f.to } })],
      );
    }
    for (const f of found) {
      const r = await client.query('select engine from "Vehicle" where id = $1', [f.id]);
      if (r.rows[0].engine !== f.to) throw new Error(`ตรวจหลังบันทึก ${f.chassis} ไม่ตรง - ยกเลิกทั้งหมด`);
    }
    await client.query('COMMIT');
    console.log(`บันทึกแล้ว ${found.length} คัน (มีประวัติใน VehicleEditLog)`);
  } else {
    console.log('ยังไม่ได้แก้อะไร - ถ้าถูกต้องให้รัน: node backend/scripts/fix-spi-engine-typos.mjs --apply-production');
  }
} catch (error) {
  console.error(`ผิดพลาด: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.query('ROLLBACK').catch(() => {});
  await client.end().catch(() => {});
}
