package main

import (
	"bytes"
	"encoding/xml"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestCanonicalSiteURL(t *testing.T) {
	got, err := canonicalSiteURL("https://openswells.com/")
	if err != nil || got != "https://openswells.com" {
		t.Fatalf("canonicalSiteURL = %q, %v", got, err)
	}
	for _, invalid := range []string{"openswells.com", "ftp://openswells.com", "https://openswells.com/app"} {
		if _, err := canonicalSiteURL(invalid); err == nil {
			t.Errorf("canonicalSiteURL(%q) unexpectedly succeeded", invalid)
		}
	}
}

func TestSpotSEOIdentitiesAreUnique(t *testing.T) {
	store, err := NewSpotStore(filepath.Join("..", "data", "spots.json"))
	if err != nil {
		t.Fatal(err)
	}
	titles := make(map[string]string, store.Count())
	descriptions := make(map[string]string, store.Count())
	canonicals := make(map[string]string, store.Count())
	headings := make(map[string]string, store.Count())
	for _, spot := range store.All() {
		seo := spotSEOPage("https://openswells.com", store, spot, nil)
		values := []struct {
			kind  string
			value string
			seen  map[string]string
		}{
			{"title", seo.Title, titles}, {"description", seo.Description, descriptions},
			{"canonical", seo.Canonical, canonicals}, {"H1", seo.OpenGraphTitle, headings},
		}
		for _, value := range values {
			if previous, exists := value.seen[value.value]; exists {
				t.Errorf("duplicate %s for %s and %s: %q", value.kind, previous, spot.ID, value.value)
			}
			value.seen[value.value] = spot.ID
		}
		if !strings.HasSuffix(seo.Canonical, "/surf-spots/"+spot.ID) {
			t.Errorf("canonical for %s = %q", spot.ID, seo.Canonical)
		}
	}
}

func TestSEOIndexAndRobots(t *testing.T) {
	store, err := NewSpotStore(filepath.Join("..", "data", "spots.json"))
	if err != nil {
		t.Fatal(err)
	}
	staticDir := t.TempDir()
	metadata := `{"forecast_start":"20261116_12Z","timestamp":"2026-11-16T21:35:13.485817+00:00"}`
	if err := os.WriteFile(filepath.Join(staticDir, "metadata.json"), []byte(metadata), 0o600); err != nil {
		t.Fatal(err)
	}
	stations := &StationStore{
		active: []BuoyLocation{
			{StationID: "46026", Name: "San Francisco, CA", Latitude: 37.75, Longitude: -122.84},
			{StationID: "46221", Name: "Santa Monica Bay, CA", Latitude: 33.86, Longitude: -118.64},
		},
	}
	index, err := NewSEOIndex("https://openswells.com", store, NewRegionTree(store.All()), stations, staticDir)
	if err != nil {
		t.Fatal(err)
	}
	xmlDocs, err := index.documents()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(index.robots, []byte("User-agent: OAI-SearchBot\nAllow: /\n")) ||
		!bytes.Contains(index.robots, []byte("Disallow: /api/")) ||
		!bytes.Contains(index.robots, []byte("Sitemap: https://openswells.com/sitemap.xml")) {
		t.Fatalf("unexpected robots.txt:\n%s", index.robots)
	}
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/robots.txt", index.handleRobots)
	router.GET("/sitemap.xml", index.handleSitemapIndex)
	router.GET("/sitemaps/:name", index.handleSitemap)
	for _, path := range []string{"/robots.txt", "/sitemap.xml", "/sitemaps/pages.xml", "/sitemaps/regions.xml", "/sitemaps/spots-1.xml", "/sitemaps/buoys.xml"} {
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
		if response.Code != http.StatusOK {
			t.Errorf("%s status = %d", path, response.Code)
		}
	}

	var sitemapRoot sitemapIndexDocument
	if err := xml.Unmarshal(xmlDocs["sitemap.xml"], &sitemapRoot); err != nil {
		t.Fatal(err)
	}
	if len(sitemapRoot.Sitemaps) != 6 {
		t.Errorf("sitemap index has %d children, want 6", len(sitemapRoot.Sitemaps))
	}
	// Every page shows the current forecast: lastmod is the run's publish time.
	const wantLastMod = "2026-11-16T21:35:13Z"
	for _, child := range sitemapRoot.Sitemaps {
		if child.LastMod != wantLastMod {
			t.Errorf("sitemap %s lastmod = %q, want %q", child.Loc, child.LastMod, wantLastMod)
		}
	}
	var regionSet sitemapURLSet
	if err := xml.Unmarshal(xmlDocs["regions.xml"], &regionSet); err != nil {
		t.Fatal(err)
	}
	if len(regionSet.URLs) == 0 || regionSet.URLs[0].LastMod != wantLastMod {
		t.Errorf("regions.xml = %d URLs, first %+v", len(regionSet.URLs), regionSet.URLs)
	}
	for _, item := range regionSet.URLs {
		if !strings.HasPrefix(item.Loc, "https://openswells.com/surf-forecasts/") {
			t.Errorf("unexpected region URL %s", item.Loc)
		}
	}

	allLocations := make(map[string]bool)
	spotCount := 0
	for name, document := range xmlDocs {
		var root struct{ XMLName xml.Name }
		if err := xml.Unmarshal(document, &root); err != nil {
			t.Fatalf("%s is invalid XML: %v", name, err)
		}
		if !strings.HasPrefix(string(document), xml.Header) {
			t.Errorf("%s is missing XML declaration", name)
		}
		if !strings.HasPrefix(name, "spots-") {
			continue
		}
		var set sitemapURLSet
		if err := xml.Unmarshal(document, &set); err != nil {
			t.Fatal(err)
		}
		if len(set.URLs) > spotSitemapSize {
			t.Errorf("%s has %d URLs", name, len(set.URLs))
		}
		spotCount += len(set.URLs)
		for _, item := range set.URLs {
			if allLocations[item.Loc] {
				t.Errorf("duplicate sitemap URL %s", item.Loc)
			}
			allLocations[item.Loc] = true
			if strings.Contains(item.Loc, "/spot/") || strings.Contains(item.Loc, "?") {
				t.Errorf("non-canonical sitemap URL %s", item.Loc)
			}
		}
	}
	if spotCount != store.Count() {
		t.Errorf("sitemaps contain %d spots, want %d", spotCount, store.Count())
	}
	var buoySet sitemapURLSet
	if err := xml.Unmarshal(xmlDocs["buoys.xml"], &buoySet); err != nil {
		t.Fatal(err)
	}
	if len(buoySet.URLs) != 2 || buoySet.URLs[0].Loc != "https://openswells.com/forecast/46026" || buoySet.URLs[1].Loc != "https://openswells.com/forecast/46221" || buoySet.URLs[0].LastMod != wantLastMod {
		t.Errorf("buoys.xml = %+v", buoySet.URLs)
	}
	if len(xmlDocs) != 7 { // root, pages, regions, three spot documents, and buoys
		t.Errorf("generated %d sitemap documents, want 7", len(xmlDocs))
	}
}

func TestBuoySEOMetadataAndRenderedTemplate(t *testing.T) {
	loc := BuoyLocation{StationID: "46221", Name: "Santa Monica Bay, CA", Latitude: 33.86, Longitude: -118.64}
	active := buoySEOPage("https://openswells.com", "46221", loc.Name, loc, true, false)
	if active.Title != "Santa Monica Bay, CA (Buoy 46221) Wave & Wind Forecast | OpenSwells" {
		t.Errorf("active title = %q", active.Title)
	}
	if active.Canonical != "https://openswells.com/forecast/46221" {
		t.Errorf("active canonical = %q", active.Canonical)
	}
	if active.NoIndex {
		t.Error("active buoy should be indexable")
	}

	fallback := buoySEOPage("https://openswells.com", "46221", "Buoy 46221", BuoyLocation{}, false, true)
	if fallback.Title != "Buoy 46221 Wave & Wind Forecast | OpenSwells" {
		t.Errorf("fallback title = %q", fallback.Title)
	}
	if !fallback.NoIndex {
		t.Error("offline buoy should be noindex")
	}

	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))
	var buf bytes.Buffer
	err := tmpl.ExecuteTemplate(&buf, "buoy.html", BuoyPageData{
		SEO:              active,
		BuoyName:         loc.Name,
		SwellReport:      SwellReport{StationId: "46221"},
		HasForecastError: true,
		ShareURL:         active.Canonical,
	})
	if err != nil {
		t.Fatal(err)
	}
	html := buf.String()
	for _, want := range []string{
		"<title>Santa Monica Bay, CA (Buoy 46221) Wave &amp; Wind Forecast | OpenSwells</title>",
		`<link rel="canonical" href="https://openswells.com/forecast/46221">`,
		`<meta property="og:title" content="Santa Monica Bay, CA (Buoy 46221) Wave &amp; Wind Forecast">`,
		`<script type="application/ld+json">`,
		`"latitude":33.86`,
	} {
		if !strings.Contains(html, want) {
			t.Errorf("buoy.html missing %q", want)
		}
	}
	if strings.Contains(html, "noindex") {
		t.Error("active buoy.html unexpectedly contains noindex")
	}
}

