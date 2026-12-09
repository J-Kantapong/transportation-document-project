# ส่งบัญชีประจำเดือน (monthly accounting hand-off)

Page `/accounting/monthly` (ADMIN only, menu after Suppliers). One page per month collects everything the accountant gets, then builds the hand-off sheet (ใบนำส่ง) and one ZIP.

## User decisions (2026-12-09)

- Only the owner uploads. AI OCR is the main way to fill purchase bills; every field can be edited by hand, and "+ เพิ่มเอง" adds a bill without a file.
- A purchase bill must be in the company's name: buyer tax ID = `SELLER_PROFILE.taxId`, or the name contains เทรดอินเตอร์ / tradeinter. Otherwise the bill is red and left out of purchase tax.
- Help the accounting office: a purchase-tax report (Excel) plus all bills merged into one PDF in the same order (replaces the old "combine purchase-tax invoices into one PDF" reminder).
- Rounds: 1 = this web page (built). 2 = LINE intake through the secretary bot (send photo/PDF, batch summary card, "บัญชี" / "บัญชี พ.ย." commands, multi-page merge by seller + bill no.). 3 = Gmail AI triage (work mailbox forwards to personal; unsure mails go to a LINE card; link-only mails downloaded only from approved senders). Still open: AI reads all mails with attachments vs. a sender list. A LINE reminder 3 days before month end comes with round 2.

## Claude's choices (round 1, open to change)

- ADMIN only, because the package contains payroll.
- Edits need no reason but are written to `AuditLog`; cancel and unlock need a reason.
- File limit 15 MB; images and PDFs only; duplicate file = 409 by `contentHash` (cleared on cancel).
- AI never overwrites a field in `manualFields` (fields typed by hand).
- Purchase tax may be claimed in the bill's month or up to 6 months later; older = red `too-old`, later than the month = yellow `future`.
- "ส่งแล้ว" locks the month (no add / edit / cancel, 409); blocked while AI reads are pending.

## Data

- `AccountingMonth` (month `YYYY-MM` PK, sentAt / sentById / sentNote).
- `PurchaseBill`: seller name / tax ID / branch, billNo, billDate, base / VAT / total, buyer name / tax ID, note, `manualFields`, file fields, `readStatus` NONE / PENDING / DONE / FAILED, `extraction`, cancel fields.
- `AccountingDocument`: month, category (free text with suggestions), title, note, optional file, cancel fields.
- Migration `20261209120000_monthly_accounting_package` (applied on the dev DB).

## Checks (`checkPurchaseBill`, backend `purchase-bill-extraction.ts`)

Level red / yellow / info. Red: buyer not the company, no buyer, duplicate (same seller tax ID or name + billNo, any month), too old. Yellow: missing fields, empty bill, AI read failed, seller tax-ID check digit, VAT not 7 % (±1 baht), base + VAT ≠ total, AI unsure fields, future date. `inPurchaseTax` = has VAT and buyer ok and not duplicate / too old / pending.

## API (`/api/monthly-accounting`, ADMIN)

| Method | Path | Notes |
|---|---|---|
| GET | `months/:month` | bills (with checks), documents, lock info, `aiEnabled` |
| POST | `months/:month/send` | `{ note? }`, locks |
| POST | `months/:month/unsend` | `{ remark }` |
| POST | `months/:month/purchase-bills/upload` | multipart `files` (≤ 20), AI reads in background |
| POST | `months/:month/purchase-bills` | multipart, manual bill, optional `file` |
| PATCH | `purchase-bills/:id` | changed fields + `expectedUpdatedAt`; `month` moves the bill |
| POST | `purchase-bills/:id/cancel` / `reread` | cancel needs `remark` |
| GET | `purchase-bills/:id/file` | |
| POST | `months/:month/documents` | multipart, file or note required |
| PATCH | `documents/:id`; POST `documents/:id/cancel`; GET `documents/:id/file` | |

## ZIP (built in the browser, `lib/monthly-accounting-package.ts`)

`00-handoff-sheet.pdf` (the user's own format, 2026-12-09: ลำดับ / รายการ / ฉบับที่อ้างอิง / จำนวนเงิน / หมายเหตุ, one line per document (amount: TV grand total, bill total, payroll gross, issued 50 ทวิ amount paid with the tax in the note): each TV with ได้แล้ว (e-WHT / 50 ทวิ กระดาษ) / รอ 50 ทวิ / ยกเลิก / ออกแทน, each purchase bill, payslips, each issued 50 ทวิ, each other document; blank lines up to 25 for hand-written items; sign lines), `01-sales/` (same content as the tax-invoice page ZIP, via `collectSalesFiles`), `02-purchases/purchase-tax-report.xlsx` + `purchase-bills.pdf`, `03-payroll/payslips.pdf` + `payroll-summary.xlsx` (approved/paid run of the month), `04-wht-issued/wht-certificates.pdf`, `05-other-docs/`, `summary.txt`. The tax-invoice page's own ZIP button is unchanged.

## 50 ทวิ received late (user 2026-12-09)

A customer 50 ทวิ recorded this month (`WhtCertificate.createdAt`, Bangkok month) for a TV of an earlier month is listed on the hand-off sheet right after this month's TVs ("หนังสือรับรองการหักภาษี ณ ที่จ่าย (ได้รับเพิ่ม) ของ TV…", amount = certificate amount, note = e-WHT / กระดาษ + customer) and its file goes to `01-sales/50tawi-received/`. One whose TVs are all in this month is already shown on the TV row. `GET /api/billing/wht-certificates?recordedMonth=YYYY-MM` filters by recorded month (new optional query).

## Wording

Plain Thai the owner uses, no "AI" in user-facing text (user 2026-12-09): e.g. "กำลังอ่านบิล", "ดูช่องนี้อีกที", levels shown as มีปัญหา / ต้องตรวจ / เรียบร้อย.

## Not verified

Live AI reading (image and PDF) was not tested: the dev `ANTHROPIC_API_KEY` is invalid. Everything else was browser-tested on the dev DB on 2026-12-09.
