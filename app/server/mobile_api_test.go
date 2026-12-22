package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestSpotSummaryJSON(t *testing.T) {
	entry := SpotFavorite{
		ID: "rincon", Name: "Rincon", Region: "Santa Barbara", Latitude: 34.37, Longitude: -119.47,
		Summary: []ForecastSummary{
			{Date: "2026-11-25", DateAbv: "Wed 11/25", Condition: "good", WaveHeight: "3–4ft", HeightFt: 3.6, Score: 70},
		},
		CurrentConditions: []ConditionCandle{{Hour: "06", UnixMs: 1000, Score: 55, Condition: "fair"}},
		Report: SpotReport{
			ValidUnixMs:   2000,
			PrimaryHeight: "4.2", PrimaryPeriod: "14", PrimaryDegrees: "285",
			SecondaryHeight: "1.1", SecondaryPeriod: "8", SecondaryDegrees: "190", HasSecondary: true,
			WindSeaHeight: "0.8", WindSeaPeriod: "4", WindSeaDegrees: "300", HasWindSea: true,
			WindSpeed: "7", WindDir: "320", HasWind: true,
			Surf: "3–5ft",
		},
		HasReport: true,
		Outlook: []OutlookHour{
			{UnixMs: 2000 - 3600*1000, Surf: "2–3ft", Rating: "poor"},
			{UnixMs: 2000, Surf: "3–5ft", Rating: "fair"},
		},
	}
	got := spotSummaryJSON(entry)
	if got.Kind != "spot" || got.ID != "rincon" || got.Region != "Santa Barbara" {
		t.Fatalf("identity = %+v", got)
	}
	if got.Now == nil || got.Now.Surf != "3–5ft" || got.Now.Condition != "fair" || got.Now.ValidMs != 2000 {
		t.Fatalf("now = %+v", got.Now)
	}
	if p := got.Now.Primary; p == nil || p.HeightFt != 4.2 || *p.PeriodS != 14 || *p.Degrees != 285 {
		t.Fatalf("primary = %+v", got.Now.Primary)
	}
	if got.Now.Secondary == nil || got.Now.WindSea == nil || got.Now.Wind == nil || got.Now.Wind.SpeedMph != 7 {
		t.Fatalf("secondary/windsea/wind = %+v", got.Now)
	}
	if len(got.Days) != 1 || got.Days[0].Label != "Wed 11/25" || got.Days[0].Condition != "good" {
		t.Fatalf("days = %+v", got.Days)
	}
	if len(got.Today) != 1 || got.Today[0].Condition != "fair" {
		t.Fatalf("today = %+v", got.Today)
	}
	// Outlook is always an array, so clients needn't null-check it.
	body, _ := json.Marshal(got)
	var raw map[string]any
	if err := json.Unmarshal(body, &raw); err != nil {
		t.Fatal(err)
	}
	if _, ok := raw["outlook"].([]any); !ok {
		t.Fatalf("outlook should marshal as an array: %s", body)
	}
}

func TestSpotSummaryJSONError(t *testing.T) {
	got := spotSummaryJSON(SpotFavorite{ID: "x", Name: "X", HasError: true})
	if got.Error == "" || got.Now != nil {
		t.Fatalf("error entry = %+v", got)
	}
}

func TestBuoyNowJSON(t *testing.T) {
	now := buoyNowJSON(
		SwellReport{Date: "2026/11/25 14:20", WaveHeight: "1.5", SwellHeight: "1.2", SwellPeriod: "13", SwellDegrees: "280", Steepness: "SWELL"},
		WindReport{WindSpeed: "5", WindGust: "7", WindDir: "300", WaterTemp: "15.2"},
	)
	if now == nil || now.ObservedMs == 0 || now.SeasFt == nil || *now.SeasFt != 4.9 {
		t.Fatalf("now = %+v", now)
	}
	if now.Swell == nil || now.Swell.HeightFt != 3.9 || *now.Swell.PeriodS != 13 {
		t.Fatalf("swell = %+v", now.Swell)
	}
	if now.Wind == nil || now.Wind.SpeedMph != 11 || *now.Wind.GustMph != 16 {
		t.Fatalf("wind = %+v", now.Wind)
	}
	if now.Steepness != "swell-dominated" || now.WaterTempC == nil || *now.WaterTempC != 15.2 {
		t.Fatalf("extras = %+v", now)
	}
	if buoyNowJSON(SwellReport{}, WindReport{}) != nil {
		t.Fatal("empty reports should have no now")
	}
}

func TestSpotSummaryHandlerUnknownSpot(t *testing.T) {
	store, err := NewSpotStore(filepath.Join("..", "data", "spots.json"))
	if err != nil {
		t.Fatal(err)
	}
	previous := spotStore
	spotStore = store
	t.Cleanup(func() { spotStore = previous })

	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/api/spot-report/:spotID", spotSummaryHandler(t.TempDir()))

	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/spot-report/not-a-spot", nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("unknown spot: status %d", w.Code)
	}

	// A known spot with no forecast products still answers, flagged.
	w = httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/spot-report/"+store.All()[0].ID, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("known spot: status %d", w.Code)
	}
	var got apiSpotSummary
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.ID != store.All()[0].ID || got.Error == "" {
		t.Fatalf("known spot without data = %+v", got)
	}

	// Alternate model query is accepted cleanly even when that model has no files.
	w = httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/spot-report/"+store.All()[0].ID+"?model=sfno", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("known spot with model=sfno: status %d", w.Code)
	}
}

func TestTideAround(t *testing.T) {
	dir := t.TempDir()
	// events every 6 hours from 00Z on 2026-07-11
	writeSpotTidesFixture(t, dir, `{
		"stations": {"1": {"name": "La Jolla", "type": "S", "hilo": [
			[1783728000, 0.1, "L"], [1783749600, 1.5, "H"], [1783771200, 0.4, "L"],
			[1783792800, 1.7, "H"], [1783814400, 0.0, "L"], [1783836000, 1.6, "H"],
			[1783857600, 0.2, "L"], [1783879200, 1.5, "H"]
		]}},
		"spots": {"blacks-beach": {"station": "1", "km": 2.5}}
	}`)
	now := time.Unix(1783749600, 0).Add(time.Hour)
	tide := tideAround(dir, "blacks-beach", now)
	if tide == nil || len(tide.Events) == 0 {
		t.Fatalf("tide = %+v", tide)
	}
	// The turn before now, so the curve covers it, through the one past a day.
	if first := tide.Events[0].T; first > now.UnixMilli() {
		t.Errorf("first event %d is after now", first)
	}
	if last := tide.Events[len(tide.Events)-1].T; last < now.Add(24*time.Hour).UnixMilli() {
		t.Errorf("last event %d is within the day", last)
	}
	if tideAround(dir, "nowhere", now) != nil {
		t.Error("a spot with no station should have no tide")
	}
}
