package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"net/http"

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
		// The icon is full-bleed, so a maskable crop only trims the edges
		// and one image serves both purposes.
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

// registerBrandRoutes serves the logos in web/static/brand.
func registerBrandRoutes(router *gin.Engine, limit gin.HandlerFunc) {
	router.GET("/assets/brand/:name", limit, func(c *gin.Context) {
		data, err := webstatic.BrandFS.ReadFile("brand/" + c.Param("name"))
		if err != nil {
			c.Status(http.StatusNotFound)
			return
		}
		c.Header("Cache-Control", "public, max-age=86400")
		c.Data(http.StatusOK, "image/svg+xml", data)
	})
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
			data, err := webstatic.IconsFS.ReadFile(fmt.Sprintf("icons/icon-%d.png", size))
			if err != nil {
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
