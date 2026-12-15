package main

import (
	"fmt"
	"log"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// V1SpotReportResponse is the JSON payload for GET /api/v1/spots/:slug/report.
// It returns only current conditions for a spot, decoupled from multi-day forecasts.
type V1SpotReportResponse struct {
	ID              string          `json:"id"`
	Name            string          `json:"name"`
	Region          string          `json:"region,omitempty"`
	Lat             float64         `json:"lat"`
	Lon             float64         `json:"lon"`
	Model           string          `json:"model"`
	ModelName       string          `json:"model_name"`
	URL             string          `json:"url"`
	EmbedURL        string          `json:"embed_url"`
	ReportAvailable bool            `json:"report_available"`
	Report          *SpotAPICurrent `json:"report,omitempty"`
	Attribution     string          `json:"attribution"`
}

// V1SpotForecastResponse is the JSON payload for GET /api/v1/spots/:slug/forecast.
// It returns the full multi-day forecast for a cataloged spot using the same
// hourly swell/wind/wave schema as GET /api/v1/forecast.
type V1SpotForecastResponse struct {
	ID            string                   `json:"id"`
	Name          string                   `json:"name"`
	Region        string                   `json:"region,omitempty"`
	Lat           float64                  `json:"lat"`
	Lon           float64                  `json:"lon"`
	TimeZone      string                   `json:"time_zone,omitempty"`
	Facing        string                   `json:"facing,omitempty"`
	Model         string                   `json:"model"`
	ModelName     string                   `json:"model_name"`
	ForecastStart string                   `json:"forecast_start"`
	URL           string                   `json:"url"`
	Grid          CoordinateForecastGrid   `json:"grid"`
	Days          []SpotAPIDay             `json:"days"`
	Hours         []CoordinateForecastHour `json:"hours"`
	Tide          *SpotTide                `json:"tide,omitempty"`
	Zone          *SurfZoneForecast        `json:"zone,omitempty"`
	Attribution   string                   `json:"attribution"`
}

// V1BuoyWaveObservation is the parsed NDBC spectral wave observation (.spec).
type V1BuoyWaveObservation struct {
	ObservedAt   string                    `json:"observed_at,omitempty"`
	WaveHeightM  *float64                  `json:"wave_height_m,omitempty"`
	WaveHeightFt *float64                  `json:"wave_height_ft,omitempty"`
	Swell        *CoordinateSwellPartition `json:"swell,omitempty"`
	WindSea      *CoordinateSwellPartition `json:"wind_sea,omitempty"`
	Steepness    string                    `json:"steepness,omitempty"`
	MeanDirDeg   *float64                  `json:"mean_dir_deg,omitempty"`
	MeanDir      string                    `json:"mean_dir,omitempty"`
}

// V1BuoyWindObservation is the parsed NDBC meteorological/wind observation (.txt).
type V1BuoyWindObservation struct {
	ObservedAt string   `json:"observed_at,omitempty"`
	SpeedMs    *float64 `json:"speed_ms,omitempty"`
	SpeedMph   *float64 `json:"speed_mph,omitempty"`
	GustMs     *float64 `json:"gust_ms,omitempty"`
	GustMph    *float64 `json:"gust_mph,omitempty"`
	DirDeg     *float64 `json:"dir_deg,omitempty"`
	Dir        string   `json:"dir,omitempty"`
	AirTempC   *float64 `json:"air_temp_c,omitempty"`
	WaterTempC *float64 `json:"water_temp_c,omitempty"`
}

// V1BuoyReportResponse is the JSON payload for GET /api/v1/buoys/:stationId/report.
// It replaces raw NDBC realtime text feeds with structured JSON observations.
type V1BuoyReportResponse struct {
	ID          string                 `json:"id"`
	Name        string                 `json:"name"`
	Lat         float64                `json:"lat,omitempty"`
	Lon         float64                `json:"lon,omitempty"`
	URL         string                 `json:"url"`
	Waves       *V1BuoyWaveObservation `json:"waves,omitempty"`
	Wind        *V1BuoyWindObservation `json:"wind,omitempty"`
	Attribution string                 `json:"attribution"`
}

// V1BuoyForecastHour is one hourly step of a buoy wave and wind forecast.
type V1BuoyForecastHour struct {
	Time         string                     `json:"time"`
	UnixMs       int64                      `json:"unix_ms"`
	WaveHeightM  float64                    `json:"wave_height_m"`
	WaveHeightFt float64                    `json:"wave_height_ft"`
	Swells       []CoordinateSwellPartition `json:"swells"`
	Wind         *CoordinateWind            `json:"wind,omitempty"`
}

// V1BuoyForecastResponse is the JSON payload for GET /api/v1/buoys/:stationId/forecast.
type V1BuoyForecastResponse struct {
	ID            string               `json:"id"`
	Name          string               `json:"name"`
	Lat           float64              `json:"lat,omitempty"`
	Lon           float64              `json:"lon,omitempty"`
	Model         string               `json:"model"`
	ModelName     string               `json:"model_name"`
	Source        string               `json:"source"`
	ForecastStart string               `json:"forecast_start"`
	URL           string               `json:"url"`
	Days          []SpotAPIDay         `json:"days"`
	Hours         []V1BuoyForecastHour `json:"hours"`
	Attribution   string               `json:"attribution"`
}

func parseHoursQuery(raw string) (int, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("hours must be a positive integer")
	}
	return n, nil
}

