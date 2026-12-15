package main

import (
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// CoordinateForecastCell locates the sampled grid cell relative to the
// requested coordinates.
type CoordinateForecastCell struct {
	Lat        float64 `json:"lat"`
	Lon        float64 `json:"lon"`
	DistanceKm float64 `json:"distance_km"`
}

// CoordinateForecastGrid describes the spatial and temporal granularity of the
// forecast returned for an arbitrary coordinate query.
type CoordinateForecastGrid struct {
	Source         string                  `json:"source"`
	ResolutionDeg  float64                 `json:"resolution_deg"`
	CadenceHours   int                     `json:"cadence_hours"`
	InterpolatedTo string                  `json:"interpolated_to"`
	Cell           CoordinateForecastCell  `json:"cell"`
	NWPSCalibrated bool                    `json:"nwps_calibrated"`
	NWPSCell       *CoordinateForecastCell `json:"nwps_cell,omitempty"`
}

// CoordinateSwellPartition is one wave train (swell partition or wind sea) at
// a single forecast hour.
type CoordinateSwellPartition struct {
	HeightM  float64 `json:"height_m"`
	HeightFt float64 `json:"height_ft"`
	PeriodS  float64 `json:"period_s"`
	DirDeg   float64 `json:"dir_deg"`
	Dir      string  `json:"dir"`
	WindSea  bool    `json:"wind_sea,omitempty"`
}

// CoordinateWind is the interpolated model wind at a single forecast hour.
type CoordinateWind struct {
	SpeedMs  float64 `json:"speed_ms"`
	SpeedMph float64 `json:"speed_mph"`
	DirDeg   float64 `json:"dir_deg"`
	Dir      string  `json:"dir"`
}

// CoordinateForecastHour is one hourly step of a coordinate forecast, with
// combined wave height, estimated breaking surf, swell partitions, and wind.
type CoordinateForecastHour struct {
	Time         string                     `json:"time"`
	UnixMs       int64                      `json:"unix_ms"`
	WaveHeightM  float64                    `json:"wave_height_m"`
	WaveHeightFt float64                    `json:"wave_height_ft"`
	Surf         string                     `json:"surf,omitempty"`
	SurfLoFt     float64                    `json:"surf_lo_ft,omitempty"`
	SurfHiFt     float64                    `json:"surf_hi_ft,omitempty"`
	Rating       string                     `json:"rating,omitempty"`
	Score        int                        `json:"score,omitempty"`
	Daylight     bool                       `json:"daylight"`
	Swells       []CoordinateSwellPartition `json:"swells"`
	Wind         *CoordinateWind            `json:"wind,omitempty"`
}

// CoordinateForecastResponse is the JSON payload for GET /api/forecast.
type CoordinateForecastResponse struct {
	Lat           float64                  `json:"lat"`
	Lon           float64                  `json:"lon"`
	Model         string                   `json:"model"`
	ModelName     string                   `json:"model_name"`
	ForecastStart string                   `json:"forecast_start"`
	Grid          CoordinateForecastGrid   `json:"grid"`
	Hours         []CoordinateForecastHour `json:"hours"`
	Attribution   string                   `json:"attribution"`
}

func roundTo(v float64, decimals int) float64 {
	p := math.Pow(10, float64(decimals))
	return math.Round(v*p) / p
}

func normalizeDeg(d float64) float64 {
	return math.Mod(math.Mod(d, 360)+360, 360)
}

func coordinateForecastHandler(forecastDir, siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		rawLat := strings.TrimSpace(c.Query("lat"))
		rawLon := strings.TrimSpace(c.Query("lon"))
		if rawLat == "" || rawLon == "" {
			c.JSON(http.StatusBadRequest, gin.H{"error": "lat and lon query parameters are required"})
			return
		}
		lat, err := strconv.ParseFloat(rawLat, 64)
		if err != nil || math.IsNaN(lat) || math.IsInf(lat, 0) || lat < -90 || lat > 90 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "lat must be a number between -90 and 90"})
			return
		}
		lon, err := strconv.ParseFloat(rawLon, 64)
		if err != nil || math.IsNaN(lon) || math.IsInf(lon, 0) || lon < -180 || lon > 180 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "lon must be a number between -180 and 180"})
			return
		}

		maxHours := 0
		if rawHours := strings.TrimSpace(c.Query("hours")); rawHours != "" {
			n, err := strconv.Atoi(rawHours)
			if err != nil || n <= 0 {
				c.JSON(http.StatusBadRequest, gin.H{"error": "hours must be a positive integer"})
				return
			}
			maxHours = n
		}

		model := resolveModel(c.Query("model"))
		staticDir := modelForecastDir(forecastDir, model.ID)

		_, hours, meta := gridSpotForecastWithMeta(staticDir, lat, lon)
		if len(hours) == 0 {
			c.JSON(http.StatusNotFound, gin.H{"error": "No marine forecast available near those coordinates"})
			return
		}

		wind := windSeriesFor(staticDir, lat, lon)
		windStart, hasWindStart := time.Parse("20060102_15Z", meta.ForecastStart)
		conditions := conditionSeries(hours, wind, windStart, hasWindStart == nil, beach{})
		markDaylight(conditions, lat, lon)

		limit := len(hours)
		if maxHours > 0 && maxHours < limit {
			limit = maxHours
		}

		const mToFt = 3.28084
		const msToMph = 2.23694
		const miToKm = 1.60934

		outHours := make([]CoordinateForecastHour, 0, limit)
		for i := 0; i < limit; i++ {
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

		grid := CoordinateForecastGrid{
			Source:         source,
			ResolutionDeg:  resDeg,
			CadenceHours:   cadence,
			InterpolatedTo: "1h",
			Cell: CoordinateForecastCell{
				Lat:        roundTo(meta.CellLat, 4),
				Lon:        roundTo(meta.CellLon, 4),
				DistanceKm: roundTo(haversineMiles(lat, lon, meta.CellLat, meta.CellLon)*miToKm, 1),
			},
			NWPSCalibrated: meta.NWPSCalibrated,
		}
		if meta.NWPSCalibrated {
			grid.NWPSCell = &CoordinateForecastCell{
				Lat:        roundTo(meta.NWPSCellLat, 4),
				Lon:        roundTo(meta.NWPSCellLon, 4),
				DistanceKm: roundTo(haversineMiles(lat, lon, meta.NWPSCellLat, meta.NWPSCellLon)*miToKm, 1),
			}
		}

		c.Header("Cache-Control", "public, max-age=1800")
		c.JSON(http.StatusOK, CoordinateForecastResponse{
			Lat:           lat,
			Lon:           lon,
			Model:         model.ID,
			ModelName:     model.Name,
			ForecastStart: meta.ForecastStart,
			Grid:          grid,
			Hours:         outHours,
			Attribution:   fmt.Sprintf("Forecast by OpenSwells (%s) using %s and NOAA NWPS", siteURL, model.Name),
		})
	}
}
