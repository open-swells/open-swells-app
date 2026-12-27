package main

import (
	"fmt"
	"html/template"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

const developersPagePath = "/developers"

type EmbedDay struct {
	Date      string
	DayAbv    string
	DayNum    string
	Surf      string
	Condition string
}

type EmbedSpotPageData struct {
	SpotID      string
	SpotName    string
	Region      string
	SpotURL     string
	Theme       string // "dark" or "light"
	Units       string // "ft" or "m"
	HasForecast bool
	HasNow      bool
	Surf        string
	Rating      string
	Swell       string
	SwellDeg    string // primary swell "from" bearing; empty when unknown
	Wind        string
	WindDeg     string // wind "from" bearing; empty when unknown
	Days        []EmbedDay
}

type SpotAPICurrent struct {
	Surf         string  `json:"surf,omitempty"`
	SurfHiFt     float64 `json:"surf_hi_ft,omitempty"`
	Rating       string  `json:"rating,omitempty"`
	Score        int     `json:"score,omitempty"`
	SwellFt      string  `json:"swell_ft,omitempty"`
	SwellPeriodS string  `json:"swell_period_s,omitempty"`
	SwellDirDeg  string  `json:"swell_dir_deg,omitempty"`
	SwellDir     string  `json:"swell_dir,omitempty"`
	WindMph      string  `json:"wind_mph,omitempty"`
	WindDirDeg   string  `json:"wind_dir_deg,omitempty"`
	WindDir      string  `json:"wind_dir,omitempty"`
}

type SpotAPIDay struct {
	Date      string  `json:"date"`
	Day       string  `json:"day"`
	Surf      string  `json:"surf"`
	HeightFt  float64 `json:"height_ft"`
	Condition string  `json:"condition"`
	Score     int     `json:"score"`
}

type SpotAPIForecast struct {
	ID                string          `json:"id"`
	Name              string          `json:"name"`
	Region            string          `json:"region,omitempty"`
	Lat               float64         `json:"lat"`
	Lon               float64         `json:"lon"`
	URL               string          `json:"url"`
	EmbedURL          string          `json:"embed_url"`
	ForecastAvailable bool            `json:"forecast_available"`
	Current           *SpotAPICurrent `json:"current,omitempty"`
	Days              []SpotAPIDay    `json:"days"`
	Attribution       string          `json:"attribution"`
}

type DevelopersPageData struct {
	SEO             SEOPage
	SiteURL         string
	ExampleSpotID   string
	ExampleSpotName string
	SpotCount       int
}

// apiCurrent is the snapshot's current hour as API JSON, nil when unrated.
func (s SpotSnapshot) apiCurrent() *SpotAPICurrent {
	if !s.HasNow() {
		return nil
	}
	return &SpotAPICurrent{
		Surf:         s.Surf,
		SurfHiFt:     s.SurfHiFt,
		Rating:       s.Rating,
		Score:        s.Score,
		SwellFt:      s.SwellFt,
		SwellPeriodS: s.SwellPeriod,
		SwellDirDeg:  s.SwellDir,
		SwellDir:     compassString(s.SwellDir),
		WindMph:      s.WindMph,
		WindDirDeg:   s.WindDir,
		WindDir:      compassString(s.WindDir),
	}
}

// apiDays is the snapshot's first max days as API JSON, never nil.
func (s SpotSnapshot) apiDays(max int) []SpotAPIDay {
	days := make([]SpotAPIDay, 0, min(max, len(s.Days)))
	for _, d := range s.Days[:min(max, len(s.Days))] {
		days = append(days, SpotAPIDay{
			Date:      d.Date,
			Day:       d.DateAbv,
			Surf:      d.WaveHeight,
			HeightFt:  d.HeightFt,
			Condition: d.Condition,
			Score:     d.Score,
		})
	}
	return days
}

func spotSnapshotOrBuild(staticDir string, spot Spot) (SpotSnapshot, bool) {
	if snap, ok := spotSnapshots.Get(spot.ID); ok {
		return snap, true
	}
	return buildSpotSnapshot(staticDir, spot, time.Now())
}

// formatSurfUnits converts a breaking-surf label like "3–4ft" or "1-2ft"
// into metric ("0.9–1.2m") when units == "m", or returns a cleanly spaced
// imperial string otherwise.
func formatSurfUnits(label, units string) string {
	label = strings.TrimSpace(label)
	if label == "" {
		return ""
	}
	if units != "m" {
		return surfFeet(label)
	}
	trimmed := strings.TrimSuffix(label, "ft")
	trimmed = strings.TrimSpace(trimmed)
	sep := ""
	switch {
	case strings.Contains(trimmed, "–"):
		sep = "–"
	case strings.Contains(trimmed, "-"):
		sep = "-"
	}
	const ftToM = 0.3048
	if sep != "" {
		parts := strings.SplitN(trimmed, sep, 2)
		lo, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
		hi, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
		if err1 == nil && err2 == nil {
			return fmt.Sprintf("%.1f–%.1f m", lo*ftToM, hi*ftToM)
		}
	}
	if v, err := strconv.ParseFloat(trimmed, 64); err == nil {
		return fmt.Sprintf("%.1f m", v*ftToM)
	}
	return label
}

func formatEmbedSwell(snap SpotSnapshot, units string) string {
	if snap.SwellFt == "" {
		return ""
	}
	height := snap.SwellFt + " ft"
	if units == "m" {
		if ft, err := strconv.ParseFloat(snap.SwellFt, 64); err == nil {
			height = fmt.Sprintf("%.1f m", ft*0.3048)
		}
	}
	out := height
	if p, err := strconv.ParseFloat(snap.SwellPeriod, 64); err == nil {
		out += fmt.Sprintf(" @ %.0fs", p)
	}
	if dir := compassString(snap.SwellDir); dir != "" {
		out += " " + dir
	}
	return out
}

// embedDegrees returns a bearing rounded to whole degrees (0–359) for a
// widget direction arrow, or "" when the reading it belongs to is missing
// or the bearing isn't numeric.
func embedDegrees(value, deg string) string {
	if value == "" {
		return ""
	}
	d, err := strconv.ParseFloat(strings.TrimSpace(deg), 64)
	if err != nil || math.IsNaN(d) || math.IsInf(d, 0) {
		return ""
	}
	return strconv.Itoa(int(math.Round(math.Mod(math.Mod(d, 360)+360, 360))))
}

func formatEmbedWind(snap SpotSnapshot, units string) string {
	if snap.WindMph == "" {
		return ""
	}
	speed := snap.WindMph + " mph"
	if units == "m" {
		if mph, err := strconv.ParseFloat(snap.WindMph, 64); err == nil {
			speed = fmt.Sprintf("%.0f km/h", math.Round(mph*1.60934))
		}
	}
	if dir := compassString(snap.WindDir); dir != "" {
		return speed + " " + dir
	}
	return speed
}

func embedSpotHandler(tmpl *template.Template, staticDir, siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("slug"))
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown spot"})
			return
		}
		theme := "dark"
		if strings.EqualFold(c.Query("theme"), "light") {
			theme = "light"
		}
		units := "ft"
		if strings.EqualFold(c.Query("units"), "m") || strings.EqualFold(c.Query("units"), "metric") {
			units = "m"
		}
		daysCount := 5
		if raw := strings.TrimSpace(c.Query("days")); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil {
				if n < 0 {
					n = 0
				} else if n > snapshotDays {
					n = snapshotDays
				}
				daysCount = n
			}
		}

		snap, hasForecast := spotSnapshotOrBuild(staticDir, spot)
		data := EmbedSpotPageData{
			SpotID:      spot.ID,
			SpotName:    spot.Name,
			Region:      spot.Region,
			SpotURL:     siteURL + "/surf-spots/" + url.PathEscape(spot.ID),
			Theme:       theme,
			Units:       units,
			HasForecast: hasForecast,
			HasNow:      snap.HasNow(),
			Surf:        formatSurfUnits(snap.Surf, units),
			Rating:      snap.Rating,
			Swell:       formatEmbedSwell(snap, units),
			SwellDeg:    embedDegrees(snap.SwellFt, snap.SwellDir),
			Wind:        formatEmbedWind(snap, units),
			WindDeg:     embedDegrees(snap.WindMph, snap.WindDir),
		}
		for i, d := range snap.Days {
			if i >= daysCount {
				break
			}
			data.Days = append(data.Days, EmbedDay{
				Date:      d.Date,
				DayAbv:    d.DateAbv,
				DayNum:    d.DayNum,
				Surf:      formatSurfUnits(d.WaveHeight, units),
				Condition: d.Condition,
			})
		}

		recordEmbedView(c, spot.ID, siteHost(siteURL))
		c.Header("Cache-Control", "public, max-age=1800")
		renderTemplate(c, tmpl, "embed_spot.html", data)
	}
}

