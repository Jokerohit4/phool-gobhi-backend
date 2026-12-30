# Goal plan journey

How to follow one person, or everyone, through the "Your plan" screen.

- `flow_id` ties together everything done in one visit; `session_id` ties visits to an app session.
- `source` says where the screen was opened from: `onboarding`, `today` or `route`.
- No event carries a weight, gender, condition, allergy or calorie number.

## The path

1. `goal_plan_today_shown` → `goal_plan_edit_tapped` (from home), or onboarding.
2. `goal_plan_screen_opened` → `goal_plan_loaded` or `goal_plan_load_failed`.
3. Missing answers: `goal_plan_details_shown` → `_answered` → `_blocked` → `_submitted`, or `goal_plan_skipped` → `_resumed`.
4. Plan built (server): `goal_plan_generated` says Gemini or fallback, how long, and why it failed.
5. Adjusting: `goal_plan_section_opened` → toggles and choices → `goal_plan_section_closed`.
6. Saving: `goal_plan_save_tapped` → `goal_plan_save_result`, then `goal_plan_saved` / `_edited` / `_phase_started` (server).
7. Using it: `goal_plan_task_opened`, `goal_plan_task_toggled`, `goal_plan_day_browsed`, `goal_plan_first_credit_visible`.
8. Leaving: `goal_plan_screen_closed` (seconds, saved, last view) or `goal_plan_deferred`.

## One person's journey, in order

```sql
SELECT ts, event, properties
FROM `phool-gobhi.analytics_dev.events_between`(
  TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY), CURRENT_TIMESTAMP(), [])
WHERE distinct_id = @user_id AND STARTS_WITH(event, 'goal_plan_')
ORDER BY ts;
```

## Funnel: how many people reach each step

```sql
SELECT event, COUNT(DISTINCT distinct_id) AS people
FROM `phool-gobhi.analytics_dev.events_between`(
  TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 30 DAY), CURRENT_TIMESTAMP(),
  ['goal_plan_screen_opened', 'goal_plan_details_shown', 'goal_plan_details_submitted',
   'goal_plan_skipped', 'goal_plan_save_tapped', 'goal_plan_saved',
   'goal_plan_task_toggled'])
GROUP BY event ORDER BY people DESC;
```