func v1SpotReportHandler(forecastDir, siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("slug"))
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown spot"})
			return
		}
		model := resolveModel(c.Query("model"))
		staticDir := modelForecastDir(forecastDir, model.ID)

		var snap SpotSnapshot
		var hasForecast bool
		if model.Default {
			snap, hasForecast = spotSnapshotOrBuild(staticDir, spot)
		} else {
			snap, hasForecast = buildSpotSnapshot(staticDir, spot, time.Now())
		}

		escapedID := url.PathEscape(spot.ID)
		resp := V1SpotReportResponse{
			ID:              spot.ID,
			Name:            spot.Name,
			Region:          spot.Region,
			Lat:             spot.Lat,
			Lon:             spot.Lon,
			Model:           model.ID,
			ModelName:       model.Name,
			URL:             siteURL + "/surf-spots/" + escapedID,
			EmbedURL:        siteURL + "/embed/spot/" + escapedID,
			ReportAvailable: hasForecast && snap.HasNow(),
			Attribution:     fmt.Sprintf("Forecast by OpenSwells (%s) using %s and NOAA NWPS", siteURL, model.Name),
		}
		if resp.ReportAvailable {
			resp.Report = &SpotAPICurrent{
				Surf:         snap.Surf,
				SurfHiFt:     snap.SurfHiFt,
				Rating:       snap.Rating,
				Score:        snap.Score,
				SwellFt:      snap.SwellFt,
				SwellPeriodS: snap.SwellPeriod,
				SwellDirDeg:  snap.SwellDir,
				SwellDir:     compassString(snap.SwellDir),
				WindMph:      snap.WindMph,
				WindDirDeg:   snap.WindDir,
				WindDir:      compassString(snap.WindDir),
			}
		}

		c.Header("Cache-Control", "public, max-age=1800")
		c.JSON(http.StatusOK, resp)
	}
}

