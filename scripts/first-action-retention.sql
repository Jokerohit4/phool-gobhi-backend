-- BigQuery Standard SQL. Run against analytics_prod for the baseline.
-- Replace analytics_prod with analytics_dev to verify test journeys.
-- Example: bq query --use_legacy_sql=false < scripts/first-action-retention.sql
DECLARE as_of TIMESTAMP DEFAULT CURRENT_TIMESTAMP();
DECLARE signup_from DATE DEFAULT DATE_SUB(DATE(as_of, 'Asia/Kolkata'), INTERVAL 76 DAY);
DECLARE today DATE DEFAULT DATE(as_of, 'Asia/Kolkata');
-- Supply known QA account IDs in the query job, never in the checked-in file.
DECLARE excluded_owners ARRAY<STRING> DEFAULT [];

WITH raw AS (
  SELECT distinct_id, ts, DATE(ts, 'Asia/Kolkata') AS local_day, event,
    JSON_VALUE(properties, '$.platform') AS platform,
    JSON_VALUE(properties, '$.anon_distinct_id') AS anon,
    JSON_VALUE(properties, '$.stage') AS stage,
    JSON_VALUE(properties, '$.variant') AS variant
  FROM `phool-gobhi.analytics_prod.events_between`(
    TIMESTAMP(DATE_SUB(signup_from, INTERVAL 1 DAY), 'Asia/Kolkata'), as_of, []
  )
  WHERE distinct_id IS NOT NULL
),
identity_map AS (
  SELECT anon, ANY_VALUE(distinct_id) AS owner
  FROM raw
  WHERE event = 'identify' AND anon IS NOT NULL
  GROUP BY anon
  HAVING COUNT(DISTINCT distinct_id) = 1
),
events AS (
  SELECT raw.* EXCEPT(distinct_id), COALESCE(identity_map.owner, raw.distinct_id) AS owner,
    event IN ('workout_finished', 'workout_credited', 'health_food_logged', 'water_logged',
      'run_finished', 'independent_checkin', 'attendance_recorded', 'today_target_hit') AS action_done,
    platform IN ('android', 'ios') AND event IN ('session_started', 'screen_viewed',
      'home_viewed', 'streak_viewed', 'explore_visible', 'coins_catalog_viewed') AS app_touch
  FROM raw LEFT JOIN identity_map ON raw.distinct_id = identity_map.anon
),
mobile AS (
  SELECT DISTINCT owner FROM events WHERE platform IN ('android', 'ios')
),
signups AS (
  SELECT e.owner, MIN(e.ts) AS signup_at, MIN(e.local_day) AS signup_day
  FROM events e JOIN mobile USING (owner)
  WHERE e.event = 'signup_completed' AND e.local_day >= signup_from AND e.local_day < today
    AND e.owner NOT IN UNNEST(excluded_owners)
  GROUP BY e.owner
),
by_person AS (
  SELECT s.owner, s.signup_at, s.signup_day,
    COALESCE(
      ARRAY_AGG(IF(e.event = 'first_action_journey' AND e.stage = 'assigned', e.variant, NULL)
        IGNORE NULLS ORDER BY e.ts LIMIT 1)[SAFE_OFFSET(0)], 'unassigned'
    ) AS variant,
    MIN(IF(e.event = 'home_viewed', e.ts, NULL)) AS first_home,
    MIN(IF(e.action_done, e.ts, NULL)) AS first_action,
    COUNTIF(e.app_touch AND e.local_day = DATE_ADD(s.signup_day, INTERVAL 1 DAY)) > 0 AS d1,
    COUNTIF(e.app_touch AND e.local_day = DATE_ADD(s.signup_day, INTERVAL 7 DAY)) > 0 AS d7,
    COUNTIF(e.app_touch AND DATE_DIFF(e.local_day, s.signup_day, DAY) BETWEEN 1 AND 7) > 0 AS any_week1,
    COUNTIF(e.action_done AND e.local_day = DATE_ADD(s.signup_day, INTERVAL 1 DAY)) > 0 AS action_d1,
    COUNT(DISTINCT IF(e.action_done AND DATE_DIFF(e.local_day, s.signup_day, DAY) BETWEEN 0 AND 7,
      e.local_day, NULL)) AS action_days
  FROM signups s LEFT JOIN events e ON e.owner = s.owner AND e.ts >= s.signup_at
  GROUP BY s.owner, s.signup_at, s.signup_day
)
SELECT variant,
  COUNT(*) AS signups,
  COUNTIF(TIMESTAMP_ADD(signup_at, INTERVAL 24 HOUR) <= as_of) AS eligible_24h,
  COUNTIF(TIMESTAMP_ADD(signup_at, INTERVAL 24 HOUR) <= as_of AND
    first_home < TIMESTAMP_ADD(signup_at, INTERVAL 24 HOUR)) AS home_24h,
  COUNTIF(TIMESTAMP_ADD(signup_at, INTERVAL 24 HOUR) <= as_of AND
    first_action < TIMESTAMP_ADD(signup_at, INTERVAL 24 HOUR)) AS action_24h,
  COUNTIF(TIMESTAMP_ADD(signup_at, INTERVAL 24 HOUR) <= as_of AND
    first_home < TIMESTAMP_ADD(signup_at, INTERVAL 24 HOUR) AND
    first_action < TIMESTAMP_ADD(signup_at, INTERVAL 24 HOUR)) AS reached_home_and_acted_24h,
  APPROX_QUANTILES(IF(TIMESTAMP_ADD(signup_at, INTERVAL 24 HOUR) <= as_of AND
    first_action >= first_home AND first_action < TIMESTAMP_ADD(signup_at, INTERVAL 24 HOUR),
    TIMESTAMP_DIFF(first_action, first_home, SECOND), NULL), 100)[SAFE_OFFSET(50)]
    AS median_seconds_home_to_first_action,
  COUNTIF(signup_day < DATE_SUB(today, INTERVAL 1 DAY)) AS eligible_d1,
  COUNTIF(signup_day < DATE_SUB(today, INTERVAL 1 DAY) AND d1) AS returned_d1,
  COUNTIF(signup_day < DATE_SUB(today, INTERVAL 1 DAY) AND action_d1) AS acted_d1,
  COUNTIF(signup_day < DATE_SUB(today, INTERVAL 7 DAY)) AS eligible_d7,
  COUNTIF(signup_day < DATE_SUB(today, INTERVAL 7 DAY) AND d7) AS returned_d7,
  COUNTIF(signup_day < DATE_SUB(today, INTERVAL 7 DAY) AND any_week1) AS returned_days_1_to_7,
  COUNTIF(signup_day < DATE_SUB(today, INTERVAL 7 DAY) AND action_days >= 2) AS acted_on_multiple_days
