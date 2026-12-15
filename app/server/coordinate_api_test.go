package main

import (
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/gin-gonic/gin"
)

func writeCoordinateTestBundles(t *testing.T, dir string) {
	t.Helper()
	swellVars := []bundleVar{
		{"h1", 0.01}, {"p1", 0.1}, {"d1", 1},
		{"h2", 0.01}, {"p2", 0.1}, {"d2", 1},
		{"h3", 0.01}, {"p3", 0.1}, {"d3", 1},
	}
	swellValues := map[int]map[string][]float64{
		0: {
			"h1": {1.5, math.NaN()}, "p1": {14.0, math.NaN()}, "d1": {290, math.NaN()},
			"h2": {0.8, math.NaN()}, "p2": {9.0, math.NaN()}, "d2": {210, math.NaN()},
			"h3": {math.NaN(), math.NaN()}, "p3": {math.NaN(), math.NaN()}, "d3": {math.NaN(), math.NaN()},
		},
		3: {
			"h1": {1.8, math.NaN()}, "p1": {15.0, math.NaN()}, "d1": {295, math.NaN()},
			"h2": {0.6, math.NaN()}, "p2": {8.5, math.NaN()}, "d2": {205, math.NaN()},
			"h3": {math.NaN(), math.NaN()}, "p3": {math.NaN(), math.NaN()}, "d3": {math.NaN(), math.NaN()},
		},
	}
	writeTestBundle(t, filepath.Join(dir, "swell_r.bin"), []float64{37.5}, []float64{-122.5, -110.0}, []int{0, 3}, swellVars, swellValues)

	windVars := []bundleVar{{"s", 0.1}, {"d", 1}}
	windValues := map[int]map[string][]float64{
		0: {"s": {5.0, math.NaN()}, "d": {315, math.NaN()}},
		3: {"s": {7.0, math.NaN()}, "d": {320, math.NaN()}},
	}
	writeTestBundle(t, filepath.Join(dir, "wind_r.bin"), []float64{37.5}, []float64{-122.5, -110.0}, []int{0, 3}, windVars, windValues)

	writeMetadata(t, dir, `{"forecast_start":"20260720_00Z","bundles":{"swell":"swell_r.bin","wind":"wind_r.bin"}}`)
}

func TestCoordinateForecastHandlerValidation(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/api/forecast", publicCORS(), coordinateForecastHandler(t.TempDir(), "https://openswells.com"))

	for _, url := range []string{
		"/api/forecast",
		"/api/forecast?lat=37.5",
		"/api/forecast?lat=abc&lon=-122.5",
		"/api/forecast?lat=95&lon=-122.5",
		"/api/forecast?lat=37.5&lon=200",
		"/api/forecast?lat=37.5&lon=-122.5&hours=0",
		"/api/forecast?lat=37.5&lon=-122.5&hours=nope",
	} {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, url, nil))
		if rec.Code != http.StatusBadRequest {
			t.Errorf("GET %s status = %d, want 400 (body: %s)", url, rec.Code, rec.Body.String())
		}
	}
}

func TestCoordinateForecastHandlerReturnsPartitionsAndWind(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	writeCoordinateTestBundles(t, dir)

	r := gin.New()
	r.GET("/api/forecast", publicCORS(), coordinateForecastHandler(dir, "https://openswells.com"))

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/forecast?lat=37.76&lon=-122.51", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "*" {
		t.Errorf("CORS header = %q, want *", got)
	}

	var resp CoordinateForecastResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if resp.Model != defaultModelID || resp.ForecastStart != "20260720_00Z" {
		t.Errorf("unexpected header: model=%q start=%q", resp.Model, resp.ForecastStart)
	}
	if resp.Grid.ResolutionDeg != 1.67 || resp.Grid.CadenceHours != 3 || resp.Grid.InterpolatedTo != "1h" {
		t.Errorf("unexpected grid metadata: %+v", resp.Grid)
	}
	if resp.Grid.Cell.Lat != 37.5 || resp.Grid.Cell.Lon != -122.5 || resp.Grid.Cell.DistanceKm <= 0 {
		t.Errorf("unexpected sampled cell: %+v", resp.Grid.Cell)
	}
	// 0h to 3h interpolated hourly = 4 hours (0, 1, 2, 3).
	if len(resp.Hours) != 4 {
		t.Fatalf("len(hours) = %d, want 4", len(resp.Hours))
	}
	h0 := resp.Hours[0]
	if h0.Time != "2026-07-20T00:00:00Z" {
		t.Errorf("h0.Time = %q, want 2026-07-20T00:00:00Z", h0.Time)
	}
	// sqrt(1.5^2 + 0.8^2) = 1.7m
	if math.Abs(h0.WaveHeightM-1.7) > 0.01 {
		t.Errorf("h0.WaveHeightM = %v, want 1.7", h0.WaveHeightM)
	}
	if len(h0.Swells) != 2 {
		t.Fatalf("len(h0.Swells) = %d, want 2", len(h0.Swells))
	}
	if h0.Swells[0].HeightM != 1.5 || h0.Swells[0].PeriodS != 14.0 || h0.Swells[0].Dir != "WNW" {
		t.Errorf("unexpected primary swell: %+v", h0.Swells[0])
	}
	if h0.Swells[1].HeightM != 0.8 || h0.Swells[1].PeriodS != 9.0 || h0.Swells[1].Dir != "SSW" {
		t.Errorf("unexpected secondary swell: %+v", h0.Swells[1])
	}
	if h0.Wind == nil || h0.Wind.SpeedMs != 5.0 || h0.Wind.Dir != "NW" {
		t.Errorf("unexpected wind: %+v", h0.Wind)
	}
	if h0.Surf == "" || h0.Rating == "" {
		t.Errorf("expected surf and rating, got surf=%q rating=%q", h0.Surf, h0.Rating)
	}

	// hours query parameter truncates the returned slice.
	recLimited := httptest.NewRecorder()
	r.ServeHTTP(recLimited, httptest.NewRequest(http.MethodGet, "/api/forecast?lat=37.76&lon=-122.51&hours=2", nil))
	if recLimited.Code != http.StatusOK {
		t.Fatalf("limited status = %d, want 200", recLimited.Code)
	}
	var limited CoordinateForecastResponse
	if err := json.Unmarshal(recLimited.Body.Bytes(), &limited); err != nil {
		t.Fatalf("unmarshal limited: %v", err)
	}
	if len(limited.Hours) != 2 {
		t.Errorf("len(limited.Hours) = %d, want 2", len(limited.Hours))
	}

	// Inland / distant coordinate returns 404.
	recInland := httptest.NewRecorder()
	r.ServeHTTP(recInland, httptest.NewRequest(http.MethodGet, "/api/forecast?lat=40.0&lon=-105.0", nil))
	if recInland.Code != http.StatusNotFound {
		t.Errorf("inland status = %d, want 404", recInland.Code)
	}
}
