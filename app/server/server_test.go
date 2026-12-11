package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	webstatic "github.com/open-swells/open-swells-app/web/static"
)

const sampleBull = `  Location : 46221      (33.86N 118.63W)
  Model    : spectral resolution for points
  Cycle    : 20260706 06 UTC

| day &|  Hst  n x |    Hs   Tp  dir |    Hs   Tp  dir |    Hs   Tp  dir |
|  hour|  (m)  - - |   (m)  (s) (deg)|   (m)  (s) (deg)|   (m)  (s) (deg)|
|------+-----------+-----------------+-----------------+-----------------+
|  6 06|  1.05  2  |  0.72 13.5 195  |* 0.75  6.3 274  |                 |
|  6 07|  1.04  3  |  0.71 13.4 196  |  0.74  6.4 275  |  0.20 18.1 210  |
|  1 00|  0.90  1  |  0.60 12.0 200  |                 |                 |
`

func TestParseBullFile(t *testing.T) {
	cycle := time.Date(2026, 7, 6, 6, 0, 0, 0, time.UTC)
	rows, err := parseBullFile(sampleBull, cycle)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(rows) != 3 {
		t.Fatalf("expected 3 rows, got %d", len(rows))
	}

	first := rows[0]
	if first.PrimaryWaveHeight != "0.72" || first.PrimaryPeriod != "13.5" || first.PrimaryDegrees != "195" {
		t.Errorf("bad primary swell: %+v", first)
	}
	if first.SecondaryWaveHeight != "0.75" {
		t.Errorf("starred swell group not parsed: %+v", first)
	}
	if !first.Time.Equal(cycle) {
		t.Errorf("expected first row at cycle time, got %v", first.Time)
	}

	second := rows[1]
	if second.TertiaryWaveHeight != "0.20" || second.TertiaryDegrees != "210" {
		t.Errorf("tertiary swell not parsed: %+v", second)
	}

	// Day 1 after cycle day 6 means the forecast rolled into August.
	rollover := rows[2]
	want := time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC)
	if !rollover.Time.Equal(want) {
		t.Errorf("month rollover: expected %v, got %v", want, rollover.Time)
	}
}

func TestParseBullFileEmpty(t *testing.T) {
	cycle := time.Now().UTC()
	if _, err := parseBullFile("", cycle); err == nil {
		t.Error("expected error for empty bulletin")
	}
	if _, err := parseBullFile("<html>404 not found</html>", cycle); err == nil {
		t.Error("expected error for non-bulletin content")
	}
	if _, err := parseBullFile("| day &| Hst |\n|------+-----+\n", cycle); err == nil {
		t.Error("expected error for header-only bulletin")
	}
}

func TestGenerateForecastSummary(t *testing.T) {
	cycle := time.Date(2026, 7, 6, 6, 0, 0, 0, time.UTC)
	rows, err := parseBullFile(sampleBull, cycle)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	summary := generateForecastSummary(ForecastData{Forecast: rows, Date: "2026070606"}, time.UTC)
	if len(summary) != 2 {
		t.Fatalf("expected 2 days in summary, got %d: %+v", len(summary), summary)
	}
	if summary[0].Date != "2026-07-06" || summary[1].Date != "2026-08-01" {
		t.Errorf("summary days wrong: %+v", summary)
	}
	if summary[0].Score <= 0 || summary[0].Score > 100 {
		t.Errorf("summary condition score out of range: %+v", summary[0])
	}
	if summary[0].HeightFt <= 0 || summary[0].DayNum != "6" {
		t.Errorf("summary is missing outlook fields: %+v", summary[0])
	}
}

func TestGenerateForecastSummaryViewerDays(t *testing.T) {
	la, err := time.LoadLocation("America/Los_Angeles")
	if err != nil {
		t.Fatal(err)
	}
	// 06Z–23Z on Jul 6 UTC spans 11pm Jul 5 to 4pm Jul 6 in Los Angeles
	start := time.Date(2026, 7, 6, 6, 0, 0, 0, time.UTC)
	var rows []ForecastRow
	for h := 0; h < 18; h++ {
		rows = append(rows, ForecastRow{Time: start.Add(time.Duration(h) * time.Hour), PrimaryWaveHeight: "1.0"})
	}
	data := ForecastData{Forecast: rows, Date: "2026070606"}
	if got := generateForecastSummary(data, time.UTC); len(got) != 1 || got[0].Date != "2026-07-06" {
		t.Errorf("UTC summary days wrong: %+v", got)
	}
	got := generateForecastSummary(data, la)
	if len(got) != 2 || got[0].Date != "2026-07-05" || got[1].Date != "2026-07-06" {
		t.Errorf("Los Angeles summary days wrong: %+v", got)
	}
}