func spotAPISnapshotHandler(staticDir, siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("slug"))
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown spot"})
			return
		}
		snap, hasForecast := spotSnapshotOrBuild(staticDir, spot)
		escapedID := url.PathEscape(spot.ID)
		resp := SpotAPIForecast{
			ID:                spot.ID,
			Name:              spot.Name,
			Region:            spot.Region,
			Lat:               spot.Lat,
			Lon:               spot.Lon,
			URL:               siteURL + "/surf-spots/" + escapedID,
			EmbedURL:          siteURL + "/embed/spot/" + escapedID,
			ForecastAvailable: hasForecast,
			Current:           snap.apiCurrent(),
			Days:              snap.apiDays(snapshotDays),
			Attribution:       fmt.Sprintf("Forecast by OpenSwells (%s) using NOAA GFS-Wave and NWPS", siteURL),
		}
		c.Header("Cache-Control", "public, max-age=1800")
		c.JSON(http.StatusOK, resp)
	}
}

func developersPageHandler(tmpl *template.Template, siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		exampleID := "banzai-pipeline"
		exampleName := "Banzai Pipeline"
		if spotStore != nil {
			found := false
			for _, candidate := range []string{"banzai-pipeline", "ocean-beach", "trestles", "huntington-beach-pier"} {
				if s, ok := spotStore.Get(candidate); ok {
					exampleID, exampleName = s.ID, s.Name
					found = true
					break
				}
			}
			if !found {
				if all := spotStore.All(); len(all) > 0 {
					exampleID, exampleName = all[0].ID, all[0].Name
				}
			}
		}
		count := 0
		if spotStore != nil {
			count = len(spotStore.All())
		}
		canonical := siteURL + developersPagePath
		desc := "Embed free, live surf forecast widgets on your website and query OpenSwells' public JSON endpoints for surf spots, NDBC buoys, and NWS surf zones."
		data := DevelopersPageData{
			SEO: SEOPage{
				Title:          "Embeddable Surf Widgets & Public API | OpenSwells",
				Description:    desc,
				Canonical:      canonical,
				OpenGraphTitle: "OpenSwells Widgets & Public API",
			},
			SiteURL:         siteURL,
			ExampleSpotID:   exampleID,
			ExampleSpotName: exampleName,
			SpotCount:       count,
		}
		renderTemplate(c, tmpl, "developers.html", data)
	}
}
