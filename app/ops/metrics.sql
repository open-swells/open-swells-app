-- Starter queries for the first-party analytics database (analytics.db,
-- separate from main.db; see server/analytics.go and web/static/events.js).
--
--   sqlite3 -readonly -header -column /var/lib/open-swells/analytics.db < ops/metrics.sql
--
-- or paste one query at a time. Timestamps are UTC.
--
-- `session` is a random id the server assigns to one browsing session (it
-- ends after 30 idle minutes, at UTC midnight, or on app restart). It says
-- nothing about who the visitor is, and sessions cannot be joined to each
-- other, so nothing here counts people or returning visitors: everything is
-- per session. Server-side events (such as embed_view) use session =
-- 'server'. Browsers sending Do Not Track or Global Privacy Control are not
-- counted. signed_in is only meaningful on events sent after Firebase has
-- loaded (see the signed-in query below).

-- Daily sessions and page views, last 14 days.
SELECT date(ts) AS day,
       COUNT(DISTINCT session) AS sessions,
       SUM(name = 'page_view') AS page_views,
       ROUND(1.0 * SUM(name = 'page_view') / COUNT(DISTINCT session), 2) AS pages_per_session
FROM events
WHERE session <> 'server' AND ts >= datetime('now', '-14 days')
GROUP BY day ORDER BY day;

-- Session depth, last 30 days: how many sessions see 1, 2, 3… forecasts
-- (spot or buoy views). Mostly-1 means people land, read, and leave.
SELECT MIN(forecasts, 5) AS forecasts_viewed, -- 5 means 5 or more
       COUNT(*) AS sessions
FROM (
  SELECT session, SUM(name IN ('spot_view', 'buoy_view')) AS forecasts
  FROM events
  WHERE session <> 'server' AND ts >= datetime('now', '-30 days')
  GROUP BY session
)
GROUP BY MIN(forecasts, 5) ORDER BY forecasts_viewed;

-- Favorites funnel, last 30 days: sessions reaching each step. Signed-out
-- visitors save to their device, so sign-in is no longer required to save.
SELECT
  COUNT(DISTINCT CASE WHEN name IN ('spot_view', 'buoy_view') THEN session END) AS viewed_forecast,
  COUNT(DISTINCT CASE WHEN name = 'favorite_click'  THEN session END) AS clicked_favorite,
  COUNT(DISTINCT CASE WHEN name = 'favorite_saved'  THEN session END) AS saved_favorite,
  COUNT(DISTINCT CASE WHEN name = 'favorite_saved' AND json_extract(props, '$.guest') = 1 THEN session END) AS saved_as_guest,
  COUNT(DISTINCT CASE WHEN name = 'signin_start'    THEN session END) AS started_signin,
  COUNT(DISTINCT CASE WHEN name = 'signin_complete' THEN session END) AS completed_signin
FROM events
WHERE ts >= datetime('now', '-30 days');

-- Install funnel, last 30 days: prompt shown -> browser dialog answered ->
-- installed, and page views launched from the installed app (the closest
-- thing to a returning-user count this data has).
SELECT
  SUM(name = 'pwa_prompt') AS prompts_shown,
  SUM(name = 'pwa_choice' AND json_extract(props, '$.outcome') = 'accepted') AS accepted,
  SUM(name = 'pwa_install') AS installs,
  COUNT(DISTINCT CASE WHEN name = 'page_view' AND json_extract(props, '$.installed') = 1 THEN session END) AS sessions_from_app
FROM events
WHERE ts >= datetime('now', '-30 days');

-- Sessions launched from the installed app, by week: should rise if the
-- PWA is working as a retention channel.
SELECT strftime('%Y-W%W', ts) AS week,
       COUNT(DISTINCT session) AS sessions_from_app
FROM events
WHERE name = 'page_view' AND json_extract(props, '$.installed') = 1
  AND ts >= datetime('now', '-56 days')
GROUP BY week ORDER BY week;

-- Share of in-app activity from signed-in browsers, by week. Limited to
-- events sent after Firebase has loaded (the map/favorites app and favorite
-- clicks); on standalone pages the beacon fires first, so signed_in there
-- is always 0.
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
       COUNT(DISTINCT session) AS sessions
FROM events
WHERE name = 'search' AND json_extract(props, '$.results') = 0
  AND ts >= datetime('now', '-30 days')
GROUP BY query ORDER BY searches DESC LIMIT 50;

-- Where sessions come from (external referrer host, or 'embed' for clicks
-- out of our widgets), last 30 days.
SELECT COALESCE(json_extract(props, '$.ref'), '(direct/none)') AS source,
       COUNT(DISTINCT session) AS sessions
FROM events
WHERE name = 'page_view' AND ts >= datetime('now', '-30 days')
GROUP BY source ORDER BY sessions DESC LIMIT 30;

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
SELECT name, json_extract(props, '$.to') AS switched_to, COUNT(DISTINCT session) AS sessions
FROM events
WHERE name IN ('model_switch', 'unit_switch') AND ts >= datetime('now', '-30 days')
GROUP BY name, switched_to ORDER BY name, sessions DESC;

-- Most viewed spots, last 7 days.
SELECT json_extract(props, '$.spot') AS spot, COUNT(DISTINCT session) AS sessions
FROM events
WHERE name = 'spot_view' AND ts >= datetime('now', '-7 days')
GROUP BY spot ORDER BY sessions DESC LIMIT 25;