func TestViewerLocation(t *testing.T) {
	if got := viewerLocation("America/New_York"); got.String() != "America/New_York" {
		t.Errorf("expected America/New_York, got %v", got)
	}
	for _, name := range []string{"", "Not/AZone", "../../etc/passwd"} {
		if got := viewerLocation(name); got != time.UTC {
			t.Errorf("viewerLocation(%q) = %v, want UTC", name, got)
		}
	}
}

func TestRowTime(t *testing.T) {
	cycle := time.Date(2026, 2, 25, 12, 0, 0, 0, time.UTC)
	got := rowTime(cycle, 3, 6)
	want := time.Date(2026, 3, 3, 6, 0, 0, 0, time.UTC)
	if !got.Equal(want) {
		t.Errorf("expected %v, got %v", want, got)
	}
	same := rowTime(cycle, 25, 12)
	if !same.Equal(cycle) {
		t.Errorf("expected cycle time back, got %v", same)
	}
}

func TestNDBCValue(t *testing.T) {
	if got := ndbcValue("MM"); got != "" {
		t.Errorf("MM sentinel = %q, want empty", got)
	}
	if got := ndbcValue("  mm "); got != "" {
		t.Errorf("case-insensitive MM sentinel = %q, want empty", got)
	}
	if got := ndbcValue("12.4"); got != "12.4" {
		t.Errorf("reported measurement changed to %q", got)
	}
}

