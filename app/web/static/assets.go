// Package webstatic contains browser assets that must always be deployed with
// the application binary.
package webstatic

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
)

// FirebaseAuthJS is embedded so the authentication bootstrap cannot go
// missing when the server is deployed without a matching web/static tree.
//
//go:embed firebase-auth.js
var FirebaseAuthJS []byte

// ThemeCSS carries the shared design tokens and primitives every page links.
// It is embedded for the same reason as the auth bootstrap: a deploy without
// it would render every page unstyled.
//
//go:embed theme.css
var ThemeCSS []byte

// PagesCSS is the purged Tailwind stylesheet for the server-rendered pages
// (landing, spot, buoy, beach), built from the templates by
// `npm --prefix web/frontend run build:pages`. It replaces the Tailwind Play
// CDN, which compiled the same CSS in every visitor's browser.
//
//go:embed pages.css
var PagesCSS []byte

// UnitsJS is the shared imperial/metric display-unit toggle and converters
// every page loads before its own scripts.
//
//go:embed units.js
var UnitsJS []byte

// EventsJS is the first-party analytics beacon (window.osTrack) every page
// loads through the analytics component; it posts to /api/e.
//
//go:embed events.js
var EventsJS []byte

// ServiceWorkerJS is the offline/cache worker served at /sw.js. The server
// replaces __OPENSWELLS_SW_VERSION__ with a per-deploy version.
//
//go:embed sw.js
var ServiceWorkerJS []byte

// FaviconSVG is the site icon: a crop of the swell-height contour map with a
// stretch of coastline. It is served at /favicon.svg and /favicon.ico, and
// rasterised for the install (PWA) and Apple touch icons.
//
//go:embed favicon.svg
var FaviconSVG []byte

// brandFS holds the black and white logo files. The PNG exports and reference
// sheets next to them stay in the repository only; see brand/README.md.
//
//go:embed brand/*.svg brand/patterns/*.svg
var brandFS embed.FS

// PWAJS registers the service worker and shows the install prompt.
//
//go:embed pwa.js
var PWAJS []byte

// FrontendDistFS holds the compiled SolidJS + Vite frontend bundle for the
// interactive Map and Favorites shell, embedded into the Go binary so the
// production server needs no Node.js runtime or separate static deploy step.
//
//go:embed dist
var FrontendDistFS embed.FS

// FrontendEntry describes the hashed entry assets from Vite's manifest.json.
type FrontendEntry struct {
	JS  string
	CSS []string
}

type viteManifestEntry struct {
	File    string   `json:"file"`
	CSS     []string `json:"css"`
	IsEntry bool     `json:"isEntry"`
}

// FrontendAssets reads the embedded Vite manifest and returns the public URLs
// under /assets/dist/ for the entry JS and CSS bundles.
func FrontendAssets() (FrontendEntry, error) {
	raw, err := fs.ReadFile(FrontendDistFS, "dist/manifest.json")
	if err != nil {
		return FrontendEntry{}, fmt.Errorf("read frontend manifest: %w", err)
	}
	var manifest map[string]viteManifestEntry
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return FrontendEntry{}, fmt.Errorf("parse frontend manifest: %w", err)
	}
	entry, ok := manifest["src/main.tsx"]
	if !ok {
		for _, candidate := range manifest {
			if candidate.IsEntry {
				entry = candidate
				ok = true
				break
			}
		}
	}
	if !ok || entry.File == "" {
		return FrontendEntry{}, fmt.Errorf("frontend manifest has no entry point")
	}
	out := FrontendEntry{
		JS: "/assets/dist/" + entry.File,
	}
	for _, css := range entry.CSS {
		out.CSS = append(out.CSS, "/assets/dist/"+css)
	}
	return out, nil
}

// BrandSubFS returns the embedded brand SVGs rooted at the brand/ directory.
func BrandSubFS() (fs.FS, error) {
	return fs.Sub(brandFS, "brand")
}

// FrontendSubFS returns the embedded dist/ directory rooted at its contents.
func FrontendSubFS() (fs.FS, error) {
	return fs.Sub(FrontendDistFS, "dist")
}
