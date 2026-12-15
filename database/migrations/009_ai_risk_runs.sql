BEGIN;

-- Satu kali klik "Hitung skor terbaru" = satu run. Setiap toko yang dinilai disimpan di
-- ai_risk_predictions (run_id), ringkasan naratif menunjuk run yang diringkas.
CREATE SEQUENCE IF NOT EXISTS ai_risk_run_number_seq;

CREATE TABLE IF NOT EXISTS ai_risk_runs (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_number     VARCHAR(40) NOT NULL UNIQUE,
    model_name     VARCHAR(60) NOT NULL,
    model_version  VARCHAR(30) NOT NULL,
    customer_count INTEGER NOT NULL DEFAULT 0 CHECK (customer_count >= 0),
    requested_by   UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_risk_runs_time
    ON ai_risk_runs (created_at DESC);

ALTER TABLE ai_risk_predictions
    ADD COLUMN IF NOT EXISTS run_id UUID REFERENCES ai_risk_runs(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS top_factors_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS display_metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_ai_risk_predictions_run
    ON ai_risk_predictions (run_id) WHERE run_id IS NOT NULL;

ALTER TABLE ai_narrative_summaries
    ADD COLUMN IF NOT EXISTS run_id UUID REFERENCES ai_risk_runs(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_ai_narrative_summaries_run
    ON ai_narrative_summaries (run_id, created_at DESC) WHERE run_id IS NOT NULL;

COMMIT;
