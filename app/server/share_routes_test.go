package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

// useLand loads the real land polygons for a test, restoring the previous
// store afterwards.
func useLand(t *testing.T) {
	t.Helper()
	store, err := LoadLandStore(filepath.Join("..", "data", "land_10m.bin.gz"))
	if err != nil {
		t.Skipf("land data unavailable: %v", err)
	}
	prev := landStore
	landStore = store
	t.Cleanup(func() { landStore = prev })
}

func TestSpotExposureMapImage(t *testing.T) {
	useLand(t)
	_, spot := setupEmbedTestStore(t)
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/surf-spots/:slug/exposure.png", spotExposureMapHandler())

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/surf-spots/"+spot.ID+"/exposure.png", nil))
	if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("got %d %q", w.Code, w.Header().Get("Content-Type"))
	}
	if cc := w.Header().Get("Cache-Control"); !strings.Contains(cc, "max-age=604800") {
		t.Errorf("Cache-Control = %q", cc)
	}
	if w.Body.Len() > 40_000 {
		t.Errorf("exposure map is %d bytes; it should stay a small thumbnail", w.Body.Len())
	}
	img, err := png.Decode(bytes.NewReader(w.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	if b := img.Bounds(); b.Dx() != exposurePx || b.Dy() != exposurePx {
		t.Errorf("size %v", b)
	}
	// A surf spot sits on a coast: the square holds both land and water.
	var land, water int
	for y := 0; y < exposurePx; y += 8 {
		for x := 0; x < exposurePx; x += 8 {
			r, _, _, _ := img.At(x, y).RGBA()
			switch uint8(r >> 8) {
			case exposureLand.R:
				land++
			case exposureWater.R:
				water++
			}
		}
	}
	if land == 0 || water == 0 {
		t.Errorf("expected land and water around %s, got %d land and %d water samples", spot.ID, land, water)
	}

	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/surf-spots/no-such-spot/exposure.png", nil))
	if w.Code != http.StatusNotFound {
		t.Errorf("unknown spot: got %d", w.Code)
	}
}

// The exposure map is a static image now; no page loads MapLibre for it.
func TestSpotReportExposureMapIsAnImage(t *testing.T) {
	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))
	data := SpotPageData{
		SpotName: "Test Spot", TimeZone: "UTC", HasForecast: true, HasReport: true, HasExposure: true,
		ForecastData: ForecastData{Date: "2026072000", Forecast: []ForecastRow{{
			Date: "20 00", Time: time.Date(2026, 7, 20, 0, 0, 0, 0, time.UTC), PrimaryWaveHeight: "0.9",
		}}},
		ExposureMapURL: "/surf-spots/test-spot/exposure.png",
		Exposure:       SpotExposure{ArcPath: "M50 50 L60 40 Z"},
	}
	var page bytes.Buffer
	if err := tmpl.ExecuteTemplate(&page, "spot.html", data); err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(page.Bytes(), []byte(`<img class="exposure-basemap" src="/surf-spots/test-spot/exposure.png"`)) {
		t.Error("spot page does not show the server-drawn exposure map")
	}
	if bytes.Contains(page.Bytes(), []byte("maplibre")) {
		t.Error("spot page still loads MapLibre")
	}
}

func TestSpotsNearbyAPI(t *testing.T) {
	store, spot := setupEmbedTestStore(t)
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/api/spots-nearby", store.nearbyHandler(""))

	get := func(query string) (*httptest.ResponseRecorder, []NearMeSpot) {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/spots-nearby?"+query, nil))
		var body struct{ Spots []NearMeSpot }
		_ = json.Unmarshal(w.Body.Bytes(), &body)
		return w, body.Spots
	}

	w, spots := get(fmt.Sprintf("lat=%.2f&lon=%.2f&limit=3", spot.Lat, spot.Lon))
	if w.Code != http.StatusOK || len(spots) != 3 {
		t.Fatalf("got %d with %d spots: %s", w.Code, len(spots), w.Body.String())
	}
	if spots[0].ID != spot.ID || spots[0].Rating != "good" || spots[0].Surf != "3–4ft" {
		t.Errorf("nearest spot = %+v, want %s rated good at 3–4ft", spots[0], spot.ID)
	}
	for i := 1; i < len(spots); i++ {
		if spots[i].DistanceMi < spots[i-1].DistanceMi {
			t.Errorf("spots out of distance order: %+v", spots)
		}
	}
	if _, spots := get(fmt.Sprintf("lat=%f&lon=%f&limit=500", spot.Lat, spot.Lon)); len(spots) != nearMeMax {
		t.Errorf("limit not capped: %d spots", len(spots))
	}
	for _, bad := range []string{"", "lat=91&lon=0", "lat=abc&lon=1", "lat=10"} {
		if w, _ := get(bad); w.Code != http.StatusBadRequest {
			t.Errorf("%q: got %d", bad, w.Code)
		}
	}
}

