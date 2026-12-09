package main

import (
	"bytes"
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
