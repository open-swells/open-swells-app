package main

// First-party product analytics: a handful of named events (searches,
// favorites, sign-ins, shares, embeds) that browsers beacon to POST /api/e.
//
// Events live in their own SQLite file (analytics.db), never in main.db, so
// the user database stays small and holds only what the app needs, and the
// analytics file can be copied off the box, queried, or deleted without
// touching accounts or favorites. See ops/metrics.sql for queries.
//
// No consent banner is needed anywhere because nothing is stored on, or read
// from, the visitor's device for analytics: no cookies, no localStorage, no
// ids of any kind in the browser. Instead the server derives a visitor key
// from a hash of IP address + user agent + a random salt that lives only in
// memory and is replaced every UTC day (the approach Plausible and Fathom
// use). IP addresses and user agents are never written down, and once the
// day's salt is gone the keys cannot be linked back to anyone or to the
// next day's keys. The trade-off: a "visitor" is one browser for one day, so
// sessions and same-day funnels work but returning visitors across days are
// not countable.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
)

// analytics is the process-wide recorder; nil when analytics is disabled
// (ANALYTICS_DB_PATH=off), in which case events are accepted and dropped.
var analytics *AnalyticsRecorder

// analyticsEventNames is the allowlist of event names. A name not listed here
// is dropped, so a typo or a hostile client cannot invent new event types.
var analyticsEventNames = map[string]bool{
	"page_view":       true, // any page load; props.ref = external referrer host or "embed"
	"spot_view":       true, // a spot forecast shown (spot page or map detail)
	"buoy_view":       true, // a buoy forecast shown
	"search":          true, // props: source, q, results
	"favorite_click":  true, // star pressed; props: kind, id, signed_in state at click
	"favorite_saved":  true, // favorite actually stored
	"signin_start":    true,
	"signin_complete": true,
	"share_click":     true,
	"embed_copy":      true, // embed code copied (spot page or /developers)
	"embed_view":      true, // server-side: an embed loaded on another site; props.host
	"model_switch":    true, // props.to
	"unit_switch":     true, // props.to
	"pwa_install":     true,
}

const (
	analyticsMaxBody       = 2048
	analyticsMaxProps      = 8
	analyticsMaxPropLen    = 100
	analyticsMaxPathLen    = 200
	analyticsQueueSize     = 2048
	analyticsBatchSize     = 200
	analyticsFlushEvery    = 2 * time.Second
	analyticsPruneEvery    = 24 * time.Hour
	analyticsServerVisitor = "server" // visitor for events recorded server-side
	analyticsTimeFormat    = "2006-01-02 15:04:05"
	defaultRetentionDays   = 400
)

var (
	analyticsPropKeyPattern = regexp.MustCompile(`^[a-z_]{1,32}$`)
	// Search text that looks like an email address or phone number is
	// replaced before storage; nobody searches for a surf spot that way.
	analyticsLooksPersonal = regexp.MustCompile(`@|\d[\d\s().-]{5,}\d`)
	// Crawlers, link unfurlers and scripted clients. Real browsers that run
	// events.js essentially never match.
	analyticsBotPattern = regexp.MustCompile(`(?i)bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|curl|wget|python|go-http|java/|httpclient`)
)

type analyticsEvent struct {
	TS       time.Time
	Name     string
	Visitor  string // daily-salted hash; see analyticsVisitorKeys
	SignedIn bool
	Path     string
	Props    string // JSON object
}