FROM by_person
GROUP BY variant
ORDER BY variant;

-- This is the observed reminder funnel. Acceptance is the push provider's
-- acknowledgement. A device open is evidence of an open where reported.
WITH events AS (
  SELECT distinct_id, event, ts,
    JSON_VALUE(properties, '$.notification_id') AS notification_id,
    JSON_VALUE(properties, '$.push_type') AS push_type
  FROM `phool-gobhi.analytics_prod.events_between`(
    TIMESTAMP(signup_from, 'Asia/Kolkata'), as_of, []
  )
  WHERE distinct_id IS NOT NULL AND distinct_id NOT IN UNNEST(excluded_owners)
),
sent AS (
  SELECT distinct_id, notification_id, MIN(ts) AS sent_at
  FROM events
  WHERE event = 'push_sent' AND push_type = 'nudge:first_action_return'
    AND notification_id IS NOT NULL
  GROUP BY distinct_id, notification_id
),
outcomes AS (
  SELECT s.notification_id,
    MIN(IF(e.event = 'push_opened' AND e.notification_id = s.notification_id, e.ts, NULL)) AS opened_at,
    MAX(IF(e.event IN ('workout_finished', 'workout_credited', 'health_food_logged', 'water_logged',
      'run_finished', 'independent_checkin', 'attendance_recorded', 'today_target_hit'), e.ts, NULL)) AS last_action_at
  FROM sent s
  LEFT JOIN events e ON e.distinct_id = s.distinct_id AND e.ts >= s.sent_at
    AND e.ts < TIMESTAMP_ADD(s.sent_at, INTERVAL 24 HOUR)
  WHERE TIMESTAMP_ADD(s.sent_at, INTERVAL 24 HOUR) <= as_of
  GROUP BY s.notification_id
)
SELECT COUNT(*) AS accepted_with_24h_followup, COUNTIF(opened_at IS NOT NULL) AS opened_in_24h,
  COUNTIF(last_action_at IS NOT NULL) AS acted_in_24h,
  COUNTIF(last_action_at >= opened_at) AS acted_after_open_in_24h
FROM outcomes;
