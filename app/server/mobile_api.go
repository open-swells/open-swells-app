package main

// JSON views of the data the HTML pages render, for the native mobile app
// (mobile/). The web pages stay server-rendered; these endpoints carry the
// same values (the "now" report, the day cards, the 16-day outlook) in a
// shape a native list or map card can draw directly.
//
// Units match the HTML: heights in feet, speeds in mph, periods in seconds,
// directions in degrees true (the direction waves and wind come from).

import (
	"database/sql"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
)

type apiDay struct {
	Date      string  `json:"date"`  // YYYY-MM-DD in the viewer's zone
	Label     string  `json:"label"` // e.g. "Wed 11/26"
	Surf      string  `json:"surf"`  // e.g. "3–4ft" (spots) or "4.2ft" (buoys)
	HeightFt  float64 `json:"heightFt"`
	Condition string  `json:"condition,omitempty"` // poor | fair | good | epic
	Score     int     `json:"score"`
}

type apiCandle struct {
	UnixMs    int64  `json:"t"`
	Score     int    `json:"score"`
	Condition string `json:"condition"`
}

// apiTrain is one wave system. Height in feet.
type apiTrain struct {
	HeightFt float64  `json:"heightFt"`
	PeriodS  *float64 `json:"periodS,omitempty"`
	Degrees  *float64 `json:"degrees,omitempty"`
}

type apiWind struct {
	SpeedMph float64  `json:"speedMph"`
	GustMph  *float64 `json:"gustMph,omitempty"`
	Degrees  *float64 `json:"degrees,omitempty"`
}

type apiSpotNow struct {
	ValidMs int64  `json:"validMs,omitempty"`
	Surf    string `json:"surf,omitempty"`
	// Rating of the current day, when the spot has a summary.
	Condition string `json:"condition,omitempty"`
	// Primary is combined seas when SwellFt is set (NWPS nearshore data).
	Primary          *apiTrain `json:"primary,omitempty"`
	PrimaryIsWindSea bool      `json:"primaryIsWindSea,omitempty"`
	SwellFt          *float64  `json:"swellFt,omitempty"`
	Secondary        *apiTrain `json:"secondary,omitempty"`
	WindSea          *apiTrain `json:"windSea,omitempty"`
	Wind             *apiWind  `json:"wind,omitempty"`
}

type apiSpotSummary struct {
	Kind    string        `json:"kind"` // "spot"
	ID      string        `json:"id"`
	Name    string        `json:"name"`
	Region  string        `json:"region,omitempty"`
	Lat     float64       `json:"lat"`
	Lon     float64       `json:"lon"`
	Now     *apiSpotNow   `json:"now,omitempty"`
	Days    []apiDay      `json:"days"`
	Today   []apiCandle   `json:"today"`
	Outlook []OutlookHour `json:"outlook"`
	// The tide around now, when a station covers the spot.
	Tide  *SpotTide `json:"tide,omitempty"`
	Error string    `json:"error,omitempty"`
}

type apiBuoyNow struct {
	ObservedMs int64     `json:"observedMs,omitempty"`
	SeasFt     *float64  `json:"seasFt,omitempty"`
	Swell      *apiTrain `json:"swell,omitempty"`
	WindSea    *apiTrain `json:"windSea,omitempty"`
	Steepness  string    `json:"steepness,omitempty"`
	Wind       *apiWind  `json:"wind,omitempty"`
	AirTempC   *float64  `json:"airTempC,omitempty"`
	WaterTempC *float64  `json:"waterTempC,omitempty"`
}

type apiBuoySummary struct {
	Kind         string      `json:"kind"` // "buoy"
	ID           string      `json:"id"`
	Name         string      `json:"name"`
	Lat          float64     `json:"lat"`
	Lon          float64     `json:"lon"`
	Offline      bool        `json:"offline,omitempty"`
	OfflineSince string      `json:"offlineSince,omitempty"`
	Now          *apiBuoyNow `json:"now,omitempty"`
	Days         []apiDay    `json:"days"`
	Error        string      `json:"error,omitempty"`
}

// num parses a pre-formatted reading; empty or unparseable is absent.
func num(s string) *float64 {
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return nil
	}
	return &v
}

func train(height, period, degrees string) *apiTrain {
	h := num(height)
	if h == nil {
		return nil
	}
	return &apiTrain{HeightFt: *h, PeriodS: num(period), Degrees: num(degrees)}
}

