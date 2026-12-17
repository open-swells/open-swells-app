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
	"log"
	"net/http"
	"regexp"
	"strconv"
	"sync"

	"github.com/gin-gonic/gin"
	webstatic "github.com/open-swells/open-swells-app/web/static"
	"golang.org/x/image/vector"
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

// pwaIcon returns the app icon (the favicon, rasterised) as a PNG of the given size (180, 192 or 512).
func pwaIcon(size int) []byte {
	pwaIconOnce.Do(func() {
		pwaIcons = map[int][]byte{}
		for _, s := range []int{180, 192, 512} {
			var buf bytes.Buffer
			img, err := drawPWAIcon(s)
			if err != nil {
				log.Printf("pwa icon %d: %v", s, err)
				continue
			}
			if err := png.Encode(&buf, img); err == nil {
				pwaIcons[s] = buf.Bytes()
			}
		}
	})
	return pwaIcons[size]
}

// drawPWAIcon rasterises the favicon (web/static/favicon.svg) at the given
// size. The icon is a full-bleed map crop, so a maskable crop only trims the
// edges and one image serves both manifest purposes.
func drawPWAIcon(size int) (*image.RGBA, error) {
	fills, err := parseIconSVG(webstatic.FaviconSVG)
	if err != nil {
		return nil, err
	}
	img := image.NewRGBA(image.Rect(0, 0, size, size))
	scale := float32(size) / 32 // the favicon's viewBox is 0 0 32 32
	for _, f := range fills {
		r := vector.NewRasterizer(size, size)
		if err := tracePath(r, f.d, scale); err != nil {
			return nil, err
		}
		r.Draw(img, img.Bounds(), image.NewUniform(f.col), image.Point{})
	}
	return img, nil
}

type iconFill struct {
	col color.RGBA
	d   string
}

var iconPathRE = regexp.MustCompile(`<path fill="#([0-9a-fA-F]{6})" d="([^"]+)"`)

// parseIconSVG reads the favicon's filled paths in paint order. The favicon
// is hand-written to this shape: one fill colour and one path per element.
func parseIconSVG(svg []byte) ([]iconFill, error) {
	var out []iconFill
	for _, m := range iconPathRE.FindAllSubmatch(svg, -1) {
		rgb, err := hex.DecodeString(string(m[1]))
		if err != nil {
			return nil, err
		}
		out = append(out, iconFill{color.RGBA{rgb[0], rgb[1], rgb[2], 0xff}, string(m[2])})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("favicon has no filled paths")
	}
	return out, nil
}

var pathTokenRE = regexp.MustCompile(`[A-Za-z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?`)

// tracePath feeds SVG path data to r, scaled from viewBox units to pixels.
// It supports the commands the favicon uses: M L H V C Q Z, absolute and
// relative, with implicit repeats.
func tracePath(r *vector.Rasterizer, d string, scale float32) error {
	tokens := pathTokenRE.FindAllString(d, -1)
	var cmd byte
	var cx, cy, sx, sy float32
	i := 0
	num := func() (float32, error) {
		if i >= len(tokens) {
			return 0, fmt.Errorf("path %q ends mid-command", d)
		}
		v, err := strconv.ParseFloat(tokens[i], 32)
		i++
		return float32(v), err
	}
	// pts reads n coordinate pairs, relative to the current point for
	// lowercase commands, and returns them scaled to pixels.
	pts := func(n int, rel bool) ([]float32, error) {
		out := make([]float32, 0, 2*n)
		for k := 0; k < n; k++ {
			x, err := num()
			if err != nil {
				return nil, err
			}
			y, err := num()
			if err != nil {
				return nil, err
			}
			if rel {
				x, y = x+cx, y+cy
			}
			out = append(out, x, y)
		}
		return out, nil
	}
	for i < len(tokens) {
		if t := tokens[i]; len(t) == 1 && (t[0]|0x20) >= 'a' && (t[0]|0x20) <= 'z' {
			cmd = t[0]
			i++
			if cmd == 'Z' || cmd == 'z' {
				r.ClosePath()
				cx, cy = sx, sy
				continue
			}
		}
		rel := cmd >= 'a'
		switch cmd | 0x20 {
		case 'm':
			p, err := pts(1, rel)
			if err != nil {
				return err
			}
			cx, cy, sx, sy = p[0], p[1], p[0], p[1]
			r.MoveTo(cx*scale, cy*scale)
			cmd -= 'M' - 'L' // further pairs after a move are lines (M→L, m→l)
		case 'l':
			p, err := pts(1, rel)
			if err != nil {
				return err
			}
			cx, cy = p[0], p[1]
			r.LineTo(cx*scale, cy*scale)
		case 'h', 'v':
			v, err := num()
			if err != nil {
				return err
			}
			switch {
			case cmd == 'H':
				cx = v
			case cmd == 'h':
				cx += v
			case cmd == 'V':
				cy = v
			default:
				cy += v
			}
			r.LineTo(cx*scale, cy*scale)
		case 'q':
			p, err := pts(2, rel)
			if err != nil {
				return err
			}
			r.QuadTo(p[0]*scale, p[1]*scale, p[2]*scale, p[3]*scale)
			cx, cy = p[2], p[3]
		case 'c':
			p, err := pts(3, rel)
			if err != nil {
				return err
			}
			r.CubeTo(p[0]*scale, p[1]*scale, p[2]*scale, p[3]*scale, p[4]*scale, p[5]*scale)
			cx, cy = p[4], p[5]
		default:
			return fmt.Errorf("path %q: unsupported command %q", d, string(cmd))
		}
	}
	return nil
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
		c.Header("Cache-Control", versionedAssetCacheControl(c.Request.URL.RawQuery, pwaJSURL))
		c.Data(http.StatusOK, "application/javascript; charset=utf-8", webstatic.PWAJS)
	})
	return nil
}