func TestLoadTemplates(t *testing.T) {
	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))
	for _, name := range []string{"landing.html", "about.html", "app_shell.html", "buoy.html", "report", "forecastsummary", "analytics"} {
		if tmpl.Lookup(name) == nil {
			t.Errorf("template %q not found", name)
		}
	}
	var analytics bytes.Buffer
	if err := tmpl.ExecuteTemplate(&analytics, "analytics", nil); err != nil {
		t.Fatalf("analytics template failed to render: %v", err)
	}
	for _, want := range [][]byte{
		[]byte("https://static.cloudflareinsights.com/beacon.min.js"),
		[]byte(`"token": "656a17dec9fa459ea1aa0e0861f179fb"`),
	} {
		if !bytes.Contains(analytics.Bytes(), want) {
			t.Errorf("analytics template is missing Cloudflare configuration %q", want)
		}
	}
	entry, err := webstatic.FrontendAssets()
	if err != nil {
		t.Fatalf("FrontendAssets() failed: %v", err)
	}
	if !strings.HasPrefix(entry.JS, "/assets/dist/") {
		t.Errorf("unexpected frontend JS entry %q", entry.JS)
	}
	if len(entry.CSS) == 0 {
		t.Error("expected at least one compiled CSS bundle in frontend manifest")
	}
	var appShell bytes.Buffer
	if err := tmpl.ExecuteTemplate(&appShell, "app_shell.html", AppShellPageData{
		SEO:         SEOPage{Title: "Interactive Surf Forecast Map | OpenSwells"},
		JS:          entry.JS,
		CSS:         entry.CSS,
		AuthEnabled: true,
		InitialView: "map",
	}); err != nil {
		t.Fatalf("app_shell template failed to render: %v", err)
	}
	for _, want := range [][]byte{
		[]byte("firebasejs/12.16.0/firebase-auth-compat.js"),
		[]byte(firebaseAuthJSURL),
		[]byte(entry.JS),
		[]byte(entry.CSS[0]),
		[]byte(`id="app"`),
	} {
		if !bytes.Contains(appShell.Bytes(), want) {
			t.Errorf("app_shell page is missing %q", want)
		}
	}
	for _, legacy := range [][]byte{[]byte("firebasejs/9."), []byte("firebasejs/11."), []byte("cdn.tailwindcss.com")} {
		if bytes.Contains(appShell.Bytes(), legacy) {
			t.Errorf("app_shell page still contains legacy dependency %q", legacy)
		}
	}
	// No template may compile Tailwind in the browser: the server-rendered
	// pages link the purged stylesheet built from the templates instead.
	templateFiles, err := filepath.Glob(filepath.Join("..", "web", "templates", "*", "*.html"))
	if err != nil || len(templateFiles) == 0 {
		t.Fatalf("no template files found: %v", err)
	}
	for _, file := range templateFiles {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, cdn := range []string{"cdn.tailwindcss.com", "tailwind.config"} {
			if bytes.Contains(raw, []byte(cdn)) {
				t.Errorf("%s still loads the Tailwind Play CDN (%q)", file, cdn)
			}
		}
	}
	var landing bytes.Buffer
	if err := tmpl.ExecuteTemplate(&landing, "landing.html", LandingPageData{SpotCount: 5878, BuoyCount: 178}); err != nil {
		t.Fatalf("landing template failed to render: %v", err)
	}
	if !bytes.Contains(landing.Bytes(), []byte("5,878 surf spots")) {
		t.Error("landing template is missing the formatted spot count")
	}
	var unavailableBuoy bytes.Buffer
	if err := tmpl.ExecuteTemplate(&unavailableBuoy, "buoy.html", BuoyPageData{
		BuoyName: "Test Buoy", SwellReport: SwellReport{StationId: "46268"}, HasForecastError: true,
	}); err != nil {
		t.Fatalf("unavailable buoy template failed to render: %v", err)
	}
	if !bytes.Contains(unavailableBuoy.Bytes(), []byte("Forecast not available")) {
		t.Error("unavailable buoy page is missing its forecast status")
	}
	if bytes.Contains(unavailableBuoy.Bytes(), []byte("let data =")) {
		t.Error("unavailable buoy page unexpectedly initialized the forecast chart")
	}
	var spotPage bytes.Buffer
	if err := tmpl.ExecuteTemplate(&spotPage, "spot.html", SpotPageData{
		SpotName: "Test Spot", TimeZone: "Pacific/Honolulu", HasForecast: true, HasReport: true,
		Report: SpotReport{PrimaryHeight: "3.0", PrimaryPeriod: "12", PrimaryDegrees: "225"},
		ForecastData: ForecastData{Date: "2026072000", Forecast: []ForecastRow{{
			Date: "20 00", Time: time.Date(2026, 7, 20, 0, 0, 0, 0, time.UTC), PrimaryWaveHeight: "0.9",
		}}},
		ForecastSummary: []ForecastSummary{{Condition: "good", WaveHeight: "3.2ft"}},
	}); err != nil {
		t.Fatalf("spot template failed to render: %v", err)
	}
	for _, want := range []string{`window.createForecastClock("Pacific/Honolulu")`, "data-spot-timezone", "Current conditions", "data-current-condition>good", "data-current-height>3.2ft", "--condition-color: #2f9e5c", "stripHoverLine", "stripTooltip", "readoutHTML", "readout-rating"} {
		if !bytes.Contains(spotPage.Bytes(), []byte(want)) {
			t.Errorf("spot condition summary is missing %q", want)
		}
	}
	var spotNowPage bytes.Buffer
	if err := tmpl.ExecuteTemplate(&spotNowPage, "spot.html", SpotPageData{
		SpotName: "El Porto", TimeZone: "America/Los_Angeles", HasForecast: true, HasReport: true,
		Report: SpotReport{
			ValidUnixMs: 1797012000000, Surf: "3–5ft", Rating: "fair", HasNearshore: true, SwellHeight: "3.4",
			PrimaryHeight: "3.6", PrimaryPeriod: "10.1", PrimaryDegrees: "245",
		},
		ForecastData: ForecastData{Date: "2026121112", Forecast: []ForecastRow{{
			Date: "11 18", Time: time.Date(2026, 12, 11, 18, 0, 0, 0, time.UTC), PrimaryWaveHeight: "1.1",
		}}},
		ForecastSummary: []ForecastSummary{{Condition: "poor", WaveHeight: "2–3ft"}},
	}); err != nil {
		t.Fatalf("spot now template failed to render: %v", err)
	}
	for _, want := range []string{`data-valid-ms="1797012000000"`, "data-current-condition>fair", "data-current-height>3–5ft", `title="Primary swell"`} {
		if !bytes.Contains(spotNowPage.Bytes(), []byte(want)) {
			t.Errorf("spot now report is missing %q", want)
		}
	}
	if bytes.Contains(spotNowPage.Bytes(), []byte(`title="Combined seas"`)) {
		t.Error("spot now report still mislabels primary swell as Combined seas")
	}
	if bytes.Contains(spotPage.Bytes(), []byte("Current outlook")) {
		t.Error("spot page still renders the detached current outlook tag")
	}
	if bytes.Contains(spotPage.Bytes(), []byte("seo-forecast-table")) || bytes.Contains(spotPage.Bytes(), []byte("multi-day surf forecast")) {
		t.Error("spot page renders an extra SEO forecast table before the interactive forecast")
	}
	if !bytes.Contains(spotPage.Bytes(), []byte("rotate(${travelBearing(d[degField])})")) ||
		!bytes.Contains(spotPage.Bytes(), []byte("'PrimaryWaveHeight', 'PrimaryDegrees'")) ||
		!bytes.Contains(spotPage.Bytes(), []byte("rotate(${travelBearing(w.d)})")) {
		t.Error("hourly forecast arrows do not convert marine from-directions to travel bearings")
	}
	if bytes.Contains(spotPage.Bytes(), []byte("PrimaryDegrees - 135")) {
		t.Error("hourly forecast still applies the incorrect swell-arrow rotation offset")
	}
	summaryData := ForecastSummaryPage{
		SpotDayQuery: "?day=",
		Buoys: []BuoyWithSummary{{
			Buoy: Buoy{ID: "46221", Name: "Santa Monica Bay", Forecast: ForecastData{Forecast: []ForecastRow{{
				Time: time.Date(2026, 7, 20, 6, 0, 0, 0, time.UTC), PrimaryWaveHeight: "1.25",
			}}}},
			Summary: []ForecastSummary{
				{DateAbv: "Mon 7/20", DayNum: "20", WaveHeight: "3.2ft", HeightFt: 3.2, Condition: "good", Score: 57},
				{DateAbv: "Tue 7/21", DayNum: "21", WaveHeight: "4.1ft", HeightFt: 4.1, Condition: "good", Score: 63},
			},
		}},
		Spots: []SpotFavorite{{
			ID: "el-porto", Name: "El Porto", Region: "Los Angeles",
			Report: SpotReport{
				PrimaryHeight: "3.2", PrimaryPeriod: "13", PrimaryDegrees: "250",
				SecondaryHeight: "1.1", SecondaryPeriod: "8", SecondaryDegrees: "195", HasSecondary: true,
				WindSpeed: "12", WindDir: "270", HasWind: true,
			},
			HasReport: true,
			Forecast: ForecastData{Forecast: []ForecastRow{{
				Time: time.Date(2026, 7, 20, 6, 0, 0, 0, time.UTC), PrimaryWaveHeight: "0.98",
			}}},
			Summary:           []ForecastSummary{{DateAbv: "Mon 7/20", DayNum: "20", WaveHeight: "3.2ft", HeightFt: 3.2, Condition: "fair", Score: 40}},
			CurrentConditions: []ConditionCandle{{Hour: "06", UnixMs: 1753000000000, Score: 40, Condition: "fair"}},
			Outlook:           []OutlookHour{{UnixMs: 1753000000000, HiFt: 3, Surf: "2–3ft", Score: 40, Rating: "fair"}},
		}},
		Detailed: true,
	}
	var detailed bytes.Buffer
	if err := tmpl.ExecuteTemplate(&detailed, "forecastsummary", summaryData); err != nil {
		t.Fatalf("forecast summary template failed to render: %v", err)
	}
	for _, want := range []string{"data-hour-strip", "data-buoy-outlook", "data-spot-outlook", "data-hourly-heights=\"1.25 ", "data-hourly-heights=\"0.98 ", "data-outlook=\"buoy\"", "data-outlook=\"spot\"", "swell-strip", "data-strip-readout", "href=\"/surf-spots/el-porto?day=", "href=\"/forecast/46221?day=", "fc-height\" data-u=\"surf\">3.2ft", "fc-cond", "Mon 7/20", "data-outlook-hours>[{\"t\":1753000000000,\"ft\":3,\"surf\":\"2–3ft\",\"score\":40,\"rating\":\"fair\",\"light\":false}]", "data-favorite-type=\"buoy\"", "data-favorite-type=\"spot\"", "12 mph", "W 270°", "WSW 250°", "SSW 195°", "rotate(250deg)", "rp-swell", "data-favorite-condition-card", "Current conditions", "fair", "3.2ft"} {
		if !bytes.Contains(detailed.Bytes(), []byte(want)) {
			t.Errorf("detailed forecast summary is missing %q", want)
		}
	}
	if !bytes.Contains(detailed.Bytes(), []byte(`href="/surf-spots/el-porto" target="_top" class="link-button open-button"`)) {
		t.Error("detailed forecast summary should link Open to the full spot page")
	}
	sfnoData := newForecastSummaryPage(summaryData.Buoys, summaryData.Spots, true, "sfno")
	var sfno bytes.Buffer
	if err := tmpl.ExecuteTemplate(&sfno, "forecastsummary", sfnoData); err != nil {
		t.Fatalf("forecast summary template failed to render for sfno: %v", err)
	}
	for _, want := range []string{`href="/surf-spots/el-porto?model=sfno"`, `href="/surf-spots/el-porto?model=sfno&amp;day=`} {
		if !bytes.Contains(sfno.Bytes(), []byte(want)) {
			t.Errorf("sfno forecast summary is missing %q", want)
		}
	}
	summaryData.Detailed = false
	var compact bytes.Buffer
	if err := tmpl.ExecuteTemplate(&compact, "forecastsummary", summaryData); err != nil {
		t.Fatalf("compact forecast summary template failed to render: %v", err)
	}
	if bytes.Contains(compact.Bytes(), []byte("data-swell-line")) || bytes.Contains(compact.Bytes(), []byte("data-hour-strip")) {
		t.Error("compact forecast summary unexpectedly rendered detailed-only sections")
	}
	if !bytes.Contains(compact.Bytes(), []byte("Show on map")) {
		t.Error("compact forecast summary is missing its map action")
	}
	for _, want := range []string{"href=\"/forecast/46221\"", "href=\"/surf-spots/el-porto\"", "Open full forecast"} {
		if !bytes.Contains(compact.Bytes(), []byte(want)) {
			t.Errorf("compact forecast summary is missing %q", want)
		}
	}
	if !bytes.Contains(compact.Bytes(), []byte("data-favorite-condition-card")) {
		t.Error("compact forecast summary is missing the spot condition card")
	}

	unavailableSummary := summaryData
	unavailableSummary.Buoys = []BuoyWithSummary{{
		Buoy:        Buoy{ID: "46268", Name: "Test Buoy"},
		SwellReport: SwellReport{WaveHeight: "1.2", SwellHeight: "1.0", SwellPeriod: "12", SwellDegrees: "225"},
		HasError:    true, ErrorMsg: "Forecast not available",
	}}
	unavailableSummary.Detailed = true
	var unavailableFavorite bytes.Buffer
	if err := tmpl.ExecuteTemplate(&unavailableFavorite, "forecastsummary", unavailableSummary); err != nil {
		t.Fatalf("unavailable favorite summary failed to render: %v", err)
	}
	for _, want := range []string{"3.9ft", "3.3ft", "@ </span>12s", "SW 225°", "Forecast not available", "Current buoy observations are still shown."} {
		if !bytes.Contains(unavailableFavorite.Bytes(), []byte(want)) {
			t.Errorf("unavailable favorite summary is missing %q", want)
		}
	}
}

