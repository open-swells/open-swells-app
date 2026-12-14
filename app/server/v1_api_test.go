package main

import (
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestV1SpotReportHandler(t *testing.T) {
	_, spot := setupEmbedTestStore(t)
	gin.SetMode(gin.TestMode)

	r := gin.New()
	v1 := r.Group("/api/v1", publicCORS())
	v1.GET("/spots/:slug/report", v1SpotReportHandler(t.TempDir(), "https://openswells.com"))

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spots/"+spot.ID+"/report", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "*" {
		t.Errorf("CORS header = %q, want *", got)
	}

	var resp V1SpotReportResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if resp.ID != spot.ID || !resp.ReportAvailable || resp.Report == nil {
		t.Fatalf("unexpected report response: %+v", resp)
	}
	if resp.Report.Rating != "good" || resp.Report.SwellDir != "WNW" || resp.Report.WindDir != "E" {
		t.Errorf("unexpected report values: %+v", resp.Report)
	}

	rec404 := httptest.NewRecorder()
	r.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "/api/v1/spots/does-not-exist/report", nil))
	if rec404.Code != http.StatusNotFound {
		t.Errorf("unknown spot status = %d, want 404", rec404.Code)
	}
}

func TestV1SpotForecastHandler(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	writeCoordinateTestBundles(t, dir)

	prevStore := spotStore
	spotStore = &SpotStore{
		spots: []Spot{{
			ID:     "ocean-beach",
			Name:   "Ocean Beach",
			Region: "San Francisco, California",
			Lat:    37.76,
			Lon:    -122.51,
		}},
		byID: map[string]Spot{
			"ocean-beach": {
				ID:     "ocean-beach",
				Name:   "Ocean Beach",
				Region: "San Francisco, California",
				Lat:    37.76,
				Lon:    -122.51,
			},
		},
	}
	t.Cleanup(func() { spotStore = prevStore })

	r := gin.New()
	v1 := r.Group("/api/v1", publicCORS())
	v1.GET("/spots/:slug/forecast", v1SpotForecastHandler(dir, NewSurfZoneStore(nil, nil), "https://openswells.com"))

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spots/ocean-beach/forecast?hours=2", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "*" {
		t.Errorf("CORS header = %q, want *", got)
	}

	var resp V1SpotForecastResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if resp.ID != "ocean-beach" || resp.Model != defaultModelID || resp.ForecastStart != "20260720_00Z" {
		t.Errorf("unexpected header: %+v", resp)
	}
	if len(resp.Hours) != 2 {
		t.Fatalf("len(hours) = %d, want 2", len(resp.Hours))
	}
	if math.Abs(resp.Hours[0].WaveHeightM-1.7) > 0.01 || len(resp.Hours[0].Swells) != 2 {
		t.Errorf("unexpected first hour: %+v", resp.Hours[0])
	}
	if resp.Hours[0].Wind == nil || resp.Hours[0].Wind.SpeedMs != 5.0 {
		t.Errorf("unexpected wind: %+v", resp.Hours[0].Wind)
	}
	if len(resp.Days) == 0 {
		t.Errorf("expected non-empty daily summary")
	}

	recBad := httptest.NewRecorder()
	r.ServeHTTP(recBad, httptest.NewRequest(http.MethodGet, "/api/v1/spots/ocean-beach/forecast?hours=0", nil))
	if recBad.Code != http.StatusBadRequest {
		t.Errorf("bad hours status = %d, want 400", recBad.Code)
	}
}

