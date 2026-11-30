-- Plate-swap receipt of the old vehicle taken off a bill (user 2026-11-30): additive, nullable.
ALTER TABLE "InvoiceLine" ADD COLUMN "swapExcludedAmount" DECIMAL(12,2);
ALTER TABLE "InvoiceLine" ADD COLUMN "swapExcludedReason" TEXT;
