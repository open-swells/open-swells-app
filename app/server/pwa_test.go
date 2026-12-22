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
		// Black on white: storm frame top-left, land bottom-right.
		for _, p := range [][2]int{{0, 0}, {size - 2, size - 2}} {
			if r, g, b, a := img.At(p[0], p[1]).RGBA(); r>>8 > 40 || g>>8 > 40 || b>>8 > 40 || a != 0xffff {
				t.Errorf("%s at %v is not opaque black", path, p)
			}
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
		`<link rel="icon" href="/favicon.svg" type="image/svg+xml">`,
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
