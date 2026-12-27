package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func setupEmbedTestStore(t *testing.T) (*SpotStore, Spot) {
	t.Helper()
	store, err := NewSpotStore(filepath.Join("..", "data", "spots.json"))
	if err != nil {
		t.Fatal(err)
	}
	prevStore := spotStore
	prevSnaps := spotSnapshots
	spotStore = store
	spot := store.All()[0]
	spotSnapshots = &spotSnapshotStore{
		key:     "test",
		builtAt: time.Now(),
		data: SnapshotSet{
			spot.ID: {
				Surf:        "3–4ft",
				SurfHiFt:    4,
				Rating:      "good",
				Score:       78,
				SwellFt:     "4.5",
				SwellPeriod: "14",
				SwellDir:    "290",
				WindMph:     "6",
				WindDir:     "80",
				Days: []ForecastSummary{
					{Date: "2026-12-04", DateAbv: "Fri", DayNum: "4", Condition: "good", WaveHeight: "3–4ft", HeightFt: 4, Score: 78},
					{Date: "2026-12-05", DateAbv: "Sat", DayNum: "5", Condition: "fair", WaveHeight: "2–3ft", HeightFt: 3, Score: 58},
					{Date: "2026-12-06", DateAbv: "Sun", DayNum: "6", Condition: "epic", WaveHeight: "5–6ft", HeightFt: 6, Score: 92},
				},
			},
		},
	}
	t.Cleanup(func() {
		spotStore = prevStore
		spotSnapshots = prevSnaps
	})
	return store, spot
}

func TestEmbedSpotWidget(t *testing.T) {
	_, spot := setupEmbedTestStore(t)
	gin.SetMode(gin.TestMode)
	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))

	r := gin.New()
	r.Use(securityHeaders())
	r.GET("/embed/spot/:slug", embedSpotHandler(tmpl, t.TempDir(), "https://openswells.com"))

	req := httptest.NewRequest(http.MethodGet, "/embed/spot/"+spot.ID+"?theme=light&units=m&days=2", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Security-Policy"); !strings.Contains(got, "frame-ancestors *") {
		t.Errorf("CSP = %q, want frame-ancestors *", got)
	}
	if got := rec.Header().Get("X-Frame-Options"); got != "" {
		t.Errorf("X-Frame-Options = %q, want empty for embeds", got)
	}
	body := rec.Body.String()
	for _, want := range []string{
		`data-theme="light"`,
		`name="robots" content="noindex, follow"`,
		"https://openswells.com/surf-spots/" + spot.ID,
		"0.9–1.2 m",
		"1.4 m @ 14s WNW",
		"10 km/h E",
		`class="w-arrow"`,
		"rotate(290deg)",
		"rotate(80deg)",
		"Fri",
		"Sat",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("embed body missing %q", want)
		}
	}
	if strings.Contains(body, "Sun") {
		t.Errorf("embed body should respect days=2 and omit Sun")
	}

	// Unknown spot returns 404.
	rec404 := httptest.NewRecorder()
	r.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "/embed/spot/not-a-real-spot-xyz", nil))
	if rec404.Code != http.StatusNotFound {
		t.Errorf("unknown spot status = %d, want 404", rec404.Code)
	}
}

func TestSpotAPISnapshotEndpoint(t *testing.T) {
	_, spot := setupEmbedTestStore(t)
	gin.SetMode(gin.TestMode)

	r := gin.New()
	r.GET("/api/spots/:slug", publicCORS(), spotAPISnapshotHandler(t.TempDir(), "https://openswells.com"))

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/spots/"+spot.ID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "*" {
		t.Errorf("CORS header = %q, want *", got)
	}

	var payload SpotAPIForecast
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if payload.ID != spot.ID || !payload.ForecastAvailable || payload.Current == nil {
		t.Fatalf("unexpected payload: %+v", payload)
	}
	if payload.Current.Rating != "good" || payload.Current.SwellDir != "WNW" || payload.Current.WindDir != "E" {
		t.Errorf("unexpected current conditions: %+v", payload.Current)
	}
	if len(payload.Days) != 3 {
		t.Errorf("len(days) = %d, want 3", len(payload.Days))
	}
	if payload.EmbedURL != "https://openswells.com/embed/spot/"+spot.ID {
		t.Errorf("embed_url = %q", payload.EmbedURL)
	}
}

func TestDevelopersPageAndShareControls(t *testing.T) {
	store, spot := setupEmbedTestStore(t)
	gin.SetMode(gin.TestMode)
	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))

	r := gin.New()
	r.Use(securityHeaders())
	r.GET(developersPagePath, developersPageHandler(tmpl, "https://openswells.com"))
	r.GET("/surf-spots/:slug", spotPageHandler(tmpl, t.TempDir(), &SurfZoneStore{}, "https://openswells.com"))

	// Developers page
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, developersPagePath, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("developers status = %d", rec.Code)
	}
	devBody := rec.Body.String()
	for _, want := range []string{"/embed/spot/", "/api/v1/regions", "/api/v1/spots/forecasts?region=", "/api/v1/spots/:slug/report", "/api/v1/spots/:slug/forecast", "/api/v1/forecast?lat=", "/api/v1/buoys/:stationId/report", "/api/v1/buoys/:stationId/forecast", "https://openswells.com/developers", `href="#widgets"`, `id="api"`} {
		if !strings.Contains(devBody, want) {
			t.Errorf("developers page missing %q", want)
		}
	}

	// Spot page has share button, embed panel, and SAMEORIGIN headers
	prevRegions := regionTree
	regionTree = NewRegionTree(store.All())
	t.Cleanup(func() { regionTree = prevRegions })

	spotRec := httptest.NewRecorder()
	r.ServeHTTP(spotRec, httptest.NewRequest(http.MethodGet, "/surf-spots/"+spot.ID, nil))
	if spotRec.Code != http.StatusOK {
		t.Fatalf("spot status = %d", spotRec.Code)
	}
	if got := spotRec.Header().Get("X-Frame-Options"); got != "SAMEORIGIN" {
		t.Errorf("spot X-Frame-Options = %q, want SAMEORIGIN", got)
	}
	spotBody := spotRec.Body.String()
	for _, want := range []string{
		`data-share-url="https://openswells.com/surf-spots/` + spot.ID + `"`,
		`data-embed-base="https://openswells.com/embed/spot/` + spot.ID + `"`,
	} {
		if !strings.Contains(spotBody, want) {
			t.Errorf("spot page missing %q", want)
		}
	}

	// Buoy template renders share button with canonical ShareURL
	var buoyBuf strings.Builder
	err := tmpl.ExecuteTemplate(&buoyBuf, "buoy.html", BuoyPageData{
		BuoyName:         "Test Buoy",
		SwellReport:      SwellReport{StationId: "46221"},
		HasForecastError: true,
		ShareURL:         "https://openswells.com/forecast/46221",
	})
	if err != nil {
		t.Fatalf("render buoy.html: %v", err)
	}
	if !strings.Contains(buoyBuf.String(), `data-share-url="https://openswells.com/forecast/46221"`) {
		t.Errorf("buoy.html missing share button with canonical URL")
	}
}
