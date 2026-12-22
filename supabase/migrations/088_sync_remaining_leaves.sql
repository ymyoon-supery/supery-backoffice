-- 088_sync_remaining_leaves.sql
-- Bug fix: remaining_leaves was never reset at year start for 1+ year employees.
-- The accrue-annual-leave cron only handled under-1-year employees (comment said
-- "1년 이상은 15일 고정이므로 불필요"), so remaining_leaves drifted out of sync
-- after the first year. UI showed correct remaining (annual_leave_days - used_this_year)
-- but validate_and_submit_leave checked the stale DB value → "Insufficient leave balance".
--
-- This migration syncs remaining_leaves = entitlement - used_this_year for all
-- 1+ year employees, also correcting annual_leave_days for 3+ year bonuses.

UPDATE employees e
SET
  annual_leave_days = CASE
    WHEN EXTRACT(YEAR FROM AGE(CURRENT_DATE, e.hired_at::DATE))::INTEGER < 3
      THEN 15
    ELSE LEAST(
      15 + FLOOR((EXTRACT(YEAR FROM AGE(CURRENT_DATE, e.hired_at::DATE))::INTEGER - 1) / 2),
      25
    )::INTEGER
  END,
  remaining_leaves = GREATEST(
    CASE
      WHEN EXTRACT(YEAR FROM AGE(CURRENT_DATE, e.hired_at::DATE))::INTEGER < 3
        THEN 15
      ELSE LEAST(
        15 + FLOOR((EXTRACT(YEAR FROM AGE(CURRENT_DATE, e.hired_at::DATE))::INTEGER - 1) / 2),
        25
      )::INTEGER
    END::NUMERIC
    - COALESCE((
        SELECT SUM(lr.days_used)
        FROM leave_requests lr
        WHERE lr.employee_id = e.id
          AND lr.status IN ('APPROVED', 'PENDING')
          AND lr.leave_type IN ('ANNUAL', 'HALF_DAY', 'AM_HALF', 'PM_HALF', 'GROUP')
          AND lr.start_date >= DATE_TRUNC('year', NOW() AT TIME ZONE 'Asia/Seoul')::DATE
      ), 0),
    0
  )
WHERE e.is_active = true
  AND e.hired_at IS NOT NULL
  AND e.hired_at::DATE <= CURRENT_DATE - INTERVAL '1 year';