func TestCardDay(t *testing.T) {
	spot := Spot{ID: "x", Lat: 21.64, Lon: -158.06, TimeZone: "Pacific/Honolulu"}
	now := time.Date(2026, 12, 8, 20, 0, 0, 0, time.UTC) // Dec 8, 10am in Honolulu
	for day, want := range map[string]string{
		"2026-12-09": "2026-12-09", // tomorrow
		"2026-12-24": "2026-12-24", // the forecast's last day
		"2026-12-08": "",           // today is "now"
		"2026-12-25": "",           // past the forecast
		"2026-12-01": "",
		"12/09/2026": "",
		"":           "",
	} {
		got, at := cardDay(spot, day, now)
		if got != want {
			t.Errorf("cardDay(%q) = %q, want %q", day, got, want)
		}
		if want == "" && !at.Equal(now) {
			t.Errorf("cardDay(%q) shows %v, want now", day, at)
		}
		if want != "" && at.In(spotLocation(spot)).Hour() != 12 {
			t.Errorf("cardDay(%q) shows %v, want the spot's midday", day, at)
		}
	}
	// DST spring-forward and fall-back days still target local 12:00 midday.
	dstSpot := Spot{ID: "ca", Lat: 33.1, Lon: -117.3, TimeZone: "America/Los_Angeles"}
	for _, tc := range []struct {
		now time.Time
		day string
	}{
		{time.Date(2026, 3, 7, 20, 0, 0, 0, time.UTC), "2026-03-08"},
		{time.Date(2026, 10, 31, 20, 0, 0, 0, time.UTC), "2026-11-01"},
	} {
		got, at := cardDay(dstSpot, tc.day, tc.now)
		if got != tc.day || at.In(spotLocation(dstSpot)).Hour() != 12 {
			t.Errorf("DST cardDay(%q) = (%q, %v), want local 12:00", tc.day, got, at.In(spotLocation(dstSpot)))
		}
	}
	if p := SpotCardPath("", "waimea-bay", "2026-12-09"); p != "/surf-spots/waimea-bay/card.jpg?day=2026-12-09" {
		t.Errorf("SpotCardPath = %q", p)
	}
	if p := SpotCardPath("", "waimea-bay", ""); p != "/surf-spots/waimea-bay/card.jpg" {
		t.Errorf("SpotCardPath = %q", p)
	}
}

// A spot card names the spot and gives its surf, rating and wind, then
// draws a full-size JPEG even without a heatmap frame.
func TestSpotCardContent(t *testing.T) {
	_, spot := setupEmbedTestStore(t)
	info := spotCardContent("", spot, "", time.Now())
	p := info.Panel
	if p.Title == "" || p.Label != "SURF NOW" || p.Big != "3–4 ft" || p.Rating != "good" {
		t.Errorf("panel = %+v", p)
	}
	if len(p.Lines) != 1 || p.Lines[0] != "Wind 6 mph from the E" {
		t.Errorf("wind line = %q", p.Lines)
	}
	if !strings.HasPrefix(p.Footer, "openswells.com") {
		t.Errorf("footer = %q", p.Footer)
	}
	// Without a forecast the day can't be shown, so the card stays on now.
	if day := spotCardContent("", spot, "2026-12-09", time.Now()); day.Day != "" || day.Panel.Label != "SURF NOW" {
		t.Errorf("day without a forecast = %+v", day)
	}
	body, err := renderSpotCard(nil, spot, p, nil)
	if err != nil {
		t.Fatal(err)
	}
	img, err := jpeg.Decode(bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if b := img.Bounds(); b.Dx() != cardW || b.Dy() != cardH {
		t.Errorf("card size %v", b)
	}
}