func TestEmbeddedFirebaseAuthAsset(t *testing.T) {
	if len(webstatic.FirebaseAuthJS) == 0 {
		t.Fatal("embedded Firebase auth asset is empty")
	}

	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/assets/firebase-auth.js", func(c *gin.Context) {
		c.Data(http.StatusOK, "application/javascript; charset=utf-8", webstatic.FirebaseAuthJS)
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/assets/firebase-auth.js", nil)
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("asset status = %d, want %d", recorder.Code, http.StatusOK)
	}
	if got := recorder.Header().Get("Content-Type"); got != "application/javascript; charset=utf-8" {
		t.Fatalf("asset Content-Type = %q", got)
	}
	if !bytes.Contains(recorder.Body.Bytes(), []byte("window.openSwellsAuth")) {
		t.Fatal("asset response is missing the Firebase auth bootstrap")
	}
	if !bytes.Contains(recorder.Body.Bytes(), []byte("localStorage.setItem('open-swells-signed-in', user ? '1' : '0')")) {
		t.Fatal("firebase-auth.js must record explicit '1'/'0' signed-in state")
	}
	if got := versionedAssetCacheControl(strings.SplitN(firebaseAuthJSURL, "?", 2)[1], firebaseAuthJSURL); !strings.Contains(got, "immutable") {
		t.Errorf("current versioned firebase-auth.js cached as %q", got)
	}
	if got := versionedAssetCacheControl("v=stale", firebaseAuthJSURL); strings.Contains(got, "immutable") {
		t.Errorf("stale firebase-auth.js version cached as %q", got)
	}

	tmpl := loadTemplates("../web/templates")
	var favControl bytes.Buffer
	if err := tmpl.ExecuteTemplate(&favControl, "favoritecontrol", nil); err != nil {
		t.Fatalf("favoritecontrol template failed to render: %v", err)
	}
	for _, want := range []string{firebaseAuthJSURL, "firebaseLocalStorageDb", "firebase:authUser:"} {
		if !bytes.Contains(favControl.Bytes(), []byte(want)) {
			t.Errorf("favoritecontrol is missing %q", want)
		}
	}
}