func TestV1BuoyObservationsParsing(t *testing.T) {
	waveObs := buildV1BuoyWaveObservation(SwellReport{
		StationId:      "46221",
		Date:           "2026/07/20 14:30",
		WaveHeight:     "1.5",
		SwellHeight:    "1.2",
		SwellPeriod:    "14.0",
		SwellDegrees:   "290",
		WindSeaHeight:  "0.6",
		WindSeaPeriod:  "6.0",
		WindSeaDegrees: "315",
		Steepness:      "SWELL",
		MeanDegrees:    "295",
	})
	if waveObs == nil {
		t.Fatal("expected non-nil wave observation")
	}
	if waveObs.ObservedAt != "2026-07-20T14:30:00Z" {
		t.Errorf("observed_at = %q", waveObs.ObservedAt)
	}
	if waveObs.WaveHeightM == nil || *waveObs.WaveHeightM != 1.5 {
		t.Errorf("wave_height_m = %v, want 1.5", waveObs.WaveHeightM)
	}
	if waveObs.Swell == nil || waveObs.Swell.Dir != "WNW" || waveObs.Swell.PeriodS != 14.0 {
		t.Errorf("unexpected swell: %+v", waveObs.Swell)
	}
	if waveObs.WindSea == nil || !waveObs.WindSea.WindSea || waveObs.WindSea.Dir != "NW" {
		t.Errorf("unexpected wind_sea: %+v", waveObs.WindSea)
	}
	if waveObs.Steepness != "swell-dominated" {
		t.Errorf("steepness = %q, want swell-dominated", waveObs.Steepness)
	}

	windObs := buildV1BuoyWindObservation(WindReport{
		StationId: "46221",
		Date:      "2026 07 20 14",
		WindSpeed: "6.0",
		WindGust:  "8.5",
		WindDir:   "270",
		AirTemp:   "18.2",
		WaterTemp: "16.4",
	})
	if windObs == nil {
		t.Fatal("expected non-nil wind observation")
	}
	if windObs.ObservedAt != "2026-07-20T14:00:00Z" {
		t.Errorf("observed_at = %q", windObs.ObservedAt)
	}
	if windObs.SpeedMs == nil || *windObs.SpeedMs != 6.0 || windObs.Dir != "W" {
		t.Errorf("unexpected wind: %+v", windObs)
	}
	if windObs.WaterTempC == nil || *windObs.WaterTempC != 16.4 {
		t.Errorf("water_temp_c = %v, want 16.4", windObs.WaterTempC)
	}
}

func TestV1BuoyForecastHandler(t *testing.T) {
	gin.SetMode(gin.TestMode)
	prevStations := stationStore
	dir := t.TempDir()
	writeCoordinateTestBundles(t, dir)

	buoyLoc := BuoyLocation{StationID: "46221", Name: "Santa Monica Bay", Latitude: 37.5, Longitude: -122.5}
	stationStore = &StationStore{
		byID:   map[string]stationRecord{"46221": {BuoyLocation: buoyLoc, Active: true}},
		active: []BuoyLocation{buoyLoc},
	}
	t.Cleanup(func() { stationStore = prevStations })

	cache := NewCache(time.Hour)
	t0 := time.Date(2026, 7, 20, 0, 0, 0, 0, time.UTC)
	cache.Set("46221", ForecastData{
		Date: "2026072000",
		Forecast: []ForecastRow{
			{
				Date:                "20 00",
				Time:                t0,
				PrimaryWaveHeight:   "1.5",
				PrimaryPeriod:       "14.0",
				PrimaryDegrees:      "290",
				SecondaryWaveHeight: "0.8",
				SecondaryPeriod:     "9.0",
				SecondaryDegrees:    "210",
			},
			{
				Date:              "20 01",
				Time:              t0.Add(time.Hour),
				PrimaryWaveHeight: "1.6",
				PrimaryPeriod:     "14.0",
				PrimaryDegrees:    "290",
			},
		},
	})

	r := gin.New()
	v1 := r.Group("/api/v1", publicCORS())
	v1.GET("/buoys/:stationId/forecast", v1BuoyForecastHandler(cache, dir, "https://openswells.com"))

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/buoys/46221/forecast?hours=1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}
	var resp V1BuoyForecastResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if resp.ID != "46221" || resp.Name != "Santa Monica Bay" || resp.Model != defaultModelID {
		t.Errorf("unexpected buoy forecast header: %+v", resp)
	}
	if len(resp.Hours) != 1 {
		t.Fatalf("len(hours) = %d, want 1", len(resp.Hours))
	}
	if math.Abs(resp.Hours[0].WaveHeightM-1.7) > 0.01 || len(resp.Hours[0].Swells) != 2 {
		t.Errorf("unexpected hour 0: %+v", resp.Hours[0])
	}
	if resp.Hours[0].Wind == nil || resp.Hours[0].Wind.SpeedMs != 5.0 || resp.Hours[0].Wind.Dir != "NW" {
		t.Errorf("unexpected buoy forecast wind: %+v", resp.Hours[0].Wind)
	}
	if len(resp.Days) != 1 {
		t.Errorf("len(days) = %d, want 1", len(resp.Days))
	}

	rec404 := httptest.NewRecorder()
	r.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "/api/v1/buoys/not-valid!!!/forecast", nil))
	if rec404.Code != http.StatusNotFound {
		t.Errorf("invalid buoy status = %d, want 404", rec404.Code)
	}
}
