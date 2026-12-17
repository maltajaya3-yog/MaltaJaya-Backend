BEGIN;

-- Ongkir nota ditagihkan lewat piutang toko (tidak dicetak di nota, nota diberi "NB: belum termasuk ongkir").
-- TRUE = ongkir nota ini masuk piutang toko walaupun nota dibayar tunai. Nota lama tetap FALSE:
-- ongkir nota tunai lama sudah ikut dibayar tunai, ongkir nota tempo lama sudah ada di piutang.
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS shipping_on_account BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE sales_invoices DROP CONSTRAINT IF EXISTS sales_invoices_shipping_on_account_check;
ALTER TABLE sales_invoices ADD CONSTRAINT sales_invoices_shipping_on_account_check
    CHECK (NOT shipping_on_account OR (customer_id IS NOT NULL AND shipping_cost > 0));

COMMIT;