// Every page links /assets/theme.css for its palette and primitives, so a
// missing or unlinked stylesheet renders the whole app unstyled.
func TestEmbeddedThemeAsset(t *testing.T) {
	if len(webstatic.ThemeCSS) == 0 {
		t.Fatal("embedded theme stylesheet is empty")
	}
	for _, want := range []string{"--cond-good: #2f9e5c", "--text-2:", ".rp-height", ".station-shell", ".swell-strip", ".forecastcard", ".readout-rating"} {
		if !bytes.Contains(webstatic.ThemeCSS, []byte(want)) {
			t.Errorf("theme stylesheet is missing %q", want)
		}
	}

	tmpl := loadTemplates("../web/templates")
	pages := map[string]interface{}{
		"landing.html":   LandingPageData{SpotCount: 1, BuoyCount: 1},
		"about.html":     nil,
		"app_shell.html": AppShellPageData{InitialView: "map"},
		"beach.html":     SurfZoneForecast{ZoneID: "caz043"},
	}
	for name, data := range pages {
		var page bytes.Buffer
		if err := tmpl.ExecuteTemplate(&page, name, data); err != nil {
			t.Fatalf("%s failed to render: %v", name, err)
		}
		if !bytes.Contains(page.Bytes(), []byte(`href="/assets/theme.css?v=`)) {
			t.Errorf("%s does not link the shared theme stylesheet", name)
		}
	}
}

