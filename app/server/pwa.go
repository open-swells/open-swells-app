package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io/fs"
	"math"
	"net/http"
	"strings"
	"sync"

	"github.com/gin-gonic/gin"
	webstatic "github.com/open-swells/open-swells-app/web/static"
)

// Progressive web app support: the install manifest, its icons, and a small
// service worker (web/static/sw.js) so a saved Favorites list opens like an
// app from the home screen.

const pwaThemeColor = "#0e0f12"

// pwaJSURL is the install-prompt script's URL, versioned by content like
// the theme stylesheet.
var pwaJSURL = fmt.Sprintf("/assets/pwa.js?v=%x", sha256.Sum256(webstatic.PWAJS))[:len("/assets/pwa.js?v=")+12]

type manifestIcon struct {
	Src     string `json:"src"`
	Sizes   string `json:"sizes"`
	Type    string `json:"type"`
	Purpose string `json:"purpose"`
}

func webManifest() gin.H {
	icons := []manifestIcon{}
	for _, size := range []int{192, 512} {
		src := fmt.Sprintf("/icons/icon-%d.png", size)
		dim := fmt.Sprintf("%dx%d", size, size)
		// The icon is full-bleed with the mark inside the maskable safe
		// zone, so one image serves both purposes.
		icons = append(icons,
			manifestIcon{Src: src, Sizes: dim, Type: "image/png", Purpose: "any"},
			manifestIcon{Src: src, Sizes: dim, Type: "image/png", Purpose: "maskable"},
		)
	}
	return gin.H{
		"id":               "/favorites",
		"name":             "OpenSwells",
		"short_name":       "OpenSwells",
		"description":      "Free 16-day surf forecasts for your saved beaches and buoys.",
		"start_url":        "/favorites",
		"scope":            "/",
		"display":          "standalone",
		"background_color": pwaThemeColor,
		"theme_color":      pwaThemeColor,
		"icons":            icons,
	}
}

// serviceWorkerVersion names the service worker's caches. It changes with
// every frontend build (the Vite manifest lists the hashed bundles) and with
// the worker's own source, so each deploy installs a new worker that drops
// the previous deploy's cached pages.
func serviceWorkerVersion(frontendManifest, workerSource []byte) string {
	h := sha256.New()
	h.Write(frontendManifest)
	h.Write([]byte{0})
	h.Write(workerSource)
	return hex.EncodeToString(h.Sum(nil))[:12]
}

func serviceWorkerSource() ([]byte, error) {
	manifest, err := fs.ReadFile(webstatic.FrontendDistFS, "dist/manifest.json")
	if err != nil {
		return nil, err
	}
	version := serviceWorkerVersion(manifest, webstatic.ServiceWorkerJS)
	return bytes.ReplaceAll(webstatic.ServiceWorkerJS, []byte("__OPENSWELLS_SW_VERSION__"), []byte(version)), nil
}

var (
	pwaIconOnce sync.Once
	pwaIcons    map[int][]byte
)

// pwaIcon returns the app icon as a PNG of the given size (180, 192 or 512).
func pwaIcon(size int) []byte {
	pwaIconOnce.Do(func() {
		pwaIcons = map[int][]byte{}
		for _, s := range []int{180, 192, 512} {
			var buf bytes.Buffer
			if err := png.Encode(&buf, drawPWAIcon(s)); err == nil {
				pwaIcons[s] = buf.Bytes()
			}
		}
	})
	return pwaIcons[size]
}

