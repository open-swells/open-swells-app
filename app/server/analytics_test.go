package main

import (
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

const testBrowserUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"

// withTestAnalytics installs a recorder on a fresh analytics.db for one test
// and returns a function that flushes it and reopens the file for reading.
func withTestAnalytics(t *testing.T) (flush func() *sql.DB) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "analytics.db")
	db, err := openAnalyticsDB(path)
	if err != nil {
		t.Fatalf("openAnalyticsDB: %v", err)
	}
	prev := analytics
	analytics = NewAnalyticsRecorder(db, 0)
	go analytics.Run(context.Background())
	t.Cleanup(func() {
		analytics.Close()
		analytics = prev
	})
	return func() *sql.DB {
		analytics.Close()
		rdb, err := openAnalyticsDB(path)
		if err != nil {
			t.Fatalf("reopen analytics db: %v", err)
		}
		t.Cleanup(func() { rdb.Close() })
		return rdb
	}
}

func postEvent(t *testing.T, router *gin.Engine, body, ua, origin string) int {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/e", strings.NewReader(body))
	req.Header.Set("Content-Type", "text/plain;charset=UTF-8")
	if ua != "" {
		req.Header.Set("User-Agent", ua)
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec.Code
}

func eventsRouter() *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.POST("/api/e", analyticsEventHandler("openswells.com"))
	return r
}