// The server-rendered pages that use Tailwind utilities link the compiled
// stylesheet, and it carries the utilities they rely on.
func TestEmbeddedPagesCSS(t *testing.T) {
	for _, want := range []string{"*,:after,:before{", ".max-w-6xl{", ".text-\\[\\#8b9099\\]{", ".md\\:text-6xl{"} {
		if !bytes.Contains(webstatic.PagesCSS, []byte(want)) {
			t.Errorf("compiled pages stylesheet is missing %q; run npm --prefix web/frontend run build", want)
		}
	}
	tmpl := loadTemplates("../web/templates")
	pages := map[string]interface{}{
		"landing.html": LandingPageData{SpotCount: 1, BuoyCount: 1},
		"spot.html":    SpotPageData{SpotName: "Test Spot", TimeZone: "UTC"},
		"buoy.html":    BuoyPageData{BuoyName: "Test Buoy", SwellReport: SwellReport{StationId: "46268"}, HasForecastError: true},
		"beach.html":   SurfZoneForecast{ZoneID: "caz043"},
	}
	for name, data := range pages {
		var page bytes.Buffer
		if err := tmpl.ExecuteTemplate(&page, name, data); err != nil {
			t.Fatalf("%s failed to render: %v", name, err)
		}
		if !bytes.Contains(page.Bytes(), []byte(`<link rel="stylesheet" href="`+pagesCSSURL+`">`)) {
			t.Errorf("%s does not link the compiled Tailwind stylesheet", name)
		}
	}
	if got := versionedAssetCacheControl(strings.SplitN(pagesCSSURL, "?", 2)[1], pagesCSSURL); !strings.Contains(got, "immutable") {
		t.Errorf("current versioned stylesheet cached as %q", got)
	}
	if got := versionedAssetCacheControl("v=stale", pagesCSSURL); strings.Contains(got, "immutable") {
		t.Errorf("stale stylesheet version cached as %q", got)
	}
}

// Pages with readings load /assets/units.js before their own scripts, which
// call window.Units while drawing; without it the charts throw and the
// units setting does nothing. The setting itself lives in the options menu
// of the map and favorites pages; the landing page has no controls for it.
func TestEmbeddedUnitsAsset(t *testing.T) {
	for _, want := range []string{"window.Units = Units", "data-units-set", "data-menu-trigger", "units:change"} {
		if !bytes.Contains(webstatic.UnitsJS, []byte(want)) {
			t.Errorf("units script is missing %q", want)
		}
	}
	tmpl := loadTemplates("../web/templates")
	pages := map[string]interface{}{
		"landing.html":   LandingPageData{SpotCount: 1, BuoyCount: 1},
		"app_shell.html": AppShellPageData{InitialView: "map"},
	}
	for name, data := range pages {
		var page bytes.Buffer
		if err := tmpl.ExecuteTemplate(&page, name, data); err != nil {
			t.Fatalf("%s failed to render: %v", name, err)
		}
		if !bytes.Contains(page.Bytes(), []byte(`src="/assets/units.js?v=`)) {
			t.Errorf("%s does not load the units script", name)
		}
	}
}