func v1SpotForecastHandler(forecastDir string, zones *SurfZoneStore, siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("slug"))
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown spot"})
			return
		}
		maxHours, err := parseHoursQuery(c.Query("hours"))
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}

		model := resolveModel(c.Query("model"))
		staticDir := modelForecastDir(forecastDir, model.ID)
		sampleLat, sampleLon := spot.samplePoint()

		const miToKm = 1.60934
		const mToFt = 3.28084
		const msToMph = 2.23694

		var forecastData ForecastData
		var hours []hourSwells
		var grid CoordinateForecastGrid
		forecastStart := windForecastStart(staticDir)

		if set, series, ok := spotSeriesFor(staticDir, spot.ID); ok {
			if fd, hs := fileSpotForecast(staticDir, set, series, sampleLat, sampleLon); len(hs) > 0 {
				forecastData, hours = fd, hs
				forecastStart = set.ForecastStart
				resDeg := 1.0 / 6.0
				cadence := 1
				source := "NOAA GFS-Wave 1/6° spot grid"
				if !model.Default {
					resDeg = 1.0
					cadence = 6
					source = model.Name + " spot grid"
				}
				grid = CoordinateForecastGrid{
					Source:         source,
					ResolutionDeg:  roundTo(resDeg, 3),
					CadenceHours:   cadence,
					InterpolatedTo: "1h",
					Cell: CoordinateForecastCell{
						Lat:        roundTo(series.Cell[0], 4),
						Lon:        roundTo(series.Cell[1], 4),
						DistanceKm: roundTo(series.Km, 1),
					},
				}
				domains := nwpsDomainsNear(staticDir, nwpsPointDomains(staticDir), sampleLat, sampleLon)
				if n := nwpsSample(staticDir, domains, 0, sampleLat, sampleLon); n != nil {
					grid.NWPSCalibrated = true
					grid.NWPSCell = &CoordinateForecastCell{
						Lat:        roundTo(n.Lat, 4),
						Lon:        roundTo(n.Lon, 4),
						DistanceKm: roundTo(haversineMiles(sampleLat, sampleLon, n.Lat, n.Lon)*miToKm, 1),
					}
				}
			}
		}
		if len(hours) == 0 {
			var meta gridSampleMeta
			forecastData, hours, meta = gridSpotForecastWithMeta(staticDir, sampleLat, sampleLon)
			if len(hours) == 0 {
				c.JSON(http.StatusNotFound, gin.H{"error": "Forecast not available for this spot"})
				return
			}
			forecastStart = meta.ForecastStart
			resDeg := 1.67
			source := "NOAA GFS-Wave global swell grid"
			defaultCadence := 3
			if !model.Default {
				resDeg = 1.0
				source = model.Name + " global swell grid"
				defaultCadence = 6
			}
			cadence := meta.CadenceHours
			if cadence <= 0 {
				cadence = defaultCadence
			}
			grid = CoordinateForecastGrid{
				Source:         source,
				ResolutionDeg:  resDeg,
				CadenceHours:   cadence,
				InterpolatedTo: "1h",
				Cell: CoordinateForecastCell{
					Lat:        roundTo(meta.CellLat, 4),
					Lon:        roundTo(meta.CellLon, 4),
					DistanceKm: roundTo(haversineMiles(sampleLat, sampleLon, meta.CellLat, meta.CellLon)*miToKm, 1),
				},
				NWPSCalibrated: meta.NWPSCalibrated,
			}
			if meta.NWPSCalibrated {
				grid.NWPSCell = &CoordinateForecastCell{
					Lat:        roundTo(meta.NWPSCellLat, 4),
					Lon:        roundTo(meta.NWPSCellLon, 4),
					DistanceKm: roundTo(haversineMiles(sampleLat, sampleLon, meta.NWPSCellLat, meta.NWPSCellLon)*miToKm, 1),
				}
			}
		}

		conditions := spotConditions(staticDir, spot, hours)
		wind := spotWind(staticDir, spot)
		windStart, hasWindStart := time.Parse("20060102_15Z", windForecastStart(staticDir))

		// Skip backfilled hours from earlier runs so hours[0] aligns with the
		// current model run start (consistent with GET /api/v1/forecast).
		runStart, hasRunStart := forecastRunStart(forecastData)
		startIdx := 0
		if hasRunStart {
			for startIdx < len(hours) && hours[startIdx].Time.Before(runStart) {
				startIdx++
			}
		}

		available := len(hours) - startIdx
		limit := available
		if maxHours > 0 && maxHours < limit {
			limit = maxHours
		}

		outHours := make([]CoordinateForecastHour, 0, limit)
		for i := startIdx; i < startIdx+limit; i++ {
			h := hours[i]
			cond := conditions[i]
			energy := 0.0
			swells := make([]CoordinateSwellPartition, 0, len(h.Comps))
			for _, comp := range h.Comps {
				if comp.HeightM <= 0 {
					continue
				}
				energy += comp.HeightM * comp.HeightM
				dirDeg := normalizeDeg(comp.DirDeg)
				swells = append(swells, CoordinateSwellPartition{
					HeightM:  roundTo(comp.HeightM, 2),
					HeightFt: roundTo(comp.HeightM*mToFt, 1),
					PeriodS:  roundTo(comp.PeriodS, 1),
					DirDeg:   math.Round(dirDeg),
					Dir:      compassPoint(dirDeg),
					WindSea:  comp.WindSea,
				})
			}
			waveM := math.Sqrt(energy)
			entry := CoordinateForecastHour{
				Time:         h.Time.UTC().Format(time.RFC3339),
				UnixMs:       h.Time.UnixMilli(),
				WaveHeightM:  roundTo(waveM, 2),
				WaveHeightFt: roundTo(waveM*mToFt, 1),
				Surf:         cond.Surf,
				SurfLoFt:     cond.SurfLoFt,
				SurfHiFt:     cond.SurfHiFt,
				Rating:       cond.Rating,
				Score:        cond.Score,
				Daylight:     cond.Light,
				Swells:       swells,
			}
			if hasWindStart == nil {
				if speedMs, dirDeg, ok := windAt(wind, windStart, h.Time); ok {
					dirDeg = normalizeDeg(dirDeg)
					entry.Wind = &CoordinateWind{
						SpeedMs:  roundTo(speedMs, 2),
						SpeedMph: roundTo(speedMs*msToMph, 1),
						DirDeg:   math.Round(dirDeg),
						Dir:      compassPoint(dirDeg),
					}
				}
			}
			outHours = append(outHours, entry)
		}

		loc := spotLocation(spot)
		summary := generateForecastSummary(forecastData, loc)
		applyConditionSummary(summary, conditionsFromRun(conditions, forecastData), loc)
		days := make([]SpotAPIDay, 0, len(summary))
		for _, d := range summary {
			days = append(days, SpotAPIDay{
				Date:      d.Date,
				Day:       d.DateAbv,
				Surf:      d.WaveHeight,
				HeightFt:  d.HeightFt,
				Condition: d.Condition,
				Score:     d.Score,
			})
		}

		b := spotBeach(forecastDir, spot)
		facing := ""
		if b.HasFacing {
			facing = facingLabel(b.Facing)
		}

		var tidePtr *SpotTide
		if len(hours) > 0 {
			if tide, ok := spotTide(forecastDir, spot.ID, hours[startIdx].Time.Add(-24*time.Hour), hours[len(hours)-1].Time.Add(24*time.Hour)); ok {
				tidePtr = &tide
			}
		}
		var zonePtr *SurfZoneForecast
		if zones != nil {
			if zone, ok := zones.ZoneForPoint(spot.Lat, spot.Lon); ok {
				zonePtr = &zone
			}
		}

		c.Header("Cache-Control", "public, max-age=1800")
		c.JSON(http.StatusOK, V1SpotForecastResponse{
			ID:            spot.ID,
			Name:          spot.Name,
			Region:        spot.Region,
			Lat:           spot.Lat,
			Lon:           spot.Lon,
			TimeZone:      loc.String(),
			Facing:        facing,
			Model:         model.ID,
			ModelName:     model.Name,
			ForecastStart: forecastStart,
			URL:           siteURL + "/surf-spots/" + url.PathEscape(spot.ID),
			Grid:          grid,
			Days:          days,
			Hours:         outHours,
			Tide:          tidePtr,
			Zone:          zonePtr,
			Attribution:   fmt.Sprintf("Forecast by OpenSwells (%s) using %s and NOAA NWPS", siteURL, model.Name),
		})
	}
}

