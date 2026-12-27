package main

import (
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestV1BulkForecastHandler(t *testing.T) {
	gin.SetMode(gin.TestMode)
	prevTree, prevSnaps := regionTree, spotSnapshots
	t.Cleanup(func() { regionTree, spotSnapshots = prevTree, prevSnaps })

	regionTree = NewRegionTree([]Spot{
		{ID: "mundaka", Name: "Mundaka", Region: "Spain, Pais Vasco"},
		{ID: "pantin", Name: "Pantin", Region: "Spain, Galicia"},
		{ID: "arrifana", Name: "Arrifana", Region: "Portugal, Algarve"},
		{ID: "hossegor", Name: "Hossegor", Region: "France"},
	})
	builtAt := time.Now()
	spotSnapshots = &spotSnapshotStore{
		run:     "20260720_00Z",
		builtAt: builtAt,
		data: SnapshotSet{
			"mundaka": {
				Surf: "3–4ft", SurfHiFt: 4, Rating: "good", Score: 78, SwellDir: "290",
				TimeZone: "Europe/Madrid",
				Days: []ForecastSummary{
					{Date: "2026-07-20", Condition: "good", WaveHeight: "3–4ft"},
					{Date: "2026-07-21", Condition: "fair", WaveHeight: "2–3ft"},
					{Date: "2026-07-22", Condition: "poor", WaveHeight: "1–2ft"},
				},
			},
			"arrifana": {Days: []ForecastSummary{{Date: "2026-07-20"}}},
		},
	}

	r := gin.New()
	v1 := r.Group("/api/v1", publicCORS())
	v1.GET("/spots/forecasts", v1BulkForecastHandler("https://openswells.com"))
	// Registered as in main: the static path must win over the slug routes.
	v1.GET("/spots/:slug/forecast", func(c *gin.Context) { c.Status(http.StatusTeapot) })
	get := func(query string, gzipped bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/spots/forecasts"+query, nil)
		if gzipped {
			req.Header.Set("Accept-Encoding", "gzip")
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec
	}

	// Overlapping regions, with a trailing comma and mixed case.
	rec := get("?region=Spain,portugal/algarve,spain/galicia,&days=2", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	var resp V1BulkForecastResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	byID := map[string]V1BulkSpot{}
	for _, s := range resp.Spots {
		byID[s.ID] = s
	}
	if resp.SpotCount != 3 || len(resp.Spots) != 3 || len(byID) != 3 {
		t.Fatalf("want 3 distinct spots, got %+v", resp.Spots)
	}
	if resp.ForecastStart != "20260720_00Z" || resp.GeneratedAt != builtAt.UTC().Format(time.RFC3339) || resp.Model != defaultModelID {
		t.Errorf("unexpected header: %+v", resp)
	}
	m := byID["mundaka"]
	if !m.ForecastAvailable || m.Current == nil || m.Current.Rating != "good" || m.Current.SwellDir != "WNW" || m.TimeZone != "Europe/Madrid" {
		t.Errorf("unexpected mundaka: %+v", m)
	}
	if len(m.Days) != 2 || m.Days[1].Date != "2026-07-21" {
		t.Errorf("days=2 not respected: %+v", m.Days)
	}
	if a := byID["arrifana"]; !a.ForecastAvailable || a.Current != nil || len(a.Days) != 1 {
		t.Errorf("unexpected arrifana: %+v", a)
	}
	if p := byID["pantin"]; p.ForecastAvailable || p.Current != nil || p.Days == nil || len(p.Days) != 0 {
		t.Errorf("spot without a snapshot should be listed as unavailable: %+v", p)
	}

	// Gzip carries the same document.
	rec = get("?region=spain", true)
	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatal("response not gzipped")
	}
	zr, err := gzip.NewReader(rec.Body)
	if err != nil {
		t.Fatal(err)
	}
	resp = V1BulkForecastResponse{}
	if err := json.NewDecoder(zr).Decode(&resp); err != nil || resp.SpotCount != 2 {
		t.Errorf("gzip decode: %v, %+v", err, resp)
	}

	for query, want := range map[string]int{
		"":                         http.StatusBadRequest,
		"?region=,":                http.StatusBadRequest,
		"?region=spain&days=0":     http.StatusBadRequest,
		"?region=spain&days=8":     http.StatusBadRequest,
		"?region=spain&days=x":     http.StatusBadRequest,
		"?region=spain&model=sfno": http.StatusBadRequest,
		"?region=spain,atlantis":   http.StatusNotFound,
		"?region=spain&model=noaa": http.StatusOK,
	} {
		if got := get(query, false).Code; got != want {
			t.Errorf("%q status = %d, want %d", query, got, want)
		}
	}

	spotSnapshots.builtAt = time.Now().Add(-snapshotMaxAge - time.Minute)
	rec = get("?region=spain", false)
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") == "" || rec.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("stale snapshots: status = %d, headers = %v", rec.Code, rec.Header())
	}
}

func TestV1RegionsHandler(t *testing.T) {
	gin.SetMode(gin.TestMode)
	store, err := NewSpotStore(filepath.Join("..", "data", "spots.json"))
	if err != nil {
		t.Fatal(err)
	}
	tree := NewRegionTree(store.All())
	r := gin.New()
	r.GET("/api/v1/regions", v1RegionsHandler(tree, "https://openswells.com"))
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/regions", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
	var regions []V1Region
	if err := json.Unmarshal(rec.Body.Bytes(), &regions); err != nil {
		t.Fatal(err)
	}
	if len(regions) != len(tree.All()) {
		t.Errorf("listed %d regions, want %d", len(regions), len(tree.All()))
	}
	byID := map[string]V1Region{}
	for _, region := range regions {
		if _, ok := byID[region.Parent]; region.Parent != "" && !ok {
			t.Errorf("%s listed before its parent %q", region.ID, region.Parent)
		}
		byID[region.ID] = region
		// Every listed ID must work as the bulk endpoint's region.
		if _, spots, err := regionSpots(tree, region.ID); err != nil || len(spots) != region.SpotCount {
			t.Errorf("%s: bulk lookup gave %d spots, want %d (%v)", region.ID, len(spots), region.SpotCount, err)
		}
	}
	algarve := byID["portugal/algarve"]
	if algarve.Name != "Algarve" || algarve.Parent != "portugal" || algarve.URL != "https://openswells.com/surf-forecasts/portugal/algarve" {
		t.Errorf("unexpected algarve: %+v", algarve)
	}
	if b := algarve.Bounds; b.MinLat < 36 || b.MaxLat > 38 || b.MinLon < -10 || b.MaxLon > -7 || b.MinLon >= b.MaxLon {
		t.Errorf("unexpected algarve bounds: %+v", b)
	}

	// A region across the antimeridian wraps instead of spanning the globe.
	r.GET("/wrap", v1RegionsHandler(NewRegionTree([]Spot{
		{ID: "west", Name: "West", Region: "Atoll", Lat: -17, Lon: 178},
		{ID: "east", Name: "East", Region: "Atoll", Lat: -16, Lon: -179},
	}), ""))
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/wrap", nil))
	regions = nil
	if err := json.Unmarshal(rec.Body.Bytes(), &regions); err != nil || len(regions) != 1 {
		t.Fatalf("wrap: %v, %+v", err, regions)
	}
	if want := (V1Bounds{MinLat: -17, MaxLat: -16, MinLon: 178, MaxLon: -179}); regions[0].Bounds != want {
		t.Errorf("wrap bounds = %+v, want %+v", regions[0].Bounds, want)
	}
}