func TestSurfSpotCanonicalRouteAndRenderedSEO(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tempDir := t.TempDir()
	spotsPath := filepath.Join(tempDir, "spots.json")
	spotsJSON := `[
		{"id":"test-break","name":"Test Break","region":"California","lat":33.1,"lon":-118.2},
		{"id":"nearby-break","name":"Nearby Break","region":"California","lat":33.2,"lon":-118.2}
	]`
	if err := os.WriteFile(spotsPath, []byte(spotsJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	store, err := NewSpotStore(spotsPath)
	if err != nil {
		t.Fatal(err)
	}
	previousStore := spotStore
	spotStore = store
	t.Cleanup(func() { spotStore = previousStore })

	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))
	router := gin.New()
	router.GET("/surf-spots/:slug", spotPageHandler(tmpl, tempDir, nil, "https://openswells.com"))

	request := httptest.NewRequest(http.MethodGet, "/surf-spots/test-break?utm_source=test", nil)
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("valid spot status = %d: %s", response.Code, response.Body.String())
	}
	for _, expected := range []string{
		"<title>Test Break Surf Forecast | OpenSwells</title>",
		`<link rel="canonical" href="https://openswells.com/surf-spots/test-break">`,
		`<meta property="og:type" content="website">`,
		`<script type="application/ld+json">`,
		`<h1 class="station-title">Test Break Surf Forecast</h1>`,
		"Latitude 33.100000, longitude -118.200000",
		`href="/map?spot=test-break"`,
		`<a href="/map?spot=test-break" target="_top">Map</a>`,
		`html.in-app .spot-breadcrumbs { display: none; }`,
		`href="/surf-spots/nearby-break"`,
	} {
		if !strings.Contains(response.Body.String(), expected) {
			t.Errorf("spot page is missing %q", expected)
		}
	}
	if strings.Count(response.Body.String(), "<h1") != 1 {
		t.Errorf("spot page has %d H1 elements", strings.Count(response.Body.String(), "<h1"))
	}
	if strings.Contains(response.Body.String(), "utm_source") {
		t.Error("tracking parameter leaked into rendered metadata")
	}

	for _, path := range []string{"/surf-spots/missing", "/spot/test-break"} {
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
		if response.Code != http.StatusNotFound {
			t.Errorf("%s status = %d, want 404", path, response.Code)
		}
	}
}