func parseOptionalFloat(s string) *float64 {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return nil
	}
	return &v
}

func buildV1BuoyWaveObservation(r SwellReport) *V1BuoyWaveObservation {
	const mToFt = 3.28084
	obs := &V1BuoyWaveObservation{}
	hasData := false

	if t, err := time.Parse("2006/01/02 15:04", r.Date); err == nil {
		obs.ObservedAt = t.UTC().Format(time.RFC3339)
	}
	if m := parseOptionalFloat(r.WaveHeight); m != nil {
		hm := roundTo(*m, 2)
		hft := roundTo(*m*mToFt, 1)
		obs.WaveHeightM = &hm
		obs.WaveHeightFt = &hft
		hasData = true
	}
	if hm := parseOptionalFloat(r.SwellHeight); hm != nil {
		part := &CoordinateSwellPartition{
			HeightM:  roundTo(*hm, 2),
			HeightFt: roundTo(*hm*mToFt, 1),
		}
		if p := parseOptionalFloat(r.SwellPeriod); p != nil {
			part.PeriodS = roundTo(*p, 1)
		}
		if d := parseOptionalFloat(r.SwellDegrees); d != nil {
			deg := normalizeDeg(*d)
			part.DirDeg = math.Round(deg)
			part.Dir = compassPoint(deg)
		}
		obs.Swell = part
		hasData = true
	}
	if hm := parseOptionalFloat(r.WindSeaHeight); hm != nil {
		part := &CoordinateSwellPartition{
			HeightM:  roundTo(*hm, 2),
			HeightFt: roundTo(*hm*mToFt, 1),
			WindSea:  true,
		}
		if p := parseOptionalFloat(r.WindSeaPeriod); p != nil {
			part.PeriodS = roundTo(*p, 1)
		}
		if d := parseOptionalFloat(r.WindSeaDegrees); d != nil {
			deg := normalizeDeg(*d)
			part.DirDeg = math.Round(deg)
			part.Dir = compassPoint(deg)
		}
		obs.WindSea = part
		hasData = true
	}
	if steep := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(r.Steepness), "_", " ")); steep != "" && steep != "n/a" {
		if steep == "swell" {
			obs.Steepness = "swell-dominated"
		} else {
			obs.Steepness = steep + " seas"
		}
		hasData = true
	}
	if d := parseOptionalFloat(r.MeanDegrees); d != nil {
		deg := math.Round(normalizeDeg(*d))
		obs.MeanDirDeg = &deg
		obs.MeanDir = compassPoint(deg)
		hasData = true
	}
	if !hasData {
		return nil
	}
	return obs
}