func TestLoadDotEnv(t *testing.T) {
	dir := t.TempDir()
	envPath := filepath.Join(dir, ".env")
	content := []byte(`
# local config
OPEN_SWELLS_TEST_SINGLE='/tmp/firebase.json'
OPEN_SWELLS_TEST_DOUBLE="./main.db"
export OPEN_SWELLS_TEST_EXPORT=./data/forecast
OPEN_SWELLS_TEST_EXISTING=from-file
MALFORMED_LINE
`)
	if err := os.WriteFile(envPath, content, 0o644); err != nil {
		t.Fatal(err)
	}

	keys := []string{
		"OPEN_SWELLS_TEST_SINGLE",
		"OPEN_SWELLS_TEST_DOUBLE",
		"OPEN_SWELLS_TEST_EXPORT",
		"OPEN_SWELLS_TEST_EXISTING",
	}
	for _, key := range keys {
		os.Unsetenv(key)
		t.Cleanup(func() { os.Unsetenv(key) })
	}
	os.Setenv("OPEN_SWELLS_TEST_EXISTING", "from-env")

	if err := loadDotEnv(envPath); err != nil {
		t.Fatalf("loadDotEnv returned error: %v", err)
	}

	if got := os.Getenv("OPEN_SWELLS_TEST_SINGLE"); got != "/tmp/firebase.json" {
		t.Errorf("single quoted value = %q", got)
	}
	if got := os.Getenv("OPEN_SWELLS_TEST_DOUBLE"); got != "./main.db" {
		t.Errorf("double quoted value = %q", got)
	}
	if got := os.Getenv("OPEN_SWELLS_TEST_EXPORT"); got != "./data/forecast" {
		t.Errorf("export value = %q", got)
	}
	if got := os.Getenv("OPEN_SWELLS_TEST_EXISTING"); got != "from-env" {
		t.Errorf("existing env was overwritten: %q", got)
	}
}

func TestStaticHandlerServesPrecompressed(t *testing.T) {
	gin.SetMode(gin.TestMode)
	serve := func(dir string, gzipOK bool, url string) *httptest.ResponseRecorder {
		router := gin.New()
		router.GET("/static/*filepath", staticHandler(dir))
		req := httptest.NewRequest("GET", url, nil)
		if gzipOK {
			req.Header.Set("Accept-Encoding", "gzip")
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}
	gunzip := func(w *httptest.ResponseRecorder) []byte {
		t.Helper()
		zr, err := gzip.NewReader(w.Body)
		if err != nil {
			t.Fatalf("bad gzip body: %v", err)
		}
		got, _ := io.ReadAll(zr)
		return got
	}

	dir := t.TempDir()
	plain := []byte(`{"stations":[]}`)
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	zw.Write(plain)
	zw.Close()
	os.WriteFile(filepath.Join(dir, "tides.json"), plain, 0o644)
	os.WriteFile(filepath.Join(dir, "tides.json.gz"), gz.Bytes(), 0o644)

	// gzip-capable client gets the precompressed file
	w := serve(dir, true, "/static/tides.json")
	if w.Code != 200 || w.Header().Get("Content-Encoding") != "gzip" {
		t.Errorf("expected gzip response, got code=%d enc=%q", w.Code, w.Header().Get("Content-Encoding"))
	}
	if !bytes.Equal(w.Body.Bytes(), gz.Bytes()) {
		t.Error("gzip body mismatch")
	}

	// client without gzip support gets the plain file
	w = serve(dir, false, "/static/tides.json")
	if w.Code != 200 || w.Header().Get("Content-Encoding") != "" {
		t.Errorf("expected plain response, got code=%d enc=%q", w.Code, w.Header().Get("Content-Encoding"))
	}
	if !bytes.Equal(w.Body.Bytes(), plain) {
		t.Error("plain body mismatch")
	}

	// without a .gz sibling the file is compressed on demand
	onDemand := t.TempDir()
	plain2 := []byte(`{"stations":[],"note":"no sibling"}`)
	os.WriteFile(filepath.Join(onDemand, "tides.json"), plain2, 0o644)
	w = serve(onDemand, true, "/static/tides.json")
	if w.Code != 200 || w.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected on-demand gzip, got code=%d enc=%q", w.Code, w.Header().Get("Content-Encoding"))
	}
	if got := gunzip(w); !bytes.Equal(got, plain2) {
		t.Errorf("on-demand gzip roundtrip mismatch: %q", got)
	}
	// and the sibling is cached on disk for the next request
	if _, err := os.Stat(filepath.Join(onDemand, "tides.json.gz")); err != nil {
		t.Errorf("gz sibling not cached: %v", err)
	}

	// a stale .gz (older than its source) is rebuilt, not served
	staleDir := t.TempDir()
	staleGz := filepath.Join(staleDir, "tides.json.gz")
	os.WriteFile(staleGz, gz.Bytes(), 0o644) // gzip of the old body
	past := time.Now().Add(-time.Hour)
	os.Chtimes(staleGz, past, past)
	fresh := []byte(`{"stations":[],"note":"fresh"}`)
	os.WriteFile(filepath.Join(staleDir, "tides.json"), fresh, 0o644)
	if got := gunzip(serve(staleDir, true, "/static/tides.json")); !bytes.Equal(got, fresh) {
		t.Errorf("stale gz served instead of rebuilt: %q", got)
	}

	// path traversal stays inside the static dir
	router := gin.New()
	router.GET("/static/*filepath", staticHandler(dir))
	req := httptest.NewRequest("GET", "/static/../main.go", nil)
	w = httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code == 200 && bytes.Contains(w.Body.Bytes(), []byte("package main")) {
		t.Error("path traversal escaped static dir")
	}
}