func wind(speed, gust, degrees string) *apiWind {
	s := num(speed)
	if s == nil {
		return nil
	}
	return &apiWind{SpeedMph: *s, GustMph: num(gust), Degrees: num(degrees)}
}

func apiDays(summary []ForecastSummary) []apiDay {
	days := make([]apiDay, 0, len(summary))
	for _, d := range summary {
		days = append(days, apiDay{
			Date: d.Date, Label: d.DateAbv, Surf: d.WaveHeight,
			HeightFt: d.HeightFt, Condition: d.Condition, Score: d.Score,
		})
	}
	return days
}

func spotSummaryJSON(entry SpotFavorite) apiSpotSummary {
	out := apiSpotSummary{
		Kind: "spot", ID: entry.ID, Name: entry.Name, Region: entry.Region,
		Lat: entry.Latitude, Lon: entry.Longitude,
		Days:    apiDays(entry.Summary),
		Today:   make([]apiCandle, 0, len(entry.CurrentConditions)),
		Outlook: entry.Outlook,
	}
	if out.Outlook == nil {
		out.Outlook = []OutlookHour{}
	}
	for _, c := range entry.CurrentConditions {
		out.Today = append(out.Today, apiCandle{UnixMs: c.UnixMs, Score: c.Score, Condition: c.Condition})
	}
	if entry.HasError {
		out.Error = "Forecast not available"
		return out
	}
	now := &apiSpotNow{}
	if len(entry.Summary) > 0 {
		now.Condition = entry.Summary[0].Condition
		now.Surf = entry.Summary[0].WaveHeight
	}
	if entry.HasReport {
		r := entry.Report
		now.ValidMs = r.ValidUnixMs
		if r.Surf != "" {
			now.Surf = r.Surf
		}
		now.Primary = train(r.PrimaryHeight, r.PrimaryPeriod, r.PrimaryDegrees)
		now.PrimaryIsWindSea = r.PrimaryIsWindSea
		now.SwellFt = num(r.SwellHeight)
		if r.HasSecondary {
			now.Secondary = train(r.SecondaryHeight, r.SecondaryPeriod, r.SecondaryDegrees)
		}
		if r.HasWindSea && !r.PrimaryIsWindSea {
			now.WindSea = train(r.WindSeaHeight, r.WindSeaPeriod, r.WindSeaDegrees)
		}
		if r.HasWind {
			now.Wind = wind(r.WindSpeed, "", r.WindDir)
		}
	}
	// The rating this hour, not the first day card's: the run can start
	// on what is already yesterday in the viewer's zone.
	if hour, ok := nearestOutlookHour(entry.Outlook, now.ValidMs); ok && hour.Rating != "" {
		now.Condition = hour.Rating
		if now.Surf == "" {
			now.Surf = hour.Surf
		}
	}
	out.Now = now
	return out
}

// tideAround is the spot's tide for the day after now: enough for a card to
// show the height and the next turn, and to stay right while it's on screen.
// Tides are astronomical, so they come from the base forecast dir whatever
// the model.
func tideAround(forecastDir, spotID string, now time.Time) *SpotTide {
	tide, ok := spotTide(forecastDir, spotID, now, now.Add(24*time.Hour))
	if !ok {
		return nil
	}
	return &tide
}

// nearestOutlookHour is the outlook hour closest to unixMs (now when 0),
// within three hours.
func nearestOutlookHour(hours []OutlookHour, unixMs int64) (OutlookHour, bool) {
	if unixMs == 0 {
		unixMs = time.Now().UnixMilli()
	}
	best, bestDiff := -1, int64(0)
	for i, h := range hours {
		diff := h.UnixMs - unixMs
		if diff < 0 {
			diff = -diff
		}
		if best == -1 || diff < bestDiff {
			best, bestDiff = i, diff
		}
	}
	if best == -1 || bestDiff > 3*3600*1000 {
		return OutlookHour{}, false
	}
	return hours[best], true
}

