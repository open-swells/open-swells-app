package main

import (
	"log"
	"net/http"
	"net/url"
	"time"

	"github.com/gin-gonic/gin"
)

// BuoyDetailResponse is the JSON payload for the native SolidJS buoy detail
// modal (/api/detail/buoy/:stationId), mirroring BuoyPageData without HTML.
type BuoyDetailResponse struct {
	Kind             string            `json:"kind"`
	ID               string            `json:"id"`
	Name             string            `json:"name"`
	Latitude         float64           `json:"latitude"`
	Longitude        float64           `json:"longitude"`
	FullPageURL      string            `json:"fullPageUrl"`
	ShareURL         string            `json:"shareUrl"`
	Report           BuoyReport        `json:"report"`
	ForecastData     ForecastData      `json:"forecastData"`
	HasSwellError    bool              `json:"hasSwellError"`
	HasWindError     bool              `json:"hasWindError"`
	HasForecastError bool              `json:"hasForecastError"`
	ForecastSummary  []ForecastSummary `json:"forecastSummary"`
}

// SpotDetailResponse is the JSON payload for the native SolidJS spot detail
// modal (/api/detail/spot/:slug), mirroring SpotPageData without HTML.
type SpotDetailResponse struct {
	Kind            string            `json:"kind"`
	ID              string            `json:"id"`
	Name            string            `json:"name"`
	Region          string            `json:"region"`
	TimeZone        string            `json:"timeZone"`
	Facing          string            `json:"facing"`
	Coordinates     string            `json:"coordinates"`
	Latitude        float64           `json:"latitude"`
	Longitude       float64           `json:"longitude"`
	FullPageURL     string            `json:"fullPageUrl"`
	ShareURL        string            `json:"shareUrl"`
	HasForecast     bool              `json:"hasForecast"`
	ForecastData    ForecastData      `json:"forecastData"`
	HasReport       bool              `json:"hasReport"`
	Report          SpotReport        `json:"report"`
	HasConditions   bool              `json:"hasConditions"`
	Conditions      []HourlyCondition `json:"conditions"`
	RunStartUnixMs  int64             `json:"runStartUnixMs"`
	HasTide         bool              `json:"hasTide"`
	Tide            SpotTide          `json:"tide"`
	HasZone         bool              `json:"hasZone"`
	Zone            SurfZoneForecast  `json:"zone"`
	HasCams         bool              `json:"hasCams"`
	Cams            []SpotCam         `json:"cams,omitempty"`
	ForecastSummary []ForecastSummary `json:"forecastSummary"`
	Model           ForecastModel     `json:"model"`
	Models          []ForecastModel   `json:"models"`
}

func buoyDetailHandler(cache *Cache, siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		stationID := c.Param("stationId")
		if !validBuoyID(stationID) {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown station"})
			return
		}

		swellreport, swellErr := getSwellReport(stationID)
		if swellErr != nil {
			log.Printf("Warning: failed to get swell report for buoy %s: %v", stationID, swellErr)
			swellreport = SwellReport{StationId: stationID}
		}

		windreport, windErr := getWindReport(stationID)
		if windErr != nil {
			log.Printf("Warning: failed to get wind report for buoy %s: %v", stationID, windErr)
			windreport = WindReport{StationId: stationID}
		}

		forecastdata, forecastErr := getForecast(cache, stationID)
		if forecastErr != nil {
			log.Printf("Warning: forecast unavailable for buoy %s: %v", stationID, forecastErr)
			forecastdata = ForecastData{}
		}

		var lat, lon float64
		if loc, ok := stationStore.Location(stationID); ok {
			lat, lon = loc.Latitude, loc.Longitude
		}

		fullPage := "/forecast/" + url.PathEscape(stationID)
		c.Header("Cache-Control", "public, max-age=120")
		c.JSON(http.StatusOK, BuoyDetailResponse{
			Kind:             "buoy",
			ID:               stationID,
			Name:             stationStore.DisplayName(stationID),
			Latitude:         lat,
			Longitude:        lon,
			FullPageURL:      fullPage,
			ShareURL:         siteURL + fullPage,
			Report:           buoyReport(swellreport, windreport),
			ForecastData:     forecastdata,
			HasSwellError:    swellErr != nil,
			HasWindError:     windErr != nil,
			HasForecastError: forecastErr != nil,
			ForecastSummary:  generateForecastSummary(forecastdata, time.UTC),
		})
	}
}

func spotDetailHandler(staticDir string, zones *SurfZoneStore, siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("slug"))
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown spot"})
			return
		}
		data := spotPageDataForModel(staticDir, zones, siteURL, spot, c.Query("model"))
		fullPage := "/surf-spots/" + url.PathEscape(spot.ID) + data.ModelQuery
		c.Header("Cache-Control", "public, max-age=120")
		c.JSON(http.StatusOK, SpotDetailResponse{
			Kind:            "spot",
			ID:              spot.ID,
			Name:            data.SpotName,
			Region:          data.Region,
			TimeZone:        data.TimeZone,
			Facing:          data.Facing,
			Coordinates:     data.Coordinates,
			Latitude:        data.Latitude,
			Longitude:       data.Longitude,
			FullPageURL:     fullPage,
			ShareURL:        siteURL + fullPage,
			HasForecast:     data.HasForecast,
			ForecastData:    data.ForecastData,
			HasReport:       data.HasReport,
			Report:          data.Report,
			HasConditions:   data.HasConditions,
			Conditions:      data.Conditions,
			RunStartUnixMs:  data.RunStartUnixMs,
			HasTide:         data.HasTide,
			Tide:            data.Tide,
			HasZone:         data.HasZone,
			Zone:            data.Zone,
			HasCams:         data.HasCams,
			Cams:            data.Cams,
			ForecastSummary: data.ForecastSummary,
			Model:           data.Model,
			Models:          data.Models,
		})
	}
}

func spotCamsHandler() gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("slug"))
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown spot"})
			return
		}
		cams := camStore.ForSpotWithNearby(spot, spotStore, defaultNearbyCamMiles)
		if cams == nil {
			cams = []SpotCam{}
		}
		c.Header("Cache-Control", "public, max-age=300")
		c.JSON(http.StatusOK, gin.H{
			"spotId": spot.ID,
			"cams":   cams,
		})
	}
}