func TestStaticHandlerCachesByRun(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "heatmap_000.webp"), []byte("png"), 0o644)
	writeMeta := func(start string, mod time.Time) {
		path := filepath.Join(dir, "metadata.json")
		os.WriteFile(path, []byte(`{"forecast_start":"`+start+`"}`), 0o644)
		// Distinct mtimes so the run-ID cache sees each rewrite.
		os.Chtimes(path, mod, mod)
	}
	writeMeta("20261008_12Z", time.Now().Add(-time.Hour))

	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/static/*filepath", staticHandler(dir))
	cacheControl := func(url string) string {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
		return w.Header().Get("Cache-Control")
	}

	if got := cacheControl("/static/heatmap_000.webp?run=20261008_12Z"); got != "public, max-age=604800, immutable" {
		t.Errorf("current-run URL: Cache-Control = %q, want immutable", got)
	}
	if got := cacheControl("/static/heatmap_000.webp"); got != "public, max-age=300" {
		t.Errorf("bare URL: Cache-Control = %q, want a short max-age", got)
	}
	if got := cacheControl("/static/metadata.json"); got != "public, max-age=60" {
		t.Errorf("metadata: Cache-Control = %q", got)
	}

	// A new run lands: the old run's URL now serves the new run's file
	// and must not be cached under the old name.
	writeMeta("20261008_18Z", time.Now())
	if got := cacheControl("/static/heatmap_000.webp?run=20261008_12Z"); got != "no-store" {
		t.Errorf("superseded-run URL: Cache-Control = %q, want no-store", got)
	}
	if got := cacheControl("/static/heatmap_000.webp?run=20261008_18Z"); got != "public, max-age=604800, immutable" {
		t.Errorf("new-run URL: Cache-Control = %q, want immutable", got)
	}
}

// The map reads bundles an hour at a time with Range requests; they must
// come back as byte ranges of the file itself, never re-encoded.
func TestStaticHandlerServesBundleRanges(t *testing.T) {
	dir := t.TempDir()
	body := []byte("OSB1\x00\x00\x00\x00abcdefghij")
	os.WriteFile(filepath.Join(dir, "swell_20260712_06Z.bin"), body, 0o644)

	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/static/*filepath", staticHandler(dir))

	req := httptest.NewRequest("GET", "/static/swell_20260712_06Z.bin?run=20260712_06Z", nil)
	req.Header.Set("Range", "bytes=8-11")
	req.Header.Set("Accept-Encoding", "gzip")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != http.StatusPartialContent || w.Body.String() != "abcd" {
		t.Fatalf("got %d %q", w.Code, w.Body.String())
	}
	if enc := w.Header().Get("Content-Encoding"); enc != "" {
		t.Errorf("bundle range was encoded as %q", enc)
	}
	// Named per run, a bundle never changes: cacheable without ?run=.
	if cc := staticCacheControl("/swell_20260712_06Z.bin", "", "20260712_12Z"); cc != "public, max-age=604800, immutable" {
		t.Errorf("bundle cache-control %q", cc)
	}
}