func buildV1BuoyWindObservation(r WindReport) *V1BuoyWindObservation {
	const msToMph = 2.23694
	obs := &V1BuoyWindObservation{}
	hasData := false

	if t, err := time.Parse("2006 01 02 15", r.Date); err == nil {
		obs.ObservedAt = t.UTC().Format(time.RFC3339)
	}
	if s := parseOptionalFloat(r.WindSpeed); s != nil {
		ms := roundTo(*s, 2)
		mph := roundTo(*s*msToMph, 1)
		obs.SpeedMs = &ms
		obs.SpeedMph = &mph
		hasData = true
	}
	if g := parseOptionalFloat(r.WindGust); g != nil {
		ms := roundTo(*g, 2)
		mph := roundTo(*g*msToMph, 1)
		obs.GustMs = &ms
		obs.GustMph = &mph
		hasData = true
	}
	if d := parseOptionalFloat(r.WindDir); d != nil {
		deg := math.Round(normalizeDeg(*d))
		obs.DirDeg = &deg
		obs.Dir = compassPoint(deg)
		hasData = true
	}
	if v := parseOptionalFloat(r.AirTemp); v != nil {
		t := roundTo(*v, 1)
		obs.AirTempC = &t
		hasData = true
	}
	if v := parseOptionalFloat(r.WaterTemp); v != nil {
		t := roundTo(*v, 1)
		obs.WaterTempC = &t
		hasData = true
	}
	if !hasData {
		return nil
	}
	return obs
}

func v1BuoyReportHandler(siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		stationID := c.Param("stationId")
		if !validBuoyID(stationID) {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown station"})
			return
		}

		swellReport, swellErr := getSwellReport(stationID)
		if swellErr != nil {
			log.Printf("v1 buoy report: failed to get swell report for %s: %v", stationID, swellErr)
		}
		windReport, windErr := getWindReport(stationID)
		if windErr != nil {
			log.Printf("v1 buoy report: failed to get wind report for %s: %v", stationID, windErr)
		}
		if swellErr != nil && windErr != nil {
			c.JSON(http.StatusBadGateway, gin.H{"error": "Failed to fetch NDBC observations for station"})
			return
		}

		var lat, lon float64
		if loc, ok := stationStore.Location(stationID); ok {
			lat, lon = loc.Latitude, loc.Longitude
		}

		c.Header("Cache-Control", "public, max-age=300")
		c.JSON(http.StatusOK, V1BuoyReportResponse{
			ID:          stationID,
			Name:        stationStore.DisplayName(stationID),
			Lat:         lat,
			Lon:         lon,
			URL:         siteURL + "/forecast/" + url.PathEscape(stationID),
			Waves:       buildV1BuoyWaveObservation(swellReport),
			Wind:        buildV1BuoyWindObservation(windReport),
			Attribution: fmt.Sprintf("Observations from NOAA NDBC via OpenSwells (%s)", siteURL),
		})
	}
}

