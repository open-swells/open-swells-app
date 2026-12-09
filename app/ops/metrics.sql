-- Starter queries for the first-party analytics database (analytics.db,
-- separate from main.db; see server/analytics.go and web/static/events.js).
--
--   sqlite3 -readonly -header -column /var/lib/open-swells/analytics.db < ops/metrics.sql
--
-- or paste one query at a time. Timestamps are UTC.
--
-- `visitor` is a hash of IP + user agent with a salt that changes every UTC
-- day (and on app restart), so it means "one browser on one day". Sessions
-- and same-day funnels are exact enough; visitors are NOT comparable across
-- days, so nothing here counts returning visitors. Server-side events (such
-- as embed_view) use visitor = 'server'. Browsers sending Do Not Track or
-- Global Privacy Control are not counted. signed_in on page_view is often 0
-- because the beacon fires before Firebase restores the session.

-- Daily visitors, sessions and page views, last 14 days. A session ends
-- after 30 minutes without an event.
WITH ev AS (
  SELECT visitor, ts, name,
         LAG(ts) OVER (PARTITION BY visitor ORDER BY ts) AS prev_ts
  FROM events
  WHERE visitor <> 'server' AND ts >= datetime('now', '-14 days')
)
SELECT date(ts) AS day,
       COUNT(DISTINCT visitor) AS visitors,
       SUM(prev_ts IS NULL OR ts > datetime(prev_ts, '+30 minutes')) AS sessions,
       SUM(name = 'page_view') AS page_views
FROM ev
GROUP BY day ORDER BY day;

-- Session depth, last 30 days: how many sessions see 1, 2, 3… forecasts
-- (spot or buoy views). Mostly-1 means people land, read, and leave.
WITH ev AS (
  SELECT visitor, ts, name,
         CASE WHEN LAG(ts) OVER w IS NULL OR ts > datetime(LAG(ts) OVER w, '+30 minutes') THEN 1 ELSE 0 END AS starts
  FROM events
  WHERE visitor <> 'server' AND ts >= datetime('now', '-30 days')
  WINDOW w AS (PARTITION BY visitor ORDER BY ts)
), numbered AS (
  SELECT visitor, name, SUM(starts) OVER (PARTITION BY visitor ORDER BY ts) AS session
  FROM ev
), per_session AS (
  SELECT visitor, session, SUM(name IN ('spot_view', 'buoy_view')) AS forecasts
  FROM numbered GROUP BY visitor, session
)
SELECT MIN(forecasts, 5) AS forecasts_viewed, -- 5 means 5 or more
       COUNT(*) AS sessions
FROM per_session
GROUP BY MIN(forecasts, 5) ORDER BY forecasts_viewed;

-- Favorites funnel, last 30 days: visitor-days reaching each step.
SELECT
  COUNT(DISTINCT CASE WHEN name IN ('spot_view', 'buoy_view') THEN visitor END) AS viewed_forecast,
  COUNT(DISTINCT CASE WHEN name = 'favorite_click'  THEN visitor END) AS clicked_favorite,
  COUNT(DISTINCT CASE WHEN name = 'signin_start'    THEN visitor END) AS started_signin,
  COUNT(DISTINCT CASE WHEN name = 'signin_complete' THEN visitor END) AS completed_signin,
  COUNT(DISTINCT CASE WHEN name = 'favorite_saved'  THEN visitor END) AS saved_favorite
FROM events
WHERE ts >= datetime('now', '-30 days');

-- Favorite clicks by signed-out visitors who saved nothing that day:
-- the people the sign-in wall loses.
SELECT COUNT(DISTINCT c.visitor) AS lost_at_signin
FROM events c
WHERE c.name = 'favorite_click' AND c.signed_in = 0
  AND c.ts >= datetime('now', '-30 days')
  AND NOT EXISTS (SELECT 1 FROM events s
                  WHERE s.visitor = c.visitor AND s.name = 'favorite_saved'
                    AND date(s.ts) = date(c.ts));

-- Share of in-app activity from signed-in browsers, by week: a rough
-- stand-in for returning, committed users, since anonymous visitors are not
-- linkable across days. Limited to events sent after Firebase has loaded
-- (the map/favorites app and favorite clicks); on standalone pages the
-- beacon fires first, so signed_in there is always 0.
SELECT strftime('%Y-W%W', ts) AS week,
       ROUND(100.0 * AVG(signed_in), 1) AS signed_in_pct,
       COUNT(*) AS events
FROM events
WHERE (name = 'favorite_click'
       OR (name IN ('spot_view', 'buoy_view') AND json_extract(props, '$.source') IN ('map', 'favorites')))
  AND ts >= datetime('now', '-56 days')
GROUP BY week ORDER BY week;

-- Top zero-result searches, last 30 days: spots or places people expect
-- and cannot find.
SELECT json_extract(props, '$.q') AS query,
       COUNT(*) AS searches,
       COUNT(DISTINCT visitor) AS visitors
FROM events
WHERE name = 'search' AND json_extract(props, '$.results') = 0
  AND ts >= datetime('now', '-30 days')
GROUP BY query ORDER BY searches DESC LIMIT 50;

-- Where visitors come from (external referrer host, or 'embed' for clicks
-- out of our widgets), last 30 days. Direct visits are partly returning
-- users (bookmarks, home-screen installs), so watch that row over time too.
SELECT COALESCE(json_extract(props, '$.ref'), '(direct/none)') AS source,
       COUNT(DISTINCT visitor) AS visitor_days
FROM events
WHERE name = 'page_view' AND ts >= datetime('now', '-30 days')
GROUP BY source ORDER BY visitor_days DESC LIMIT 30;

-- Sites embedding our widgets (server-side; undercounts cached loads).
SELECT json_extract(props, '$.host') AS host,
       COUNT(*) AS loads,
       COUNT(DISTINCT json_extract(props, '$.spot')) AS spots
FROM events
WHERE name = 'embed_view' AND ts >= datetime('now', '-30 days')
GROUP BY host ORDER BY loads DESC;

-- Sharing and embedding actions, last 30 days.
SELECT name, json_extract(props, '$.via') AS via, COUNT(*) AS n
FROM events
WHERE name IN ('share_click', 'embed_copy') AND ts >= datetime('now', '-30 days')
GROUP BY name, via ORDER BY n DESC;

-- Model and unit switches, last 30 days.
SELECT name, json_extract(props, '$.to') AS switched_to, COUNT(DISTINCT visitor) AS visitor_days
FROM events
WHERE name IN ('model_switch', 'unit_switch') AND ts >= datetime('now', '-30 days')
GROUP BY name, switched_to ORDER BY name, visitor_days DESC;

-- Most viewed spots, last 7 days.
SELECT json_extract(props, '$.spot') AS spot, COUNT(DISTINCT visitor) AS visitor_days
FROM events
WHERE name = 'spot_view' AND ts >= datetime('now', '-7 days')
GROUP BY spot ORDER BY visitor_days DESC LIMIT 25;
