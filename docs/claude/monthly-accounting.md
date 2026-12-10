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

## Round 2: bills through the LINE secretary (built 2026-12-10)

- Send a photo or a PDF / JPG / PNG file to the secretary chat with no command = a purchase bill (`source = 'LINE'`). `.csv` files still go to the bank-statement flow. Code: `monthly-accounting/line-intake.ts` (pure: commands, buttons, cards), `MonthlyAccountingService` (intake / finish / move / cancel), wired in `SecretaryService.handleEvents`.
- Photos sent together share LINE's `imageSet` = one batch. Each photo is stored and AI reading starts at once; only the last one of the batch answers, after all reads finish, with one card (bill, amount, status, month; buttons ดู / แก้ในเว็บ, ย้ายไปเดือนก่อน, ยกเลิกชุดนี้ with a confirm step). A batch is remembered by the file name `line-<batch>-<NN>…` (no new column); the "wait for the whole batch" counter is in memory (one server).
- Photos in one batch with the same seller + bill no. = pages of one bill: merged into one PDF on the first bill (pdf-lib, now also a backend dependency), empty fields filled from the other pages, the other rows soft-cancelled with a reason. Files are not deleted.
- Month: the current open month (Bangkok); after reading, a bill dated in an earlier month (1-6 months back) whose month is not sent yet moves there (audited).
- Same file sent again = refused (content hash), shown on the card.
- Commands: `บัญชี` (this month), `บัญชี เดือนก่อน`, `บัญชี พ.ย.`, `บัญชี พฤศจิกายน 2569`, `บัญชี 11/2569` = status card with a link. Listed in `คำสั่ง`.
- Month-end reminder: with 0-3 days left, the morning push adds "อีก N วันสิ้นเดือน - มีบิลซื้อค้างอยู่ไหม?" with this month's counts (every morning in that window, since the morning push may skip weekends).
- Web page: `/accounting/monthly?month=YYYY-MM` opens that month (card links); LINE bills show "ส่งจากไลน์".
- Live LINE not tested (needs the real channel); batching, page merge, month move, duplicate refusal, move back and cancel were run against the dev DB without AI on 2026-12-10.

## 50 ทวิ from customers through LINE (built 2026-12-10)

- Send a photo / PDF of a 50 ทวิ to the secretary chat, alone or mixed with purchase bills. The bill reader now also answers `documentType = "WHT_CERTIFICATE"` plus `whtAmount` (payer in seller fields, our company in buyer fields, certificate no. in billNo, pay date in billDate, paid amount in base/total).
- `finishLineBatch` takes such rows out of purchase bills (soft cancel "เป็น 50 ทวิ ที่ลูกค้าส่งมา ไม่ใช่บิลซื้อ", file kept) and the secretary answers one card per certificate (`wht-card.ts`). A 50 ทวิ uploaded on the web purchase-bill page gets a red check telling the user to cancel it there.
- Matching (`wht-match.ts`, no AI): customers with the payer's tax ID; their TVs ISSUED, WHT > 0, no certificate yet; every set of up to 8 of the newest 18 whose WHT adds up to the certificate's exactly. Ranked by paid amount = service total (within 1 baht), then date = TV issue date, then fewer TVs; when some set matches the paid amount the others are dropped. Up to 3 options shown.
- Nothing is saved until the user presses บันทึก (postback `wt|ok|<bill id>|<TV nos>`), which calls `TaxInvoiceService.createCertificate` (PAPER, number, date, amount, file, note "ส่งจากไลน์") - the same as the web.
- The same certificate sent again (same customer + WHT amount, and same number or same service total) = "บันทึกไว้แล้ว"; if the stored one lacks number / date, a button `wt|fill|<bill id>|<cert id>` fills them (never overwrites; audited).
- Checked 2026-12-10: the 3 sample certificates from the user match TV2026-144 / 143 / 149 on production data (read-only, unit test with the real amounts); the whole flow ran on the dev DB with a simulated reading (record, repeat, cancel). The AI reading of a real 50 ทวิ is not tested yet (no working local key).

## Wording

Plain Thai the owner uses, no "AI" in user-facing text (user 2026-12-09): e.g. "กำลังอ่านบิล", "ดูช่องนี้อีกที", levels shown as มีปัญหา / ต้องตรวจ / เรียบร้อย.

## Not verified

Live AI reading (image and PDF) was not tested: the dev `ANTHROPIC_API_KEY` is invalid. Everything else was browser-tested on the dev DB on 2026-12-09.
