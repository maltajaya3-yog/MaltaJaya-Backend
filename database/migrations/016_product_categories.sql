BEGIN;

-- Kategori produk buatan pengguna (mis. "Tempat lilin"), di luar kategori bawaan 'patung' & 'salib'.
-- Kodenya selalu berawalan 'kat_' supaya tidak bentrok dengan kategori bawaan.
CREATE TABLE IF NOT EXISTS product_categories (
    code        VARCHAR(40) PRIMARY KEY CHECK (code ~ '^kat_[a-z0-9]+$'),
    label       VARCHAR(60) NOT NULL CHECK (BTRIM(label) <> ''),
    created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_product_categories_label
    ON product_categories (LOWER(BTRIM(label)));

-- Kategori bawaan 'perlengkapan' & 'lainnya' dihapus. Produk lama yang memakainya dipindah ke
-- kategori buatan berlabel sama, jadi datanya tidak hilang dan kategorinya bisa dihapus/diganti nanti.
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_main_category_check;

INSERT INTO product_categories (code, label)
SELECT 'kat_' || old.code, old.label
  FROM (VALUES ('perlengkapan', 'Perlengkapan'), ('lainnya', 'Lainnya')) AS old(code, label)
 WHERE EXISTS (SELECT 1 FROM products p WHERE p.main_category = old.code)
ON CONFLICT DO NOTHING;

UPDATE products p
   SET main_category = c.code
  FROM product_categories c
 WHERE p.main_category IN ('perlengkapan', 'lainnya')
   AND LOWER(c.label) = p.main_category;

ALTER TABLE products ADD CONSTRAINT products_main_category_check
    CHECK (main_category IN ('patung', 'salib') OR main_category ~ '^kat_[a-z0-9]+$');

COMMIT;