func buoyNowJSON(swell SwellReport, windReport WindReport) *apiBuoyNow {
	r := buoyReport(swell, windReport)
	now := &apiBuoyNow{
		ObservedMs: r.ObservedUnixMs,
		SeasFt:     num(r.Seas),
		Steepness:  r.Steepness,
		AirTempC:   num(r.AirTemp),
		WaterTempC: num(r.WaterTemp),
	}
	if r.HasSwell {
		now.Swell = train(r.SwellHeight, r.SwellPeriod, r.SwellDegrees)
	}
	if r.HasWindSea {
		now.WindSea = train(r.WindSeaHeight, r.WindSeaPeriod, r.WindSeaDegrees)
	}
	if r.HasWind {
		now.Wind = wind(r.WindSpeed, r.WindGust, r.WindDir)
	}
	if now.ObservedMs == 0 && now.SeasFt == nil && now.Wind == nil {
		return nil
	}
	return now
}

func buoySummaryJSON(entry BuoyWithSummary) apiBuoySummary {
	out := apiBuoySummary{
		Kind: "buoy", ID: entry.ID, Name: entry.Name,
		Lat: entry.Latitude, Lon: entry.Longitude,
		Offline: entry.Offline, OfflineSince: entry.OfflineSince,
		Now:  buoyNowJSON(entry.SwellReport, entry.WindReport),
		Days: apiDays(entry.Summary),
	}
	if entry.HasError {
		out.Error = entry.ErrorMsg
	}
	return out
}

// favoritesSummaryHandler serves GET /api/favorites/summary: the signed-in
// user's favorites as the favorites page shows them. ?tz= is the viewer's
// IANA zone, which buckets the day cards.
func favoritesSummaryHandler(cache *Cache, db *sql.DB, forecastDir string) gin.HandlerFunc {
	return func(c *gin.Context) {
		buoys, spots, orderKeys, err := loadFavoriteSummaries(cache, c.GetString("uid"), db, forecastDir, c.Query("model"), viewerLocation(c.Query("tz")))
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to load favorites"})
			return
		}
		now := time.Now()
		outSpots := make([]apiSpotSummary, 0, len(spots))
		for _, s := range spots {
			summary := spotSummaryJSON(s)
			summary.Tide = tideAround(forecastDir, s.ID, now)
			outSpots = append(outSpots, summary)
		}
		outBuoys := make([]apiBuoySummary, 0, len(buoys))
		for _, b := range buoys {
			outBuoys = append(outBuoys, buoySummaryJSON(b))
		}
		order := make([]string, len(orderKeys))
		for i, k := range orderKeys {
			order[i] = k.String()
		}
		c.Header("Cache-Control", "private, no-store")
		c.JSON(http.StatusOK, gin.H{"spots": outSpots, "buoys": outBuoys, "order": order})
	}
}

// spotSummaryHandler serves GET /api/spot-report/:spotID, one spot's
// current report and outlook (the map's spot card).
func spotSummaryHandler(forecastDir string) gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("spotID"))
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown spot"})
			return
		}
		model := resolveModel(c.Query("model"))
		staticDir := modelForecastDir(forecastDir, model.ID)
		entry := spotFavoriteEntry(staticDir, spot, viewerLocation(c.Query("tz")))
		c.Header("Cache-Control", "public, max-age=300")
		summary := spotSummaryJSON(entry)
		summary.Tide = tideAround(forecastDir, spot.ID, time.Now())
		c.JSON(http.StatusOK, summary)
	}
}

// buoySummaryHandler serves GET /api/buoy-report/:stationId, a buoy's
// latest observations (the map's buoy card). The forecast is left out: it
// comes from NOMADS and the card doesn't need it.
func buoySummaryHandler() gin.HandlerFunc {
	return func(c *gin.Context) {
		id := c.Param("stationId")
		if !validBuoyID(id) {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown station"})
			return
		}
		out := apiBuoySummary{Kind: "buoy", ID: id, Name: stationStore.DisplayName(id), Days: []apiDay{}}
		if location, ok := stationStore.Location(id); ok {
			out.Lat, out.Lon = location.Latitude, location.Longitude
		}
		if since, offline := stationStore.OfflineSince(id); offline {
			out.Offline = true
			out.OfflineSince = since.Format("Jan 2")
		}
		swell, swellErr := getSwellReport(id)
		windReport, windErr := getWindReport(id)
		if swellErr != nil && windErr != nil {
			out.Error = "Observations unavailable"
		} else {
			out.Now = buoyNowJSON(swell, windReport)
		}
		c.Header("Cache-Control", "public, max-age=300")
		c.JSON(http.StatusOK, out)
	}
}