// openAnalyticsDB opens (creating if needed) the analytics database and
// applies its migrations. It is versioned with PRAGMA user_version exactly
// like main.db, but the two files share nothing.
func openAnalyticsDB(path string) (*sql.DB, error) {
	dsn := fmt.Sprintf("file:%s?_journal_mode=WAL&_busy_timeout=5000&_synchronous=NORMAL", path)
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil, err
	}
	// One connection: the recorder is the only writer and queries are ad hoc.
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	migrations := [][]string{
		{ // version 0 -> 1
			// ts is UTC 'YYYY-MM-DD HH:MM:SS', the same shape as SQLite's
			// datetime('now'), so date functions and string comparisons work.
			`CREATE TABLE IF NOT EXISTS events (
				id        INTEGER PRIMARY KEY,
				ts        TEXT    NOT NULL,
				name      TEXT    NOT NULL,
				visitor   TEXT    NOT NULL, -- daily-salted hash, not stable across days
				signed_in INTEGER NOT NULL DEFAULT 0 CHECK (signed_in IN (0, 1)),
				path      TEXT    NOT NULL DEFAULT '',
				props     TEXT    NOT NULL DEFAULT '{}'
			)`,
			`CREATE INDEX IF NOT EXISTS events_name_ts ON events (name, ts)`,
			`CREATE INDEX IF NOT EXISTS events_visitor_ts ON events (visitor, ts)`,
			`CREATE INDEX IF NOT EXISTS events_ts ON events (ts)`,
		},
	}
	var version int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		db.Close()
		return nil, err
	}
	if version > len(migrations) {
		db.Close()
		return nil, fmt.Errorf("analytics schema version %d is newer than this binary understands (%d)", version, len(migrations))
	}
	for v := version; v < len(migrations); v++ {
		for _, m := range migrations[v] {
			if _, err := db.Exec(m); err != nil {
				db.Close()
				return nil, fmt.Errorf("migrate analytics schema to version %d: %w", v+1, err)
			}
		}
		if _, err := db.Exec(fmt.Sprintf(`PRAGMA user_version = %d`, v+1)); err != nil {
			db.Close()
			return nil, err
		}
	}
	return db, nil
}

// AnalyticsRecorder buffers events in memory and writes them in batches from
// a single goroutine, so a beacon never waits on disk. When the queue is full
// events are dropped (and counted) rather than slowing requests down.
type AnalyticsRecorder struct {
	db            *sql.DB
	queue         chan analyticsEvent
	retentionDays int
	dropped       atomic.Int64
	mu            sync.RWMutex // guards closed against sends on a closed queue
	closed        bool
	dbClose       sync.Once
	done          chan struct{}
}

func NewAnalyticsRecorder(db *sql.DB, retentionDays int) *AnalyticsRecorder {
	if retentionDays <= 0 {
		retentionDays = defaultRetentionDays
	}
	return &AnalyticsRecorder{
		db:            db,
		queue:         make(chan analyticsEvent, analyticsQueueSize),
		retentionDays: retentionDays,
		done:          make(chan struct{}),
	}
}

