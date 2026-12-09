package main

import (
	"bytes"
	"encoding/json"
	"image/png"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func pwaRouter(t *testing.T) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)
	r := gin.New()
	if err := registerPWARoutes(r, func(c *gin.Context) { c.Next() }); err != nil {
		t.Fatal(err)
	}
	return r
}

func get(r http.Handler, path string) *httptest.ResponseRecorder {
	resp := httptest.NewRecorder()
	r.ServeHTTP(resp, httptest.NewRequest(http.MethodGet, path, nil))
	return resp
}

func TestWebManifest(t *testing.T) {
	resp := get(pwaRouter(t), "/manifest.webmanifest")
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d", resp.Code)
	}
	if ct := resp.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/manifest+json") {
		t.Errorf("Content-Type = %q", ct)
	}
	var m struct {
		Name, StartURL, Display, ThemeColor, BackgroundColor string
		Icons                                                []manifestIcon
	}
	raw := resp.Body.Bytes()
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	_ = json.Unmarshal(raw, &fields)
	if fields["name"] != "OpenSwells" || fields["start_url"] != "/favorites" || fields["display"] != "standalone" ||
		fields["theme_color"] != "#0e0f12" || fields["background_color"] != "#0e0f12" {
		t.Errorf("manifest = %s", raw)
	}
	maskable := map[string]bool{}
	for _, icon := range m.Icons {
		if icon.Purpose == "maskable" {
			maskable[icon.Sizes] = true
		}
	}
	if !maskable["192x192"] || !maskable["512x512"] {
		t.Errorf("manifest lacks 192 and 512 maskable icons: %+v", m.Icons)
	}
}

func TestPWAIcons(t *testing.T) {
	r := pwaRouter(t)
	for path, size := range map[string]int{"/icons/icon-192.png": 192, "/icons/icon-512.png": 512, "/apple-touch-icon.png": 180} {
		resp := get(r, path)
		if resp.Code != http.StatusOK || resp.Header().Get("Content-Type") != "image/png" {
			t.Fatalf("%s: status %d, type %q", path, resp.Code, resp.Header().Get("Content-Type"))
		}
		img, err := png.Decode(bytes.NewReader(resp.Body.Bytes()))
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if b := img.Bounds(); b.Dx() != size || b.Dy() != size {
			t.Fatalf("%s is %v, want %dx%d", path, b, size, size)
		}
		// Full-bleed background in the corner, wave stroke in the middle.
		if r, g, b, _ := img.At(0, 0).RGBA(); r>>8 != 0x0e || g>>8 != 0x0f || b>>8 != 0x12 {
			t.Errorf("%s corner = %x %x %x, want the page background", path, r>>8, g>>8, b>>8)
		}
		var blue int
		for y := 0; y < size; y++ {
			for x := 0; x < size; x++ {
				if _, _, b, _ := img.At(x, y).RGBA(); b>>8 > 0xc0 {
					blue++
					// The mark stays inside the maskable safe zone (80% circle).
					dx, dy := float64(x)-float64(size)/2, float64(y)-float64(size)/2
					if dx*dx+dy*dy > (0.4*float64(size))*(0.4*float64(size)) {
						t.Fatalf("%s: mark pixel (%d,%d) is outside the maskable safe zone", path, x, y)
					}
				}
			}
		}
		if blue == 0 {
			t.Errorf("%s has no wave mark", path)
		}
	}
}

func TestServiceWorkerIsVersionedAndUncached(t *testing.T) {
	resp := get(pwaRouter(t), "/sw.js")
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d", resp.Code)
	}
	if cc := resp.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("Cache-Control = %q, want no-cache", cc)
	}
	body := resp.Body.String()
	if strings.Contains(body, "__OPENSWELLS_SW_VERSION__") {
		t.Error("service worker version placeholder was not replaced")
	}
	for _, want := range []string{"/api/", "/__/", "Authorization", "const ASSET_CACHE = `${PREFIX}assets`;"} {
		if !strings.Contains(body, want) {
			t.Errorf("service worker is missing %q", want)
		}
	}

	if a, b := serviceWorkerVersion([]byte("one"), []byte("sw")), serviceWorkerVersion([]byte("two"), []byte("sw")); a == b {
		t.Error("service worker version does not change with the frontend manifest")
	}

	r := pwaRouter(t)
	if cc := get(r, pwaJSURL).Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Errorf("current pwa.js Cache-Control = %q, want immutable", cc)
	}
	if cc := get(r, "/assets/pwa.js?v=stale").Header().Get("Cache-Control"); strings.Contains(cc, "immutable") {
		t.Errorf("stale pwa.js Cache-Control = %q, should not be immutable", cc)
	}
}

func TestPagesLinkPWAMetadata(t *testing.T) {
	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))
	var buf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&buf, "pwameta", nil); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`<link rel="manifest" href="/manifest.webmanifest">`,
		`<link rel="apple-touch-icon" href="/apple-touch-icon.png">`,
		`apple-mobile-web-app-capable`,
		pwaJSURL,
	} {
		if !strings.Contains(buf.String(), want) {
			t.Errorf("pwameta is missing %q", want)
		}
	}

	// Every full page includes it (the embeddable widget is not an app page).
	for _, name := range []string{"landing.html", "app_shell.html", "spot.html", "buoy.html", "beach.html", "region.html", "about.html", "research.html", "elnino.html", "developers.html"} {
		page := tmpl.Lookup(name)
		if page == nil {
			t.Fatalf("no template %s", name)
		}
		if !strings.Contains(page.Tree.Root.String(), `{{template "pwameta"}}`) {
			t.Errorf("%s does not include pwameta", name)
		}
	}
}
