-- Read-only (#26 §6). Minutes from the provider's own time to our detection.
SELECT provider, kind, COUNT(*) AS found,
       MIN(CASE WHEN share >= 0.5 THEN minutes END) AS median_minutes, MIN(CASE WHEN share >= 0.95 THEN minutes END) AS p95_minutes
  FROM (SELECT provider, kind, (detected_at - provider_time) / 60000 AS minutes,
               CUME_DIST() OVER (PARTITION BY provider, kind ORDER BY detected_at - provider_time) AS share
          FROM detection_log WHERE provider_time IS NOT NULL)
 GROUP BY provider, kind;
SELECT reason, SUM(index_reported = 0) AS index_misses, COUNT(*) AS changes FROM detection_log
 WHERE provider = 'tvmaze' AND index_reported IS NOT NULL GROUP BY reason;
SELECT status, lookup_id IS NULL AS without_id, COUNT(*) AS shows FROM motn_shows GROUP BY 1, 2;
SELECT kind, COUNT(*) AS times FROM detection_log WHERE provider = 'motn' AND provider_time IS NULL GROUP BY kind;
SELECT period_key, used, reserved, provisional_used, provider_used_seen, used - provider_used_seen AS counted_above_provider,
       CASE WHEN (used - provider_used_seen) * 10 > planning_limit THEN 'consider quota-correct' ELSE '' END AS note,
       planning_limit, hard_limit FROM quota_buckets WHERE provider = 'motn' ORDER BY period_key DESC LIMIT 3;
SELECT ROUND(SUM(86400000.0 / interval_ms), 1) AS lookups_needed_per_day, COUNT(*) AS shows FROM motn_shows WHERE status = 'ok';