// drawPWAIcon draws the OpenSwells wave mark (the favicon's path,
// M4 20c4 0 4-4 8-4s4 4 8 4 4-4 8-4 in a 32-unit box) on the page
// background. The mark is scaled to sit inside the central 80% circle that
// maskable icons keep after cropping.
func drawPWAIcon(size int) *image.RGBA {
	bg := color.RGBA{0x0e, 0x0f, 0x12, 0xff}
	fg := color.RGBA{0x3b, 0x82, 0xf6, 0xff}
	img := image.NewRGBA(image.Rect(0, 0, size, size))
	for i := 0; i < len(img.Pix); i += 4 {
		img.Pix[i], img.Pix[i+1], img.Pix[i+2], img.Pix[i+3] = bg.R, bg.G, bg.B, bg.A
	}

	type pt struct{ x, y float64 }
	curves := [][4]pt{
		{{4, 20}, {8, 20}, {8, 16}, {12, 16}},
		{{12, 16}, {16, 16}, {16, 20}, {20, 20}},
		{{20, 20}, {24, 20}, {24, 16}, {28, 16}},
	}
	const scale = 0.62 // of the full box, keeps the stroke inside the safe zone
	unit := float64(size) / 32 * scale
	offset := float64(size) / 2
	toPx := func(p pt) pt { return pt{offset + (p.x-16)*unit, offset + (p.y-18)*unit} }

	var line []pt
	for _, c := range curves {
		for i := 0; i <= 24; i++ {
			t := float64(i) / 24
			u := 1 - t
			p := pt{
				u*u*u*c[0].x + 3*u*u*t*c[1].x + 3*u*t*t*c[2].x + t*t*t*c[3].x,
				u*u*u*c[0].y + 3*u*u*t*c[1].y + 3*u*t*t*c[2].y + t*t*t*c[3].y,
			}
			line = append(line, toPx(p))
		}
	}
	half := 3.0 / 2 * unit // stroke-width 3, round caps

	minX, minY, maxX, maxY := math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)
	for _, p := range line {
		minX, minY = math.Min(minX, p.x), math.Min(minY, p.y)
		maxX, maxY = math.Max(maxX, p.x), math.Max(maxY, p.y)
	}
	x0, x1 := int(minX-half-1), int(maxX+half+2)
	y0, y1 := int(minY-half-1), int(maxY+half+2)
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			cx, cy := float64(x)+0.5, float64(y)+0.5
			d := math.Inf(1)
			for i := 1; i < len(line); i++ {
				d = math.Min(d, segmentDistance(cx, cy, line[i-1].x, line[i-1].y, line[i].x, line[i].y))
			}
			cover := math.Max(0, math.Min(1, half+0.5-d))
			if cover == 0 {
				continue
			}
			o := img.PixOffset(x, y)
			mix := func(a, b uint8) uint8 { return uint8(math.Round(float64(a)*(1-cover) + float64(b)*cover)) }
			img.Pix[o], img.Pix[o+1], img.Pix[o+2] = mix(bg.R, fg.R), mix(bg.G, fg.G), mix(bg.B, fg.B)
		}
	}
	return img
}

func segmentDistance(px, py, ax, ay, bx, by float64) float64 {
	dx, dy := bx-ax, by-ay
	t := 0.0
	if l := dx*dx + dy*dy; l > 0 {
		t = math.Max(0, math.Min(1, ((px-ax)*dx+(py-ay)*dy)/l))
	}
	return math.Hypot(px-(ax+t*dx), py-(ay+t*dy))
}

// registerPWARoutes serves the manifest, icons, service worker and install
// prompt script. limit is the static-asset rate limiter.
func registerPWARoutes(router *gin.Engine, limit gin.HandlerFunc) error {
	worker, err := serviceWorkerSource()
	if err != nil {
		return fmt.Errorf("service worker: %w", err)
	}
	router.GET("/manifest.webmanifest", limit, func(c *gin.Context) {
		c.Header("Cache-Control", "public, max-age=86400")
		c.Header("Content-Type", "application/manifest+json; charset=utf-8")
		c.JSON(http.StatusOK, webManifest())
	})
	icon := func(size int) gin.HandlerFunc {
		return func(c *gin.Context) {
			data := pwaIcon(size)
			if data == nil {
				c.Status(http.StatusInternalServerError)
				return
			}
			c.Header("Cache-Control", "public, max-age=604800")
			c.Data(http.StatusOK, "image/png", data)
		}
	}
	router.GET("/icons/icon-192.png", limit, icon(192))
	router.GET("/icons/icon-512.png", limit, icon(512))
	router.GET("/apple-touch-icon.png", limit, icon(180))
	router.GET("/sw.js", limit, func(c *gin.Context) {
		// Browsers check for a new worker on navigation; never let an HTTP
		// cache hold an old one back.
		c.Header("Cache-Control", "no-cache")
		c.Data(http.StatusOK, "application/javascript; charset=utf-8", worker)
	})
	router.GET("/assets/pwa.js", limit, func(c *gin.Context) {
		if strings.HasPrefix(c.Request.URL.RawQuery, "v=") {
			c.Header("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			c.Header("Cache-Control", "public, max-age=3600")
		}
		c.Data(http.StatusOK, "application/javascript; charset=utf-8", webstatic.PWAJS)
	})
	return nil
}
