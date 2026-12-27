package main

// GET /api/v1/regions lists the region hierarchy, and
// GET /api/v1/spots/forecasts returns every spot in one or more regions in a single
// response, for clients that compare spots across a coast. The latter serves only the
// hourly spot snapshots (spot_snapshots.go), so a whole country costs a map
// lookup per spot rather than a forecast build.

import (
	"compress/gzip"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// V1BulkSpot is one spot's current conditions and daily outlook.
type V1BulkSpot struct {
	ID                string          `json:"id"`
	Name              string          `json:"name"`
	Region            string          `json:"region"`
	Lat               float64         `json:"lat"`
	Lon               float64         `json:"lon"`
	TimeZone          string          `json:"time_zone,omitempty"`
	URL               string          `json:"url"`
	ForecastAvailable bool            `json:"forecast_available"`
	Current           *SpotAPICurrent `json:"current,omitempty"`
	Days              []SpotAPIDay    `json:"days"`
}

// V1BulkForecastResponse is the JSON payload for GET /api/v1/spots/forecasts.
type V1BulkForecastResponse struct {
	Regions   []string `json:"regions"`
	Model     string   `json:"model"`
	ModelName string   `json:"model_name"`
	// ForecastStart is the model run; GeneratedAt is when the conditions
	// were computed from it, and so the time "current" describes.
	ForecastStart string       `json:"forecast_start"`
	GeneratedAt   string       `json:"generated_at"`
	SpotCount     int          `json:"spot_count"`
	Spots         []V1BulkSpot `json:"spots"`
	Attribution   string       `json:"attribution"`
}

// regionSpots resolves comma-separated region slugs ("spain,portugal/algarve")
// to their spots. Overlapping regions list each spot once.
func regionSpots(tree *RegionTree, raw string) (slugs []string, spots []Spot, err error) {
	seenRegion, seenSpot := map[string]bool{}, map[string]bool{}
	for _, part := range strings.Split(raw, ",") {
		slug := strings.Trim(strings.ToLower(strings.TrimSpace(part)), "/")
		if slug == "" || seenRegion[slug] {
			continue
		}
		seenRegion[slug] = true
		node, ok := tree.Get(slug)
		if !ok {
			return nil, nil, fmt.Errorf("Unknown region %q; see /api/v1/regions", slug)
		}
		slugs = append(slugs, slug)
		for _, spot := range node.Descendants() {
			if !seenSpot[spot.ID] {
				seenSpot[spot.ID] = true
				spots = append(spots, spot)
			}
		}
	}
	return slugs, spots, nil
}

func v1BulkForecastHandler(siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		days := snapshotDays
		if raw := strings.TrimSpace(c.Query("days")); raw != "" {
			n, err := strconv.Atoi(raw)
			if err != nil || n < 1 || n > snapshotDays {
				c.JSON(http.StatusBadRequest, gin.H{"error": fmt.Sprintf("days must be an integer from 1 to %d", snapshotDays)})
				return
			}
			days = n
		}
		// Snapshots exist only for the default model. Say so rather than
		// answer a request for another model with this one's numbers.
		if raw := strings.TrimSpace(c.Query("model")); raw != "" && !strings.EqualFold(raw, defaultModelID) {
			c.JSON(http.StatusBadRequest, gin.H{"error": fmt.Sprintf("only model=%s is available in bulk", defaultModelID)})
			return
		}
		slugs, spots, err := regionSpots(regionTree, c.Query("region"))
		if err != nil {
			c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
			return
		}
		if len(slugs) == 0 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "region is required, e.g. region=spain,portugal; see /api/v1/regions"})
			return
		}
		snaps, run, builtAt := spotSnapshots.CurrentBuild()
		if snaps == nil {
			// Still building after a restart, or no recent forecast files.
			c.Header("Retry-After", "60")
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusServiceUnavailable, gin.H{"error": "Forecasts are not ready yet"})
			return
		}

		model := resolveModel(defaultModelID)
		resp := V1BulkForecastResponse{
			Regions:       slugs,
			Model:         model.ID,
			ModelName:     model.Name,
			ForecastStart: run,
			GeneratedAt:   builtAt.UTC().Format(time.RFC3339),
			SpotCount:     len(spots),
			Spots:         make([]V1BulkSpot, 0, len(spots)),
			Attribution:   fmt.Sprintf("Forecast by OpenSwells (%s) using %s and NOAA NWPS", siteURL, model.Name),
		}
		for _, spot := range spots {
			snap, ok := snaps.Get(spot.ID)
			resp.Spots = append(resp.Spots, V1BulkSpot{
				ID:                spot.ID,
				Name:              spot.Name,
				Region:            spot.Region,
				Lat:               spot.Lat,
				Lon:               spot.Lon,
				TimeZone:          snap.TimeZone,
				URL:               siteURL + "/surf-spots/" + url.PathEscape(spot.ID),
				ForecastAvailable: ok,
				Current:           snap.apiCurrent(),
				Days:              snap.apiDays(days),
			})
		}

		c.Header("Cache-Control", "public, max-age=1800")
		writeGzipJSON(c, resp)
	}
}

// V1Bounds is a lat/lon box. A region across the antimeridian has
// min_lon greater than max_lon, as in GeoJSON.
type V1Bounds struct {
	MinLat float64 `json:"min_lat"`
	MaxLat float64 `json:"max_lat"`
	MinLon float64 `json:"min_lon"`
	MaxLon float64 `json:"max_lon"`
}

// V1Region is one entry of GET /api/v1/regions. ID is what the bulk
// endpoint's region parameter takes.
type V1Region struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Parent    string   `json:"parent,omitempty"` // the enclosing region's ID
	SpotCount int      `json:"spot_count"`       // including sub-regions
	Bounds    V1Bounds `json:"bounds"`
	URL       string   `json:"url"`
}

// v1RegionsHandler lists every region, parents before children. The tree
// is fixed at startup, so the list is built once.
func v1RegionsHandler(tree *RegionTree, siteURL string) gin.HandlerFunc {
	regions := []V1Region{}
	for _, node := range tree.All() {
		minLon, maxLon := lonInterval(node.Descendants())
		if maxLon > 180 {
			maxLon -= 360
		}
		regions = append(regions, V1Region{
			ID:        node.Slug,
			Name:      node.Name,
			Parent:    node.Parent.Slug,
			SpotCount: node.SpotCount,
			Bounds: V1Bounds{
				MinLat: roundTo(node.MinLat, 4),
				MaxLat: roundTo(node.MaxLat, 4),
				MinLon: roundTo(minLon, 4),
				MaxLon: roundTo(maxLon, 4),
			},
			URL: siteURL + node.URL(),
		})
	}
	return func(c *gin.Context) {
		c.Header("Cache-Control", "public, max-age=3600")
		writeGzipJSON(c, regions)
	}
}

// writeGzipJSON sends v as a 200, gzipped for clients that accept it.
func writeGzipJSON(c *gin.Context, v any) {
	c.Header("Vary", "Accept-Encoding")
	if !strings.Contains(c.GetHeader("Accept-Encoding"), "gzip") {
		c.JSON(http.StatusOK, v)
		return
	}
	c.Header("Content-Encoding", "gzip")
	c.Header("Content-Type", "application/json; charset=utf-8")
	c.Status(http.StatusOK)
	zw := gzip.NewWriter(c.Writer)
	if err := json.NewEncoder(zw).Encode(v); err != nil {
		log.Printf("writing gzipped JSON: %v", err)
		return
	}
	if err := zw.Close(); err != nil {
		log.Printf("writing gzipped JSON: %v", err)
	}
}
