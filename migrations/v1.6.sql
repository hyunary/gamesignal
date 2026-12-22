-- ============================================================
-- GameSignal v1.6 — 예측 대상 게임 추적 + 실적 채점
-- ============================================================
-- 기록용: 아래 객체는 운영 Neon에 이미 만들어져 있다 (2026-12-22 운영 정의를 조회해 옮김). 실행하지 않는다.
-- 전제: forecasts, forecast_threads (마이그레이션 파일 없이 운영에 만들어진 기존 테이블)

-- 1. 예측 대비 실제 판매량
CREATE TABLE IF NOT EXISTS forecast_outcomes (
    id              SERIAL          PRIMARY KEY,
    forecast_id     INTEGER         NOT NULL REFERENCES forecasts(id) ON DELETE CASCADE,
    as_of_date      DATE            NOT NULL,
    units_low       NUMERIC(10,2),
    units_mid       NUMERIC(10,2)   NOT NULL,
    units_high      NUMERIC(10,2),
    is_official     BOOLEAN         NOT NULL DEFAULT FALSE,
    is_lower_bound  BOOLEAN         NOT NULL DEFAULT FALSE,
    scope           VARCHAR(80)     NOT NULL DEFAULT '전 플랫폼',
    source_name     VARCHAR(120)    NOT NULL,
    source_url      TEXT,
    note            TEXT,
    created_at      TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_forecast_outcome UNIQUE (forecast_id, as_of_date, source_name)
);

-- 2. 예측 대상 게임 일별 동접·리뷰 (src/collectors/forecastTracking.js)
--    game_snapshots와 분리: 섞이면 신호 엔진의 신규 진입·리뷰 급증 판정에 영향
--    수집에 실패한 칸은 NULL
CREATE TABLE IF NOT EXISTS forecast_snapshots (
    id                BIGSERIAL     PRIMARY KEY,
    forecast_id       INTEGER       NOT NULL REFERENCES forecasts(id) ON DELETE CASCADE,
    app_id            INTEGER       NOT NULL,
    snapshot_date     DATE          NOT NULL,
    concurrent_users  INTEGER,
    review_total      INTEGER,
    review_positive   INTEGER,
    collected_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_forecast_snapshot UNIQUE (forecast_id, snapshot_date)
);

-- 3. 예측 스레드에 분위수와 모델 버전
ALTER TABLE forecast_threads ADD COLUMN IF NOT EXISTS p10           NUMERIC(10,2);
ALTER TABLE forecast_threads ADD COLUMN IF NOT EXISTS p50           NUMERIC(10,2);
ALTER TABLE forecast_threads ADD COLUMN IF NOT EXISTS p90           NUMERIC(10,2);
ALTER TABLE forecast_threads ADD COLUMN IF NOT EXISTS model_version VARCHAR(12);

-- 4. 예측 채점 뷰 — pg_get_viewdef('v_forecast_scores'::regclass, true) 결과 그대로
--    (PostgreSQL 뷰는 IF NOT EXISTS를 지원하지 않아 CREATE OR REPLACE 사용)
CREATE OR REPLACE VIEW v_forecast_scores AS
 WITH latest AS (
         SELECT DISTINCT ON (forecast_outcomes.forecast_id) forecast_outcomes.forecast_id,
            forecast_outcomes.as_of_date,
            forecast_outcomes.units_mid,
            forecast_outcomes.is_official,
            forecast_outcomes.is_lower_bound,
            forecast_outcomes.scope,
            forecast_outcomes.source_name
           FROM forecast_outcomes
          ORDER BY forecast_outcomes.forecast_id, forecast_outcomes.as_of_date DESC, forecast_outcomes.is_official DESC
        ), bands AS (
         SELECT t.id AS thread_id,
            t.forecast_id,
            f.game_slug,
            f.release_date,
            t.thread_date,
            t.thread_date - f.release_date AS forecast_dday,
                CASE
                    WHEN t.thread_date < f.release_date THEN 'pre_launch'::text
                    ELSE 'post_launch'::text
                END AS phase,
            t.updated_bear_min AS bear,
            t.updated_base_min AS base_lo,
            t.updated_base_max AS base_hi,
            t.updated_bull_max AS bull,
            t.p10,
            t.p50,
            t.p90,
            t.model_version
           FROM forecast_threads t
             JOIN forecasts f ON f.id = t.forecast_id
          WHERE t.updated_base_min IS NOT NULL AND f.release_date IS NOT NULL
        )
 SELECT b.thread_id,
    b.forecast_id,
    b.game_slug,
    b.release_date,
    b.thread_date,
    b.forecast_dday,
    b.phase,
    b.bear,
    b.base_lo,
    b.base_hi,
    b.bull,
    b.p10,
    b.p50,
    b.p90,
    b.model_version,
    l.as_of_date,
    l.as_of_date - b.release_date AS outcome_dday,
    l.units_mid AS actual_so_far,
    l.is_official,
    l.is_lower_bound,
    l.scope,
    l.source_name,
    round(ln(l.units_mid / sqrt(b.base_lo::numeric * b.base_hi::numeric)), 3) AS log_error,
        CASE
            WHEN l.units_mid > b.base_hi::numeric THEN 'under'::text
            WHEN (l.as_of_date - b.release_date) >= 365 AND l.units_mid < b.base_lo::numeric AND NOT l.is_lower_bound THEN 'over'::text
            WHEN (l.as_of_date - b.release_date) >= 365 AND l.units_mid >= b.base_lo::numeric THEN 'hit'::text
            WHEN l.units_mid >= b.base_lo::numeric THEN 'in_band'::text
            ELSE 'below_so_far'::text
        END AS verdict,
    row_number() OVER (PARTITION BY b.forecast_id, b.phase ORDER BY b.thread_date DESC, b.thread_id DESC) AS recency
   FROM bands b
     JOIN latest l ON l.forecast_id = b.forecast_id
  WHERE l.as_of_date >= b.release_date AND l.as_of_date >= b.thread_date;