// Record queues an event without blocking. It reports false when dropped.
func (r *AnalyticsRecorder) Record(ev analyticsEvent) bool {
	if r == nil {
		return false
	}
	if ev.TS.IsZero() {
		ev.TS = time.Now()
	}
	if ev.Props == "" {
		ev.Props = "{}"
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	if r.closed {
		return false
	}
	select {
	case r.queue <- ev:
		return true
	default:
		r.dropped.Add(1)
		return false
	}
}

// Run writes queued events until ctx is cancelled or Close is called, then
// flushes whatever is left. It also prunes events past the retention window.
func (r *AnalyticsRecorder) Run(ctx context.Context) {
	defer close(r.done)
	ticker := time.NewTicker(analyticsFlushEvery)
	defer ticker.Stop()
	r.prune()
	lastPrune := time.Now()
	batch := make([]analyticsEvent, 0, analyticsBatchSize)
	flush := func() {
		if len(batch) == 0 {
			return
		}
		if err := r.write(batch); err != nil {
			log.Printf("analytics: dropping %d events: %v", len(batch), err)
		}
		batch = batch[:0]
	}
	for {
		select {
		case ev, ok := <-r.queue:
			if !ok {
				flush()
				return
			}
			batch = append(batch, ev)
			if len(batch) >= analyticsBatchSize {
				flush()
			}
		case <-ticker.C:
			flush()
			if n := r.dropped.Swap(0); n > 0 {
				log.Printf("analytics: queue full, dropped %d events", n)
			}
			if time.Since(lastPrune) >= analyticsPruneEvery {
				r.prune()
				lastPrune = time.Now()
			}
		case <-ctx.Done():
			// Drain what is already queued, then stop.
			for {
				select {
				case ev, ok := <-r.queue:
					if !ok {
						flush()
						return
					}
					batch = append(batch, ev)
				default:
					flush()
					return
				}
			}
		}
	}
}

// Close stops accepting events, waits for the writer to flush, and closes
// the database. Safe to call more than once.
func (r *AnalyticsRecorder) Close() {
	if r == nil {
		return
	}
	r.mu.Lock()
	if !r.closed {
		r.closed = true
		close(r.queue)
	}
	r.mu.Unlock()
	<-r.done
	r.dbClose.Do(func() { r.db.Close() })
}

func (r *AnalyticsRecorder) write(batch []analyticsEvent) error {
	tx, err := r.db.Begin()
	if err != nil {
		return err
	}
	stmt, err := tx.Prepare(`INSERT INTO events (ts, name, visitor, signed_in, path, props) VALUES (?, ?, ?, ?, ?, ?)`)
	if err != nil {
		tx.Rollback()
		return err
	}
	defer stmt.Close()
	for _, ev := range batch {
		signedIn := 0
		if ev.SignedIn {
			signedIn = 1
		}
		if _, err := stmt.Exec(ev.TS.UTC().Format(analyticsTimeFormat), ev.Name, ev.Visitor, signedIn, ev.Path, ev.Props); err != nil {
			tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

func (r *AnalyticsRecorder) prune() {
	cutoff := time.Now().UTC().AddDate(0, 0, -r.retentionDays).Format(analyticsTimeFormat)
	if _, err := r.db.Exec(`DELETE FROM events WHERE ts < ?`, cutoff); err != nil {
		log.Printf("analytics: prune failed: %v", err)
	}
}

// analyticsPayload is what events.js sends.
type analyticsPayload struct {
	Name     string                 `json:"name"`
	SignedIn bool                   `json:"signed_in"`
	Path     string                 `json:"path"`
	Props    map[string]interface{} `json:"props"`
}

// analyticsEventHandler serves POST /api/e. It always answers 204 so a
// beacon never surfaces an error in the console; invalid events are dropped.
// siteHost is the canonical host (openswells.com) used to reject beacons
// posted from other origins.
func analyticsEventHandler(siteHost string) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		defer c.Status(http.StatusNoContent)
		if analytics == nil {
			return
		}
		ua := c.GetHeader("User-Agent")
		if ua == "" || analyticsBotPattern.MatchString(ua) {
			return
		}
		if !analyticsFromOurPages(c, siteHost) {
			return
		}
		body, err := io.ReadAll(io.LimitReader(c.Request.Body, analyticsMaxBody+1))
		if err != nil || len(body) > analyticsMaxBody {
			return
		}
		var p analyticsPayload
		if err := json.Unmarshal(body, &p); err != nil {
			return
		}
		ev, ok := sanitizeAnalyticsPayload(p)
		if !ok {
			return
		}
		ev.Visitor = analyticsVisitorKeys.key(c.ClientIP(), ua, ev.TS)
		analytics.Record(ev)
	}
}

// siteHost is the host part of the canonical site URL ("openswells.com").
func siteHost(siteURL string) string {
	u, err := url.Parse(siteURL)
	if err != nil {
		return ""
	}
	return u.Host
}

// analyticsFromOurPages rejects beacons not sent by our own pages. Browsers
// send Origin on POST; when it is missing, Sec-Fetch-Site or the Referer
// must show the request came from this site. Headers can be forged by a
// script, so this filters casual junk, and the rate limit bounds the rest.
func analyticsFromOurPages(c *gin.Context, siteHost string) bool {
	if origin := c.GetHeader("Origin"); origin != "" {
		return analyticsHostMatches(origin, siteHost, c.Request.Host)
	}
	if c.GetHeader("Sec-Fetch-Site") == "same-origin" {
		return true
	}
	if ref := c.GetHeader("Referer"); ref != "" {
		return analyticsHostMatches(ref, siteHost, c.Request.Host)
	}
	return false
}

func analyticsHostMatches(rawURL, siteHost, requestHost string) bool {
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		return false
	}
	return strings.EqualFold(u.Host, siteHost) || strings.EqualFold(u.Host, requestHost)
}

func sanitizeAnalyticsPayload(p analyticsPayload) (analyticsEvent, bool) {
	if !analyticsEventNames[p.Name] || p.Name == "embed_view" {
		return analyticsEvent{}, false // embed_view is server-side only
	}
	props := sanitizeAnalyticsProps(p.Props)
	if q, ok := props["q"].(string); ok && analyticsLooksPersonal.MatchString(q) {
		props["q"] = "[redacted]"
	}
	raw, err := json.Marshal(props)
	if err != nil {
		return analyticsEvent{}, false
	}
	return analyticsEvent{
		TS:       time.Now(),
		Name:     p.Name,
		SignedIn: p.SignedIn,
		Path:     sanitizeAnalyticsPath(p.Path),
		Props:    string(raw),
	}, true
}

// sanitizeAnalyticsPath keeps only the path (no query or fragment, which can
// carry tokens) and caps its length.
func sanitizeAnalyticsPath(path string) string {
	if i := strings.IndexAny(path, "?#"); i >= 0 {
		path = path[:i]
	}
	if !strings.HasPrefix(path, "/") {
		return ""
	}
	return truncateRunes(stripControl(path), analyticsMaxPathLen)
}

// sanitizeAnalyticsProps keeps at most analyticsMaxProps flat values with
// simple lowercase keys: short strings, finite numbers and booleans.
func sanitizeAnalyticsProps(in map[string]interface{}) map[string]interface{} {
	out := make(map[string]interface{}, len(in))
	for k, v := range in {
		if len(out) >= analyticsMaxProps {
			break
		}
		if !analyticsPropKeyPattern.MatchString(k) {
			continue
		}
		switch val := v.(type) {
		case string:
			out[k] = truncateRunes(stripControl(strings.TrimSpace(val)), analyticsMaxPropLen)
		case float64:
			out[k] = val // encoding/json never yields NaN/Inf
		case bool:
			out[k] = val
		}
	}
	return out
}

func stripControl(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
}

func truncateRunes(s string, max int) string {
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	return string([]rune(s)[:max])
}

// recordEmbedView logs an embed loaded on another site, keyed by the host
// page's domain. Embeds are publicly cacheable, so this undercounts views
// served from a CDN or browser cache; it is for "which sites embed us", not
// exact traffic.
func recordEmbedView(c *gin.Context, spotID, siteHost string) {
	if analytics == nil {
		return
	}
	ref := c.GetHeader("Referer")
	ua := c.GetHeader("User-Agent")
	if ref == "" || ua == "" || analyticsBotPattern.MatchString(ua) ||
		c.GetHeader("DNT") == "1" || c.GetHeader("Sec-GPC") == "1" {
		return
	}
	u, err := url.Parse(ref)
	if err != nil || u.Host == "" || strings.EqualFold(u.Host, siteHost) || strings.EqualFold(u.Host, c.Request.Host) {
		return
	}
	props, _ := json.Marshal(map[string]string{"host": truncateRunes(strings.ToLower(u.Host), analyticsMaxPropLen), "spot": spotID})
	analytics.Record(analyticsEvent{
		Name:    "embed_view",
		Visitor: analyticsServerVisitor,
		Path:    "/embed/spot/" + spotID,
		Props:   string(props),
	})
}

// analyticsVisitorKeys turns (IP, user agent) into the day's visitor key.
var analyticsVisitorKeys = &visitorKeys{}

// visitorKeys hashes request fingerprints with a random salt that exists only
// in this process's memory and is replaced at each UTC day boundary (and on
// restart). The salt is never logged or persisted, so yesterday's keys cannot
// be recomputed or joined to today's.
type visitorKeys struct {
	mu   sync.Mutex
	day  string
	salt [32]byte
}

func (v *visitorKeys) key(ip, userAgent string, now time.Time) string {
	day := now.UTC().Format("2006-01-02")
	v.mu.Lock()
	// Only move forward: a request timestamped just before midnight that
	// arrives after rotation reuses the new salt instead of rotating back.
	if day > v.day {
		if _, err := rand.Read(v.salt[:]); err != nil {
			// crypto/rand does not fail on supported platforms; never fall
			// back to a predictable salt.
			v.mu.Unlock()
			return "unknown"
		}
		v.day = day
	}
	h := sha256.New()
	h.Write(v.salt[:])
	v.mu.Unlock()
	h.Write([]byte(ip))
	h.Write([]byte{0})
	h.Write([]byte(userAgent))
	return hex.EncodeToString(h.Sum(nil)[:8])
}