func TestSpotSEOMentionsLiveCams(t *testing.T) {
	store, err := NewSpotStore(filepath.Join("..", "data", "spots.json"))
	if err != nil {
		t.Fatal(err)
	}
	spot, ok := store.Get("huntington-pier")
	if !ok {
		t.Fatal("huntington-pier missing from spots.json")
	}
	plain := spotSEOPage("https://openswells.com", store, spot, nil)
	if strings.Contains(plain.Title, "Live Cam") || strings.Contains(plain.Description, "live") {
		t.Errorf("spot without cams mentions one: %q / %q", plain.Title, plain.Description)
	}
	own := spotSEOPage("https://openswells.com", store, spot, []SpotCam{{Label: "Pier"}})
	if !strings.HasSuffix(own.Title, "Surf Forecast & Live Cam | OpenSwells") ||
		own.OpenGraphTitle != strings.TrimSuffix(own.Title, " | OpenSwells") ||
		!strings.HasPrefix(own.Description, "Live surf cam") {
		t.Errorf("own cam SEO = %q / %q / %q", own.Title, own.OpenGraphTitle, own.Description)
	}
	nearby := spotSEOPage("https://openswells.com", store, spot, []SpotCam{{Nearby: true, FromSpotName: "Bolsa Chica"}})
	if nearby.Title != plain.Title || !strings.HasSuffix(nearby.Description, "Includes a live cam at nearby Bolsa Chica.") {
		t.Errorf("nearby cam SEO = %q / %q", nearby.Title, nearby.Description)
	}
}