func TestAnalyticsDBIsSeparateAndMigrates(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "analytics.db")
	db, err := openAnalyticsDB(path)
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	// Reopening an up-to-date database is a no-op.
	db, err = openAnalyticsDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var version int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 1 {
		t.Fatalf("user_version = %d, %v; want 1", version, err)
	}
	// None of the user tables exist here.
	var n int
	db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name IN ('users','user_spots','user_buoys')`).Scan(&n)
	if n != 0 {
		t.Fatalf("analytics.db contains %d user tables", n)
	}
}

func TestAnalyticsHandlerRecordsSanitizedEvent(t *testing.T) {
	flush := withTestAnalytics(t)
	r := eventsRouter()
	body := `{"name":"search","signed_in":true,
		"path":"/surf-spots/rincon?token=secret#x",
		"props":{"source":"landing","q":"  Ríncon\u0007 ","results":0,"ok":true,"Bad-Key":"x","nested":{"a":1}}}`
	if code := postEvent(t, r, body, testBrowserUA, "https://openswells.com"); code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", code)
	}
	db := flush()
	var name, visitor, path, props string
	var signedIn int
	if err := db.QueryRow(`SELECT name, visitor, signed_in, path, props FROM events`).Scan(&name, &visitor, &signedIn, &path, &props); err != nil {
		t.Fatal(err)
	}
	if len(visitor) != 16 {
		t.Fatalf("visitor = %q, want a 16-hex-char hash", visitor)
	}
	if name != "search" || signedIn != 1 || path != "/surf-spots/rincon" {
		t.Fatalf("got name=%q signed_in=%d path=%q", name, signedIn, path)
	}
	if props != `{"ok":true,"q":"Ríncon","results":0,"source":"landing"}` {
		t.Fatalf("props = %s", props)
	}
}

func TestAnalyticsHandlerDropsInvalidEvents(t *testing.T) {
	flush := withTestAnalytics(t)
	r := eventsRouter()
	good := `{"name":"page_view","path":"/"}`
	cases := []struct {
		name, body, ua, origin string
	}{
		{"unknown event", `{"name":"made_up"}`, testBrowserUA, ""},
		{"server-only event", `{"name":"embed_view"}`, testBrowserUA, ""},
		{"bot", good, "Googlebot/2.1 (+http://www.google.com/bot.html)", ""},
		{"no user agent", good, "", ""},
		{"foreign origin", good, testBrowserUA, "https://evil.example"},
		{"opaque origin", good, testBrowserUA, "null"},
		{"not json", `name=page_view`, testBrowserUA, ""},
		{"too large", `{"name":"page_view","props":{"q":"` + strings.Repeat("a", analyticsMaxBody) + `"}}`, testBrowserUA, ""},
	}
	for _, tc := range cases {
		if code := postEvent(t, r, tc.body, tc.ua, tc.origin); code != http.StatusNoContent {
			t.Errorf("%s: status = %d, want 204", tc.name, code)
		}
	}
	db := flush()
	var n int
	db.QueryRow(`SELECT COUNT(*) FROM events`).Scan(&n)
	if n != 0 {
		t.Fatalf("recorded %d invalid events", n)
	}
}

func TestAnalyticsHandlerWhenDisabled(t *testing.T) {
	prev := analytics
	analytics = nil
	defer func() { analytics = prev }()
	if code := postEvent(t, eventsRouter(), `{"name":"page_view"}`, testBrowserUA, ""); code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", code)
	}
}

func TestAnalyticsPropsAreCapped(t *testing.T) {
	in := map[string]interface{}{}
	for _, k := range []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "j"} {
		in[k] = strings.Repeat("é", 300)
	}
	out := sanitizeAnalyticsProps(in)
	if len(out) != analyticsMaxProps {
		t.Fatalf("kept %d props, want %d", len(out), analyticsMaxProps)
	}
	for k, v := range out {
		if n := len([]rune(v.(string))); n != analyticsMaxPropLen {
			t.Fatalf("prop %s has %d runes", k, n)
		}
	}
}

func TestEmbedViewRecordsHostSite(t *testing.T) {
	flush := withTestAnalytics(t)
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/embed/spot/:slug", func(c *gin.Context) {
		recordEmbedView(c, c.Param("slug"), "openswells.com")
		c.Status(http.StatusOK)
	})
	for _, ref := range []string{"https://SurfShop.example/forecast", "https://openswells.com/developers", ""} {
		req := httptest.NewRequest(http.MethodGet, "/embed/spot/rincon", nil)
		req.Header.Set("User-Agent", testBrowserUA)
		if ref != "" {
			req.Header.Set("Referer", ref)
		}
		r.ServeHTTP(httptest.NewRecorder(), req)
	}
	db := flush()
	rows, err := db.Query(`SELECT visitor, props FROM events WHERE name = 'embed_view'`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var visitor, props string
		rows.Scan(&visitor, &props)
		if visitor != analyticsServerVisitor {
			t.Errorf("visitor = %q", visitor)
		}
		got = append(got, props)
	}
	if len(got) != 1 || got[0] != `{"host":"surfshop.example","spot":"rincon"}` {
		t.Fatalf("embed_view props = %v; want only the external host", got)
	}
}

func TestAnalyticsPruneAndClosedRecorder(t *testing.T) {
	db, err := openAnalyticsDB(filepath.Join(t.TempDir(), "analytics.db"))
	if err != nil {
		t.Fatal(err)
	}
	rec := NewAnalyticsRecorder(db, 30)
	old := analyticsEvent{TS: time.Now().AddDate(0, 0, -31), Name: "page_view", Visitor: "abcdefgh", Props: "{}"}
	fresh := analyticsEvent{TS: time.Now(), Name: "page_view", Visitor: "abcdefgh", Props: "{}"}
	if err := rec.write([]analyticsEvent{old, fresh}); err != nil {
		t.Fatal(err)
	}
	rec.prune()
	var n int
	db.QueryRow(`SELECT COUNT(*) FROM events`).Scan(&n)
	if n != 1 {
		t.Fatalf("after prune %d events, want 1", n)
	}
	go rec.Run(context.Background())
	rec.Close()
	rec.Close() // idempotent
	if rec.Record(fresh) {
		t.Fatal("Record after Close should drop, not panic or queue")
	}
}

func TestVisitorKeysRotateDaily(t *testing.T) {
	v := &visitorKeys{}
	day1 := time.Date(2026, 12, 9, 1, 0, 0, 0, time.UTC)
	a := v.key("203.0.113.7", testBrowserUA, day1)
	if b := v.key("203.0.113.7", testBrowserUA, day1.Add(20*time.Hour)); a != b {
		t.Fatal("same browser, same UTC day: keys differ")
	}
	if c := v.key("203.0.113.8", testBrowserUA, day1); c == a {
		t.Fatal("different IP produced the same key")
	}
	if d := v.key("203.0.113.7", testBrowserUA, day1.Add(24*time.Hour)); d == a {
		t.Fatal("key did not change on the next UTC day")
	}
	// A fresh process (new salt) cannot reproduce an earlier key.
	if e := (&visitorKeys{}).key("203.0.113.7", testBrowserUA, day1); e == a {
		t.Fatal("key is reproducible without the in-memory salt")
	}
	if strings.Contains(a, "203.0.113.7") || len(a) != 16 {
		t.Fatalf("unexpected key %q", a)
	}
}

func TestAnalyticsOriginFallbackAndRedaction(t *testing.T) {
	flush := withTestAnalytics(t)
	r := eventsRouter()
	send := func(body string, headers map[string]string) {
		req := httptest.NewRequest(http.MethodPost, "/api/e", strings.NewReader(body))
		req.Header.Set("User-Agent", testBrowserUA)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		r.ServeHTTP(httptest.NewRecorder(), req)
	}
	search := func(q string) string {
		return `{"name":"search","path":"/","props":{"source":"nav","q":"` + q + `","results":0}}`
	}
	send(search("no headers"), nil)                                                          // dropped
	send(search("foreign referer"), map[string]string{"Referer": "https://evil.example/"})   // dropped
	send(search("fetch site"), map[string]string{"Sec-Fetch-Site": "same-origin"})           // kept
	send(search("our referer"), map[string]string{"Referer": "https://openswells.com/map"})  // kept
	send(search("me@example.com"), map[string]string{"Origin": "https://openswells.com"})    // kept, redacted
	send(search("+1 (805) 555-0100"), map[string]string{"Origin": "https://openswells.com"}) // kept, redacted
	send(search("rincon 2"), map[string]string{"Origin": "https://openswells.com"})          // kept as is
	db := flush()
	rows, err := db.Query(`SELECT json_extract(props, '$.q') FROM events ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var q string
		rows.Scan(&q)
		got = append(got, q)
	}
	want := []string{"fetch site", "our referer", "[redacted]", "[redacted]", "rincon 2"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("queries = %q, want %q", got, want)
	}
}

func TestVisitorKeysNeverRotateBackward(t *testing.T) {
	v := &visitorKeys{}
	midnight := time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)
	after := v.key("203.0.113.7", testBrowserUA, midnight.Add(time.Millisecond))
	v.key("203.0.113.9", testBrowserUA, midnight.Add(-time.Millisecond)) // straggler from the day before
	if again := v.key("203.0.113.7", testBrowserUA, midnight.Add(time.Minute)); again != after {
		t.Fatal("a late event from the previous day rotated the salt backward")
	}
}