func v1BuoyForecastHandler(cache *Cache, forecastDir, siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		stationID := c.Param("stationId")
		if !validBuoyID(stationID) {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown station"})
			return
		}
		maxHours, err := parseHoursQuery(c.Query("hours"))
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}

		model := resolveModel(c.Query("model"))
		staticDir := modelForecastDir(forecastDir, model.ID)

		forecastData, err := buoyForecastForModel(cache, staticDir, model, stationID)
		if err != nil || len(forecastData.Forecast) == 0 {
			c.JSON(http.StatusNotFound, gin.H{"error": "Forecast not available for this station"})
			return
		}

		var lat, lon float64
		var hasLoc bool
		if loc, ok := stationStore.Location(stationID); ok {
			lat, lon, hasLoc = loc.Latitude, loc.Longitude, true
		}

		var wind []WindSample
		var windStart time.Time
		var hasWindStart error
		if hasLoc {
			wind = windSeriesFor(staticDir, lat, lon)
			windStart, hasWindStart = time.Parse("20060102_15Z", windForecastStart(staticDir))
		}

		const mToFt = 3.28084
		const msToMph = 2.23694
		limit := len(forecastData.Forecast)
		if maxHours > 0 && maxHours < limit {
			limit = maxHours
		}

		outHours := make([]V1BuoyForecastHour, 0, limit)
		for i := 0; i < limit; i++ {
			row := forecastData.Forecast[i]
			rawSlots := []struct {
				h, p, d string
				windSea bool
			}{
				{row.PrimaryWaveHeight, row.PrimaryPeriod, row.PrimaryDegrees, false},
				{row.SecondaryWaveHeight, row.SecondaryPeriod, row.SecondaryDegrees, false},
				{row.TertiaryWaveHeight, row.TertiaryPeriod, row.TertiaryDegrees, false},
				{row.QuaternaryWaveHeight, row.QuaternaryPeriod, row.QuaternaryDegrees, false},
				{row.WindSeaHeight, row.WindSeaPeriod, row.WindSeaDegrees, true},
			}
			energy := 0.0
			swells := make([]CoordinateSwellPartition, 0, 4)
			for _, slot := range rawSlots {
				hm := parseOptionalFloat(slot.h)
				if hm == nil || *hm <= 0 {
					continue
				}
				energy += (*hm) * (*hm)
				part := CoordinateSwellPartition{
					HeightM:  roundTo(*hm, 2),
					HeightFt: roundTo(*hm*mToFt, 1),
					WindSea:  slot.windSea,
				}
				if p := parseOptionalFloat(slot.p); p != nil {
					part.PeriodS = roundTo(*p, 1)
				}
				if d := parseOptionalFloat(slot.d); d != nil {
					deg := normalizeDeg(*d)
					part.DirDeg = math.Round(deg)
					part.Dir = compassPoint(deg)
				}
				swells = append(swells, part)
			}
			waveM := math.Sqrt(energy)
			entry := V1BuoyForecastHour{
				Time:         row.Time.UTC().Format(time.RFC3339),
				UnixMs:       row.Time.UnixMilli(),
				WaveHeightM:  roundTo(waveM, 2),
				WaveHeightFt: roundTo(waveM*mToFt, 1),
				Swells:       swells,
			}
			if hasLoc && hasWindStart == nil {
				if speedMs, dirDeg, ok := windAt(wind, windStart, row.Time); ok {
					dirDeg = normalizeDeg(dirDeg)
					entry.Wind = &CoordinateWind{
						SpeedMs:  roundTo(speedMs, 2),
						SpeedMph: roundTo(speedMs*msToMph, 1),
						DirDeg:   math.Round(dirDeg),
						Dir:      compassPoint(dirDeg),
					}
				}
			}
			outHours = append(outHours, entry)
		}

		summary := generateForecastSummary(forecastData, time.UTC)
		days := make([]SpotAPIDay, 0, len(summary))
		for _, d := range summary {
			days = append(days, SpotAPIDay{
				Date:      d.Date,
				Day:       d.DateAbv,
				Surf:      d.WaveHeight,
				HeightFt:  d.HeightFt,
				Condition: d.Condition,
				Score:     d.Score,
			})
		}

		source := "NOAA GFS-Wave station bulletin"
		if !model.Default {
			source = model.Name + " global swell grid"
		}

		c.Header("Cache-Control", "public, max-age=1800")
		c.JSON(http.StatusOK, V1BuoyForecastResponse{
			ID:            stationID,
			Name:          stationStore.DisplayName(stationID),
			Lat:           lat,
			Lon:           lon,
			Model:         model.ID,
			ModelName:     model.Name,
			Source:        source,
			ForecastStart: forecastData.Date,
			URL:           siteURL + "/forecast/" + url.PathEscape(stationID),
			Days:          days,
			Hours:         outHours,
			Attribution:   fmt.Sprintf("Forecast by OpenSwells (%s) using %s", siteURL, model.Name),
		})
	}
}
