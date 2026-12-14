package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestSpotDetailHandlerNotFound(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/api/detail/spot/:slug", spotDetailHandler(t.TempDir(), NewSurfZoneStore(nil, nil), "https://openswells.com"))

	req := httptest.NewRequest(http.MethodGet, "/api/detail/spot/does-not-exist", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
}

func TestSpotDetailHandlerReturnsSpotJSON(t *testing.T) {
	gin.SetMode(gin.TestMode)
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
	r.GET("/api/detail/spot/:slug", publicCORS(), spotDetailHandler(t.TempDir(), NewSurfZoneStore(nil, nil), "https://openswells.com"))

	req := httptest.NewRequest(http.MethodGet, "/api/detail/spot/ocean-beach", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", w.Code, w.Body.String())
	}
	if got := w.Header().Get("Access-Control-Allow-Origin"); got != "*" {
		t.Errorf("CORS header = %q, want *", got)
	}
	var resp SpotDetailResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if resp.Kind != "spot" || resp.ID != "ocean-beach" || resp.Name != "Ocean Beach" {
		t.Errorf("unexpected response header fields: %+v", resp)
	}
	if resp.FullPageURL != "/surf-spots/ocean-beach" || resp.ShareURL != "https://openswells.com/surf-spots/ocean-beach" {
		t.Errorf("unexpected URLs: full=%q share=%q", resp.FullPageURL, resp.ShareURL)
	}
}

func TestBuoyDetailHandlerInvalidID(t *testing.T) {
	gin.SetMode(gin.TestMode)
	prevStations := stationStore
	stationStore = &StationStore{}
	t.Cleanup(func() { stationStore = prevStations })

	r := gin.New()
	r.GET("/api/detail/buoy/:stationId", buoyDetailHandler(NewCache(time.Hour), "https://openswells.com"))

	req := httptest.NewRequest(http.MethodGet, "/api/detail/buoy/not-a-valid-station!!!", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
}
