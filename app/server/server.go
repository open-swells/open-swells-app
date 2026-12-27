package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	firebase "firebase.google.com/go/v4"
	"firebase.google.com/go/v4/auth"
	"github.com/gin-gonic/gin"
	"github.com/go-resty/resty/v2"
	_ "github.com/mattn/go-sqlite3"
	webstatic "github.com/open-swells/open-swells-app/web/static"
	"golang.org/x/sync/singleflight"
	"google.golang.org/api/option"
)

type ForecastRow struct {
	Date                 string
	Time                 time.Time
	PrimaryWaveHeight    string
	PrimaryPeriod        string
	PrimaryDegrees       string
	SecondaryWaveHeight  string
	SecondaryPeriod      string
	SecondaryDegrees     string
	TertiaryWaveHeight   string
	TertiaryPeriod       string
	TertiaryDegrees      string
	QuaternaryWaveHeight string
	QuaternaryPeriod     string
	QuaternaryDegrees    string
	// Locally generated wind sea, kept apart from the swell slots (spot
	// forecasts only). Empty when absent.
	WindSeaHeight  string
	WindSeaPeriod  string
	WindSeaDegrees string
}

type ForecastData struct {
	Forecast []ForecastRow
	Date     string
}

type Buoy struct {
	ID       string
	Name     string
	Forecast ForecastData
}

type ReportData struct {
	WindReport  WindReport
	SwellReport SwellReport
}

type AppShellPageData struct {
	SEO           SEOPage
	JS            string
	CSS           []string
	AuthEnabled   bool
	InitialView   string
	SearchView    bool
	Models        []ForecastModel
	SelectedModel ForecastModel
}

type ResearchPageData struct {
	SEO       SEOPage
	SpotCount int
	BuoyCount int
	Models    []ForecastModel
}

type LandingPageData struct {
	SEO       SEOPage
	SpotCount int
	BuoyCount int
	// CamCount is how many spots have their own live cam.
	CamCount int
	Live     LandingReport
	// ENSO is the El Niño popup; nil when ENSO is neutral or not loaded.
	ENSO *ensoTeaser
	// Board is the well-known breaks, best first, linked above the report.
	Board []LandingSpot
	// PublishedUnixMs is when the current forecast run was published, 0
	// when unknown.
	PublishedUnixMs int64
}

type BuoyPageData struct {
	SEO              SEOPage
	ForecastData     ForecastData
	SwellReport      SwellReport
	WindReport       WindReport
	BuoyName         string
	HasSwellError    bool
	HasWindError     bool
	HasForecastError bool
	ForecastSummary  []ForecastSummary
	// the station's position, for sunrise and sunset on the charts;
	// zero when the station isn't in the store
	Latitude, Longitude float64
	ShareURL            string
}

type ForecastSummary struct {
	Date       string
	DateAbv    string
	DayNum     string // day-of-month, for dense outlook strips
	Condition  string
	WaveHeight string
	HeightFt   float64
	Score      int
}

type ConditionCandle struct {
	Hour      string
	UnixMs    int64
	Score     int
	Condition string
}

// SwellReport is the latest NDBC spectral wave summary (.spec), as reported:
// heights in meters, periods in seconds, directions in degrees true (the
// compass names NDBC uses for swell and wind-sea directions are converted).
// Missing values are empty.
type SwellReport struct {
	StationId                                    string
	Date                                         string // "YYYY/MM/DD hh:mm" UTC
	WaveHeight                                   string // significant wave height, all seas
	SwellHeight, SwellPeriod, SwellDegrees       string
	WindSeaHeight, WindSeaPeriod, WindSeaDegrees string
	Steepness                                    string
	MeanDegrees                                  string // mean wave direction
}

type WindReport struct {
	StationId string
	Date      string
	WindSpeed string
	WindGust  string
	WindDir   string
	AirTemp   string
	WaterTemp string
}

type CacheItem struct {
	Data      interface{}
	Timestamp time.Time
}

type Cache struct {
	items map[string]CacheItem
	ttl   time.Duration
	mutex sync.RWMutex
}

func NewCache(ttl time.Duration) *Cache {
	c := &Cache{
		items: make(map[string]CacheItem),
		ttl:   ttl,
	}
	go c.purgeLoop()
	return c
}

func (c *Cache) Set(key string, value interface{}) {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	c.items[key] = CacheItem{
		Data:      value,
		Timestamp: time.Now(),
	}
}

func (c *Cache) Get(key string) (interface{}, bool) {
	c.mutex.RLock()
	defer c.mutex.RUnlock()
	item, found := c.items[key]
	if !found || time.Since(item.Timestamp) > c.ttl {
		return nil, false
	}
	return item.Data, true
}

func (c *Cache) purgeLoop() {
	ticker := time.NewTicker(c.ttl)
	for range ticker.C {
		c.mutex.Lock()
		for key, item := range c.items {
			if time.Since(item.Timestamp) > c.ttl {
				delete(c.items, key)
			}
		}
		c.mutex.Unlock()
	}
}

var (
	authClient    *auth.Client
	httpClient    = resty.New().SetTimeout(15 * time.Second)
	ndbcClient    = &http.Client{Timeout: 15 * time.Second}
	forecastGroup singleflight.Group
	stationIDRe   = regexp.MustCompile(`^[A-Za-z0-9]{3,10}$`)
	favoriteMu    sync.Mutex
)

const nomadsBase = "https://nomads.ncep.noaa.gov/pub/data/nccf/com/gfs/prod"

const maxFavoritesPerUser = 50

var errFavoriteLimit = errors.New("favorite limit reached")

var directionMap = map[string]float64{
	"N": 0, "NNE": 22.5, "NE": 45, "ENE": 67.5,
	"E": 90, "ESE": 112.5, "SE": 135, "SSE": 157.5,
	"S": 180, "SSW": 202.5, "SW": 225, "WSW": 247.5,
	"W": 270, "WNW": 292.5, "NW": 315, "NNW": 337.5,
}

// rowTime resolves a bulletin "day hour" pair against the model cycle time.
// Bulletins only carry day-of-month, so a day earlier than the cycle's means
// the forecast has rolled into the next month.
func rowTime(cycle time.Time, day, hour int) time.Time {
	t := time.Date(cycle.Year(), cycle.Month(), day, hour, 0, 0, 0, time.UTC)
	if t.Before(cycle) {
		t = t.AddDate(0, 1, 0)
	}
	return t
}

// parseBullFile parses a GFS wave station bulletin. Data rows are
// |-delimited: | day hour | Hst n x | hs tp dir | hs tp dir | ...
// Header and separator rows are skipped because their first cell is not
// a "day hour" number pair.
func parseBullFile(data string, cycle time.Time) ([]ForecastRow, error) {
	if strings.TrimSpace(data) == "" {
		return nil, errors.New("empty bulletin")
	}
	var forecast []ForecastRow
	for _, line := range strings.Split(data, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "|") {
			continue
		}
		cells := strings.Split(strings.Trim(line, "|"), "|")
		if len(cells) < 3 {
			continue
		}
		timeParts := strings.Fields(cells[0])
		if len(timeParts) != 2 {
			continue
		}
		day, err1 := strconv.Atoi(timeParts[0])
		hour, err2 := strconv.Atoi(timeParts[1])
		if err1 != nil || err2 != nil {
			continue
		}

		row := ForecastRow{
			Date: timeParts[0] + " " + timeParts[1],
			Time: rowTime(cycle, day, hour),
		}
		var swells [][3]string
		for _, cell := range cells[2:] {
			fields := strings.Fields(strings.ReplaceAll(cell, "*", ""))
			if len(fields) < 3 {
				continue
			}
			swells = append(swells, [3]string{fields[0], fields[1], fields[2]})
			if len(swells) == 4 {
				break
			}
		}
		if len(swells) == 0 {
			continue
		}
		for i, s := range swells {
			switch i {
			case 0:
				row.PrimaryWaveHeight, row.PrimaryPeriod, row.PrimaryDegrees = s[0], s[1], s[2]
			case 1:
				row.SecondaryWaveHeight, row.SecondaryPeriod, row.SecondaryDegrees = s[0], s[1], s[2]
			case 2:
				row.TertiaryWaveHeight, row.TertiaryPeriod, row.TertiaryDegrees = s[0], s[1], s[2]
			case 3:
				row.QuaternaryWaveHeight, row.QuaternaryPeriod, row.QuaternaryDegrees = s[0], s[1], s[2]
			}
		}
		forecast = append(forecast, row)
	}
	if len(forecast) == 0 {
		return nil, errors.New("no forecast rows found in bulletin")
	}
	return forecast, nil
}

func getSwellReport(stationId string) (SwellReport, error) {
	if stationId == "" {
		return SwellReport{}, nil
	}
	resp, err := httpClient.R().Get("https://www.ndbc.noaa.gov/data/realtime2/" + stationId + ".spec")
	if err != nil {
		return SwellReport{}, err
	}
	if resp.StatusCode() != http.StatusOK {
		return SwellReport{}, fmt.Errorf("failed to fetch data: HTTP status %d", resp.StatusCode())
	}

	lines := strings.Split(resp.String(), "\n")
	if len(lines) < 3 {
		return SwellReport{}, fmt.Errorf("insufficient data in response")
	}
	parts := strings.Fields(lines[2])
	if len(parts) < 15 {
		return SwellReport{}, fmt.Errorf("insufficient data in response line")
	}

	// .spec columns: YY MM DD hh mm WVHT SwH SwP WWH WWP SwD WWD STEEPNESS APD MWD
	compass := func(v string) string {
		if degrees, ok := directionMap[v]; ok {
			return fmt.Sprintf("%.0f", degrees)
		}
		return ndbcValue(v)
	}
	report := SwellReport{
		StationId:      stationId,
		Date:           parts[0] + "/" + parts[1] + "/" + parts[2] + " " + parts[3] + ":" + parts[4],
		WaveHeight:     ndbcValue(parts[5]),
		SwellHeight:    ndbcValue(parts[6]),
		SwellPeriod:    ndbcValue(parts[7]),
		WindSeaHeight:  ndbcValue(parts[8]),
		WindSeaPeriod:  ndbcValue(parts[9]),
		SwellDegrees:   compass(parts[10]),
		WindSeaDegrees: compass(parts[11]),
		Steepness:      ndbcValue(parts[12]),
		MeanDegrees:    ndbcValue(parts[14]),
	}
	return report, nil
}

func getWindReport(stationId string) (WindReport, error) {
	if stationId == "" {
		return WindReport{}, nil
	}
	resp, err := httpClient.R().Get("https://www.ndbc.noaa.gov/data/realtime2/" + stationId + ".txt")
	if err != nil {
		return WindReport{}, err
	}
	if resp.StatusCode() != http.StatusOK {
		return WindReport{}, fmt.Errorf("failed to fetch data: HTTP status %d", resp.StatusCode())
	}
	lines := strings.Split(resp.String(), "\n")
	if len(lines) < 3 {
		return WindReport{}, fmt.Errorf("insufficient data in response")
	}
	parts := strings.Fields(lines[2])
	if len(parts) < 15 {
		return WindReport{}, fmt.Errorf("insufficient data in response line")
	}
	report := WindReport{
		StationId: stationId,
		Date:      parts[0] + " " + parts[1] + " " + parts[2] + " " + parts[3],
		WindSpeed: ndbcValue(parts[6]),
		WindGust:  ndbcValue(parts[7]),
		WindDir:   ndbcValue(parts[5]),
		AirTemp:   ndbcValue(parts[13]),
		WaterTemp: ndbcValue(parts[14]),
	}
	return report, nil
}

// NDBC uses MM for measurements that were not reported. Keep missing
// values empty internally so every presentation can render its normal "--"
// fallback without accidentally showing units after the sentinel.
func ndbcValue(value string) string {
	if strings.EqualFold(strings.TrimSpace(value), "MM") {
		return ""
	}
	return value
}

// fetchForecast tries the most recent model cycles, newest first, and returns
// the first bulletin that both downloads and parses.
func fetchForecast(stationId string) (ForecastData, error) {
	cycle := time.Now().UTC().Truncate(6 * time.Hour)
	var lastErr error
	for i := 0; i < 4; i++ {
		t := cycle.Add(time.Duration(-6*i) * time.Hour)
		url := fmt.Sprintf("%s/gfs.%s/%02d/wave/station/bulls.t%02dz/gfswave.%s.bull",
			nomadsBase, t.Format("20060102"), t.Hour(), t.Hour(), stationId)

		resp, err := httpClient.R().Get(url)
		if err != nil {
			lastErr = err
			continue
		}
		if resp.StatusCode() != http.StatusOK {
			lastErr = fmt.Errorf("HTTP %d fetching %s", resp.StatusCode(), url)
			continue
		}
		rows, err := parseBullFile(resp.String(), t)
		if err != nil {
			lastErr = fmt.Errorf("parsing bulletin from %s: %w", url, err)
			continue
		}
		return ForecastData{Forecast: rows, Date: t.Format("2006010215")}, nil
	}
	return ForecastData{}, fmt.Errorf("no usable bulletin for station %s: %w", stationId, lastErr)
}

func getForecast(cache *Cache, stationId string) (ForecastData, error) {
	if cached, found := cache.Get(stationId); found {
		if data, ok := cached.(ForecastData); ok {
			return data, nil
		}
	}
	v, err, _ := forecastGroup.Do(stationId, func() (interface{}, error) {
		data, err := fetchForecast(stationId)
		if err != nil {
			return nil, err
		}
		cache.Set(stationId, data)
		return data, nil
	})
	if err != nil {
		return ForecastData{}, err
	}
	return v.(ForecastData), nil
}

func calculateAverageWaveHeight(forecast []ForecastRow) float64 {
	total := 0.0
	count := 0
	for _, row := range forecast {
		height, err := strconv.ParseFloat(row.PrimaryWaveHeight, 64)
		if err == nil {
			total += height
			count++
		}
	}
	if count == 0 {
		return 0
	}
	return total / float64(count)
}

func determineCondition(avgWaveHeight float64) string {
	heightInFeet := avgWaveHeight * 3.28084
	if heightInFeet < 0.5 {
		return "poor"
	} else if heightInFeet < 1.5 {
		return "fair"
	}
	return "good"
}

func formatDate(date string) string {
	parsedDate, err := time.Parse("2006-01-02", date)
	if err != nil {
		return date
	}
	return parsedDate.Format("Mon 1/2")
}

// forecastRunStart is the model run the forecast came from. Spot forecasts
// carry earlier runs' hours before it, backfilled for the day views.
func forecastRunStart(forecastData ForecastData) (time.Time, bool) {
	start, err := time.Parse("2006010215", forecastData.Date)
	return start, err == nil
}

// generateForecastSummary buckets rows into loc's calendar days from the
// run's start on. Backfilled hours are left out: they are already past, and
// would otherwise rate today by them or add a day before the run's.
func generateForecastSummary(forecastData ForecastData, loc *time.Location) []ForecastSummary {
	start, hasStart := forecastRunStart(forecastData)
	groupedForecast := make(map[string][]ForecastRow)
	for _, row := range forecastData.Forecast {
		if hasStart && row.Time.Before(start) {
			continue
		}
		day := row.Time.In(loc).Format("2006-01-02")
		groupedForecast[day] = append(groupedForecast[day], row)
	}

	var summary []ForecastSummary
	for day, rows := range groupedForecast {
		avgWaveHeight := calculateAverageWaveHeight(rows)
		dayNum := day
		if t, err := time.Parse("2006-01-02", day); err == nil {
			dayNum = t.Format("2")
		}
		summary = append(summary, ForecastSummary{
			Date:       day,
			DateAbv:    formatDate(day),
			DayNum:     dayNum,
			Condition:  determineCondition(avgWaveHeight),
			WaveHeight: fmt.Sprintf("%.1fft", avgWaveHeight*3.28084),
			HeightFt:   avgWaveHeight * 3.28084,
			Score:      int(waveScore(avgWaveHeight*3.28084) + 0.5),
		})
	}

	sort.Slice(summary, func(i, j int) bool {
		return summary[i].Date < summary[j].Date
	})
	return summary
}

type BuoyWithSummary struct {
	Buoy
	Latitude     float64
	Longitude    float64
	Summary      []ForecastSummary
	SwellReport  SwellReport
	WindReport   WindReport
	HasError     bool
	ErrorMsg     string
	Offline      bool
	OfflineSince string // e.g. "Jul 3"; only set when Offline
}

// viewerLocation resolves the browser's IANA time zone (e.g.
// "America/Los_Angeles"), falling back to UTC when absent or unknown.
func viewerLocation(name string) *time.Location {
	if name == "" || len(name) > 64 {
		return time.UTC
	}
	loc, err := time.LoadLocation(name)
	if err != nil {
		return time.UTC
	}
	return loc
}

// FavoriteSummaryItem is one row in the unified favorites summary list.
type FavoriteSummaryItem struct {
	Buoy *BuoyWithSummary
	Spot *SpotFavorite
}

// ForecastSummaryPage is the data for the "forecastsummary" template.
type ForecastSummaryPage struct {
	Buoys    []BuoyWithSummary
	Spots    []SpotFavorite
	Items    []FavoriteSummaryItem
	Detailed bool
	// ModelQuery is "?model=<id>" for spot links, or "" for the default model.
	ModelQuery string
	// SpotDayQuery prefixes a date in a spot day link: "?day=" or
	// "?model=<id>&day=" (built here, as html/template rejects a
	// conditional "?" / "&" inside a URL).
	SpotDayQuery string
}

// OrderedItems returns the favorites in display order, falling back to buoys
// followed by spots when Items was not explicitly populated.
func (p ForecastSummaryPage) OrderedItems() []FavoriteSummaryItem {
	if len(p.Items) > 0 {
		return p.Items
	}
	items := make([]FavoriteSummaryItem, 0, len(p.Buoys)+len(p.Spots))
	for i := range p.Buoys {
		items = append(items, FavoriteSummaryItem{Buoy: &p.Buoys[i]})
	}
	for i := range p.Spots {
		items = append(items, FavoriteSummaryItem{Spot: &p.Spots[i]})
	}
	return items
}

func newForecastSummaryPage(buoys []BuoyWithSummary, spots []SpotFavorite, detailed bool, modelID string) ForecastSummaryPage {
	return newOrderedForecastSummaryPage(buoys, spots, nil, detailed, modelID)
}

func newOrderedForecastSummaryPage(buoys []BuoyWithSummary, spots []SpotFavorite, order []favoriteKey, detailed bool, modelID string) ForecastSummaryPage {
	items := make([]FavoriteSummaryItem, 0, len(buoys)+len(spots))
	if len(order) == 0 {
		for i := range buoys {
			items = append(items, FavoriteSummaryItem{Buoy: &buoys[i]})
		}
		for i := range spots {
			items = append(items, FavoriteSummaryItem{Spot: &spots[i]})
		}
	} else {
		buoyByID := make(map[string]*BuoyWithSummary, len(buoys))
		for i := range buoys {
			buoyByID[buoys[i].ID] = &buoys[i]
		}
		spotByID := make(map[string]*SpotFavorite, len(spots))
		for i := range spots {
			spotByID[spots[i].ID] = &spots[i]
		}
		seen := make(map[favoriteKey]bool, len(buoys)+len(spots))
		for _, k := range order {
			if seen[k] {
				continue
			}
			if k.Kind == "buoy" {
				if b, ok := buoyByID[k.ID]; ok {
					seen[k] = true
					items = append(items, FavoriteSummaryItem{Buoy: b})
				}
			} else if k.Kind == "spot" {
				if s, ok := spotByID[k.ID]; ok {
					seen[k] = true
					items = append(items, FavoriteSummaryItem{Spot: s})
				}
			}
		}
		for i := range buoys {
			k := favoriteKey{Kind: "buoy", ID: buoys[i].ID}
			if !seen[k] {
				seen[k] = true
				items = append(items, FavoriteSummaryItem{Buoy: &buoys[i]})
			}
		}
		for i := range spots {
			k := favoriteKey{Kind: "spot", ID: spots[i].ID}
			if !seen[k] {
				seen[k] = true
				items = append(items, FavoriteSummaryItem{Spot: &spots[i]})
			}
		}
	}
	page := ForecastSummaryPage{Buoys: buoys, Spots: spots, Items: items, Detailed: detailed, ModelQuery: modelQuery(modelID), SpotDayQuery: "?day="}
	if page.ModelQuery != "" {
		page.SpotDayQuery = page.ModelQuery + "&day="
	}
	return page
}

// renderForecastSummary renders the user's favorites. modelID picks the wave
// model behind the forecasts: the default model's buoy outlooks come from the
// NOAA bulletins, while other models sample their own grid at the buoy.
func renderForecastSummary(w http.ResponseWriter, tmpl *template.Template, cache *Cache, uid string, db *sql.DB, forecastDir string, modelID string, detailed bool, loc *time.Location) {
	buoyIDs, spotIDs, orderKeys, err := getFavoriteKeysForUser(db, uid)
	if err != nil {
		log.Printf("Failed to get favorites for user: %v", err)
		http.Error(w, "failed to load favorites", http.StatusInternalServerError)
		return
	}
	renderFavoritesSummaryOrdered(w, tmpl, cache, buoyIDs, spotIDs, orderKeys, forecastDir, modelID, detailed, loc)
}

// loadFavoriteSummaries builds a user's favorites with their current reports
// and outlooks, for the favorites page (HTML) and the mobile app (JSON).
func loadFavoriteSummaries(cache *Cache, uid string, db *sql.DB, forecastDir string, modelID string, loc *time.Location) ([]BuoyWithSummary, []SpotFavorite, []favoriteKey, error) {
	buoyIDs, spotIDs, orderKeys, err := getFavoriteKeysForUser(db, uid)
	if err != nil {
		log.Printf("Failed to get favorites for user: %v", err)
		return nil, nil, nil, err
	}
	buoys, spots, _ := loadFavoritesSummaryOrdered(cache, buoyIDs, spotIDs, orderKeys, forecastDir, modelID, loc)
	return buoys, spots, orderKeys, nil
}

// renderFavoritesSummary renders the outlook for a list of buoy and spot
// IDs, from an account (renderForecastSummary) or a signed-out visitor's
// browser (guestSummaryHandler).
func renderFavoritesSummary(w http.ResponseWriter, tmpl *template.Template, cache *Cache, buoyIDs, spotIDs []string, forecastDir string, modelID string, detailed bool, loc *time.Location) {
	renderFavoritesSummaryOrdered(w, tmpl, cache, buoyIDs, spotIDs, nil, forecastDir, modelID, detailed, loc)
}

func renderFavoritesSummaryOrdered(w http.ResponseWriter, tmpl *template.Template, cache *Cache, buoyIDs, spotIDs []string, order []favoriteKey, forecastDir string, modelID string, detailed bool, loc *time.Location) {
	buoys, spots, model := loadFavoritesSummaryOrdered(cache, buoyIDs, spotIDs, order, forecastDir, modelID, loc)
	err := tmpl.ExecuteTemplate(w, "forecastsummary", newOrderedForecastSummaryPage(buoys, spots, order, detailed, model.ID))
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
	}
}

func loadFavoritesSummaryOrdered(cache *Cache, buoyIDs, spotIDs []string, order []favoriteKey, forecastDir string, modelID string, loc *time.Location) ([]BuoyWithSummary, []SpotFavorite, ForecastModel) {
	model := resolveModel(modelID)
	staticDir := modelForecastDir(forecastDir, model.ID)
	// Bound the work even if an older database predates the write-time cap.
	// When an explicit unified order is present, cap in that order first so
	// top-ranked spots are not dropped behind lower-ranked buoys.
	if len(order) > 0 {
		if len(order) > maxFavoritesPerUser {
			order = order[:maxFavoritesPerUser]
		}
		buoyIDs = make([]string, 0, len(order))
		spotIDs = make([]string, 0, len(order))
		for _, k := range order {
			if k.Kind == "buoy" {
				buoyIDs = append(buoyIDs, k.ID)
			} else if k.Kind == "spot" {
				spotIDs = append(spotIDs, k.ID)
			}
		}
	} else {
		if len(buoyIDs) > maxFavoritesPerUser {
			buoyIDs = buoyIDs[:maxFavoritesPerUser]
		}
		remaining := maxFavoritesPerUser - len(buoyIDs)
		if len(spotIDs) > remaining {
			spotIDs = spotIDs[:remaining]
		}
	}
	spots := make([]SpotFavorite, 0, len(spotIDs))
	for _, spotID := range spotIDs {
		if spot, ok := spotStore.Get(spotID); ok {
			spots = append(spots, spotFavoriteEntry(staticDir, spot, loc))
		}
	}

	buoys := make([]BuoyWithSummary, len(buoyIDs))
	var wg sync.WaitGroup
	for i, buoyID := range buoyIDs {
		wg.Add(1)
		go func(i int, buoyID string) {
			defer wg.Done()

			entry := BuoyWithSummary{
				Buoy: Buoy{ID: buoyID, Name: stationStore.DisplayName(buoyID)},
			}
			if location, ok := stationStore.Location(buoyID); ok {
				entry.Latitude = location.Latitude
				entry.Longitude = location.Longitude
			}
			if since, offline := stationStore.OfflineSince(buoyID); offline {
				entry.Offline = true
				entry.OfflineSince = since.In(loc).Format("Jan 2")
			}
			if swellReport, reportErr := getSwellReport(buoyID); reportErr != nil {
				log.Printf("Error fetching swell report for buoy %s: %v", buoyID, reportErr)
			} else {
				entry.SwellReport = swellReport
			}
			if windReport, reportErr := getWindReport(buoyID); reportErr != nil {
				log.Printf("Error fetching wind report for buoy %s: %v", buoyID, reportErr)
			} else {
				entry.WindReport = windReport
			}

			forecastData, err := buoyForecastForModel(cache, staticDir, model, buoyID)
			if err != nil {
				log.Printf("Error fetching data for buoy %s: %v", buoyID, err)
				entry.HasError = true
				entry.ErrorMsg = "Forecast not available"
			} else {
				entry.Summary = generateForecastSummary(forecastData, loc)
				entry.Buoy.Forecast = forecastData
			}
			buoys[i] = entry
		}(i, buoyID)
	}
	wg.Wait()
	return buoys, spots, model
}

// buoyForecastForModel returns a buoy's forecast from the selected model.
// NOAA GFS-Wave uses the station's bulletin; alternate models have no
// bulletins, so their grid is sampled at the buoy's location instead.
func buoyForecastForModel(cache *Cache, staticDir string, model ForecastModel, buoyID string) (ForecastData, error) {
	if model.Default {
		return getForecast(cache, buoyID)
	}
	location, ok := stationStore.Location(buoyID)
	if !ok {
		return ForecastData{}, fmt.Errorf("no location for buoy %s", buoyID)
	}
	forecast, _ := gridSpotForecast(staticDir, location.Latitude, location.Longitude)
	if len(forecast.Forecast) == 0 {
		return ForecastData{}, fmt.Errorf("%s has no forecast near buoy %s", model.ID, buoyID)
	}
	return forecast, nil
}

func openDatabase(path string) *sql.DB {
	dsn := fmt.Sprintf("file:%s?_journal_mode=WAL&_busy_timeout=5000&_foreign_keys=on", path)
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		log.Fatalf("Failed to connect to database: %v", err)
	}

	if err := db.Ping(); err != nil {
		log.Fatalf("Failed to ping database: %v", err)
	}

	// Versioned migrations, tracked with PRAGMA user_version. Each entry is
	// one schema version: entry N upgrades a database at version N to N+1.
	// To evolve the schema, append a new []string of statements — never edit
	// an existing entry (released databases already ran it). Versions are
	// mirrored in ops/migrations/ (001_initial.sql, 002_favorite_order.sql)
	// for hand rebuilds.
	migrations := [][]string{
		{ // version 0 -> 1: initial schema
			`CREATE TABLE IF NOT EXISTS users (
				uid        TEXT PRIMARY KEY,
				created_at TEXT NOT NULL DEFAULT (datetime('now'))
			) WITHOUT ROWID`,
			// Favorites use natural composite keys: the pair IS the row, so
			// the primary key doubles as the "favorites for user" index and
			// duplicates are impossible by construction. station_id matches
			// buoys.station_id but is not a foreign key on purpose: the buoys
			// registry is refreshed from NDBC and a favorite must survive its
			// station temporarily dropping out of the feed.
			`CREATE TABLE IF NOT EXISTS user_buoys (
				uid        TEXT NOT NULL REFERENCES users (uid) ON DELETE CASCADE,
				station_id TEXT NOT NULL,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				PRIMARY KEY (uid, station_id)
			) WITHOUT ROWID`,
			// spot_id references data/spots.json (static per deploy), so
			// there is no table to foreign-key against.
			`CREATE TABLE IF NOT EXISTS user_spots (
				uid        TEXT NOT NULL REFERENCES users (uid) ON DELETE CASCADE,
				spot_id    TEXT NOT NULL,
				created_at TEXT NOT NULL DEFAULT (datetime('now')),
				PRIMARY KEY (uid, spot_id)
			) WITHOUT ROWID`,
			// Station registry, refreshed daily from NDBC (see stations.go).
			// Inactive rows are stations that stopped reporting; they are
			// kept so favorites keep resolving to a name.
			`CREATE TABLE IF NOT EXISTS buoys (
				station_id TEXT PRIMARY KEY,
				name       TEXT NOT NULL,
				latitude   REAL NOT NULL,
				longitude  REAL NOT NULL,
				active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
				last_seen  TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`,
			// Cache of surf zone geometry from api.weather.gov, fetched once
			// per zone (see surfzone.go). Rebuildable: safe to truncate.
			`CREATE TABLE IF NOT EXISTS surf_zones (
				zone_id    TEXT PRIMARY KEY,
				latitude   REAL NOT NULL,
				longitude  REAL NOT NULL,
				geometry   TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`,
		},
		{ // version 1 -> 2: custom ordering for favorites
			`ALTER TABLE user_buoys ADD COLUMN position INTEGER`,
			`ALTER TABLE user_spots ADD COLUMN position INTEGER`,
		},
	}

	var version int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		log.Fatalf("Failed to read schema version: %v", err)
	}
	if version > len(migrations) {
		log.Fatalf("Database schema version %d is newer than this binary understands (%d)", version, len(migrations))
	}
	for v := version; v < len(migrations); v++ {
		tx, err := db.Begin()
		if err != nil {
			log.Fatalf("Failed to start migration transaction for version %d: %v", v+1, err)
		}
		for _, m := range migrations[v] {
			if _, err := tx.Exec(m); err != nil {
				_ = tx.Rollback()
				log.Fatalf("Failed to migrate schema to version %d: %v", v+1, err)
			}
		}
		// PRAGMA does not support placeholders; v is a loop constant.
		if _, err := tx.Exec(fmt.Sprintf(`PRAGMA user_version = %d`, v+1)); err != nil {
			_ = tx.Rollback()
			log.Fatalf("Failed to record schema version %d: %v", v+1, err)
		}
		if err := tx.Commit(); err != nil {
			log.Fatalf("Failed to commit schema version %d: %v", v+1, err)
		}
	}
	return db
}

// maxFavoritePosition returns the highest custom position across a user's
// buoys and spots. Callers must hold favoriteMu.
func maxFavoritePosition(db *sql.DB, uid string) (int64, bool, error) {
	var maxPos sql.NullInt64
	err := db.QueryRow(`SELECT MAX(position) FROM (
		SELECT position FROM user_buoys WHERE uid = ?
		UNION ALL
		SELECT position FROM user_spots WHERE uid = ?
	)`, uid, uid).Scan(&maxPos)
	if err != nil {
		return 0, false, err
	}
	return maxPos.Int64, maxPos.Valid, nil
}

func insertUserBuoy(db *sql.DB, uid, buoyID string) error {
	favoriteMu.Lock()
	defer favoriteMu.Unlock()

	var exists bool
	if err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM user_buoys WHERE uid = ? AND station_id = ?)`, uid, buoyID).Scan(&exists); err != nil {
		return err
	}
	if exists {
		return nil
	}
	var count int
	if err := db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM user_buoys WHERE uid = ?) +
		(SELECT COUNT(*) FROM user_spots WHERE uid = ?)`, uid, uid).Scan(&count); err != nil {
		return err
	}
	if count >= maxFavoritesPerUser {
		return errFavoriteLimit
	}
	if _, err := db.Exec(`INSERT OR IGNORE INTO users (uid) VALUES (?)`, uid); err != nil {
		return err
	}
	maxPos, hasPos, err := maxFavoritePosition(db, uid)
	if err != nil {
		return err
	}
	if hasPos {
		_, err = db.Exec(`INSERT OR IGNORE INTO user_buoys (uid, station_id, position) VALUES (?, ?, ?)`, uid, buoyID, maxPos+1)
		return err
	}
	_, err = db.Exec(`INSERT OR IGNORE INTO user_buoys (uid, station_id) VALUES (?, ?)`, uid, buoyID)
	return err
}

func deleteUserBuoy(db *sql.DB, uid, buoyID string) error {
	_, err := db.Exec(`DELETE FROM user_buoys WHERE uid = ? AND station_id = ?`, uid, buoyID)
	return err
}

func getBuoysForUser(db *sql.DB, uid string) ([]string, error) {
	rows, err := db.Query(`SELECT station_id FROM user_buoys WHERE uid = ? ORDER BY CASE WHEN position IS NULL THEN 1 ELSE 0 END, position ASC, created_at ASC, station_id ASC`, uid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	buoys := []string{}
	for rows.Next() {
		var buoyID string
		if err := rows.Scan(&buoyID); err != nil {
			return nil, err
		}
		buoys = append(buoys, buoyID)
	}
	return buoys, rows.Err()
}

func insertUserSpot(db *sql.DB, uid, spotID string) error {
	favoriteMu.Lock()
	defer favoriteMu.Unlock()

	var exists bool
	if err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM user_spots WHERE uid = ? AND spot_id = ?)`, uid, spotID).Scan(&exists); err != nil {
		return err
	}
	if exists {
		return nil
	}
	var count int
	if err := db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM user_buoys WHERE uid = ?) +
		(SELECT COUNT(*) FROM user_spots WHERE uid = ?)`, uid, uid).Scan(&count); err != nil {
		return err
	}
	if count >= maxFavoritesPerUser {
		return errFavoriteLimit
	}
	if _, err := db.Exec(`INSERT OR IGNORE INTO users (uid) VALUES (?)`, uid); err != nil {
		return err
	}
	maxPos, hasPos, err := maxFavoritePosition(db, uid)
	if err != nil {
		return err
	}
	if hasPos {
		_, err = db.Exec(`INSERT OR IGNORE INTO user_spots (uid, spot_id, position) VALUES (?, ?, ?)`, uid, spotID, maxPos+1)
		return err
	}
	_, err = db.Exec(`INSERT OR IGNORE INTO user_spots (uid, spot_id) VALUES (?, ?)`, uid, spotID)
	return err
}

func deleteUserSpot(db *sql.DB, uid, spotID string) error {
	_, err := db.Exec(`DELETE FROM user_spots WHERE uid = ? AND spot_id = ?`, uid, spotID)
	return err
}

func getSpotsForUser(db *sql.DB, uid string) ([]string, error) {
	rows, err := db.Query(`SELECT spot_id FROM user_spots WHERE uid = ? ORDER BY CASE WHEN position IS NULL THEN 1 ELSE 0 END, position ASC, created_at ASC, spot_id ASC`, uid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	spots := []string{}
	for rows.Next() {
		var spotID string
		if err := rows.Scan(&spotID); err != nil {
			return nil, err
		}
		spots = append(spots, spotID)
	}
	return spots, rows.Err()
}

// requireAuth verifies the Firebase ID token from the Authorization header
// and stores the caller's UID in the context. The UID must always come from
// the verified token, never from request parameters.
func requireAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		if authClient == nil {
			c.AbortWithStatusJSON(http.StatusServiceUnavailable, gin.H{"error": "Sign-in is not configured on this server"})
			return
		}
		const prefix = "Bearer "
		header := c.GetHeader("Authorization")
		if !strings.HasPrefix(header, prefix) {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "Missing bearer token"})
			return
		}
		token, err := authClient.VerifyIDToken(c.Request.Context(), strings.TrimPrefix(header, prefix))
		if err != nil {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "Invalid ID token"})
			return
		}
		c.Set("uid", token.UID)
		c.Next()
	}
}

func validBuoyID(id string) bool {
	return stationStore.Has(id)
}

// themeCSSURL carries a hash of the embedded stylesheet, so browsers and
// caches fetch it anew whenever it changes.
var themeCSSURL = fmt.Sprintf("/assets/theme.css?v=%x", sha256.Sum256(webstatic.ThemeCSS))[:len("/assets/theme.css?v=")+12]

// pagesCSSURL is the compiled Tailwind stylesheet's URL, versioned likewise.
var pagesCSSURL = fmt.Sprintf("/assets/pages.css?v=%x", sha256.Sum256(webstatic.PagesCSS))[:len("/assets/pages.css?v=")+12]

// unitsJSURL is versioned the same way as the theme stylesheet.
var unitsJSURL = fmt.Sprintf("/assets/units.js?v=%x", sha256.Sum256(webstatic.UnitsJS))[:len("/assets/units.js?v=")+12]

// eventsJSURL is the analytics beacon script's URL, versioned likewise.
var eventsJSURL = fmt.Sprintf("/assets/events.js?v=%x", sha256.Sum256(webstatic.EventsJS))[:len("/assets/events.js?v=")+12]

// firebaseAuthJSURL is versioned likewise so auth bootstrap updates reach
// returning visitors immediately instead of waiting on a 1-hour cache.
var firebaseAuthJSURL = fmt.Sprintf("/assets/firebase-auth.js?v=%x", sha256.Sum256(webstatic.FirebaseAuthJS))[:len("/assets/firebase-auth.js?v=")+12]

// versionedAssetCacheControl caches an embedded asset for good when it is
// asked for by its current versioned URL (the version is its content hash),
// and briefly otherwise: a bare or stale URL may change on the next deploy.
func versionedAssetCacheControl(rawQuery, currentURL string) string {
	if rawQuery != "" && strings.HasSuffix(currentURL, "?"+rawQuery) {
		return "public, max-age=31536000, immutable"
	}
	return "public, max-age=3600"
}

func loadTemplates(templateDir string) *template.Template {
	tmpl := template.New("").Funcs(template.FuncMap{
		"json":        jsonForTemplate,
		"ripcolor":    ripRiskColor,
		"formatcount": formatCount,
		"bearing":     bearingLabel,
		// inc is i+1, for 1-based names such as CSS series slots
		"inc":        func(i int) int { return i + 1 },
		"buoyreport": buoyReport,
		// lastcrumb is a breadcrumb trail's last link (the spot's region)
		"lastcrumb": func(crumbs []Crumb) *Crumb {
			if len(crumbs) == 0 {
				return nil
			}
			return &crumbs[len(crumbs)-1]
		},
		// themecss is the theme stylesheet's URL, versioned by its
		// content so a deploy never pairs new markup with a cached
		// stylesheet that lacks its rules
		"themecss": func() string { return themeCSSURL },
		// pagescss is the compiled Tailwind stylesheet's URL, versioned
		// the same way
		"pagescss": func() string { return pagesCSSURL },
		// unitsjs is the display-units script's URL, versioned likewise
		"unitsjs": func() string { return unitsJSURL },
		// eventsjs is the analytics beacon script's URL (analytics.html)
		"eventsjs": func() string { return eventsJSURL },
		// analyticson reports whether first-party analytics is recording;
		// when it is off, pages do not load the beacon script at all
		"analyticson": func() bool { return analytics != nil },
		// firebaseauthjs is the Firebase auth bootstrap URL, versioned likewise
		"firebaseauthjs": func() string { return firebaseAuthJSURL },
		// pwajs is the service worker / install prompt script's URL
		"pwajs": func() string { return pwaJSURL },
		// modelquery is "?model=<id>", or "" for the default model
		"modelquery": modelQuery,
		// dict builds a map from key/value pairs, to hand a component
		// template several named values
		"dict": templateDict,
		// NWS remark fields are often a literal "None." — not worth a row
		"notnone": func(s string) bool {
			t := strings.ToLower(strings.TrimRight(strings.TrimSpace(s), "."))
			return t != "" && t != "none"
		},
	})
	template.Must(tmpl.ParseGlob(filepath.Join(templateDir, "components", "*.html")))
	template.Must(tmpl.ParseGlob(filepath.Join(templateDir, "pages", "*.html")))
	return tmpl
}

func formatCount(n int) string {
	digits := strconv.Itoa(n)
	for i := len(digits) - 3; i > 0; i -= 3 {
		digits = digits[:i] + "," + digits[i:]
	}
	return digits
}

// ripRiskColor mirrors RIP_COLORS in the map page: green/amber/red keyed on
// the first word of the NWS rip current risk phrase.
func ripRiskColor(risk string) template.CSS {
	fields := strings.Fields(strings.ToLower(risk))
	if len(fields) > 0 {
		switch fields[0] {
		case "low":
			return "#6fcf97"
		case "moderate":
			return "#eec478"
		case "high":
			return "#ef7a83"
		}
	}
	return "#a6aab2"
}

// templateDict turns "key", value, ... pairs into a map for a template.
func templateDict(pairs ...interface{}) (map[string]interface{}, error) {
	if len(pairs)%2 != 0 {
		return nil, fmt.Errorf("dict: odd number of arguments")
	}
	m := make(map[string]interface{}, len(pairs)/2)
	for i := 0; i < len(pairs); i += 2 {
		key, ok := pairs[i].(string)
		if !ok {
			return nil, fmt.Errorf("dict: key %v is not a string", pairs[i])
		}
		m[key] = pairs[i+1]
	}
	return m, nil
}

func jsonForTemplate(v interface{}) (template.JS, error) {
	data, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return template.JS(data), nil
}

func renderTemplate(c *gin.Context, tmpl *template.Template, name string, data interface{}) {
	renderTemplateStatus(c, tmpl, name, data, http.StatusOK)
}

// renderTemplateStatus renders a page with a status other than 200, such
// as a 503 while its data loads.
func renderTemplateStatus(c *gin.Context, tmpl *template.Template, name string, data interface{}, status int) {
	htmlBuffer := new(bytes.Buffer)
	if err := tmpl.ExecuteTemplate(htmlBuffer, name, data); err != nil {
		log.Println(err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Internal Server Error"})
		return
	}

	c.Header("Content-Type", "text/html; charset=utf-8")
	c.String(status, htmlBuffer.String())
}

var gzipGroup singleflight.Group

// ensureGzipSibling returns the path to an up-to-date .gz sibling of full,
// compressing it on first request when the pipeline didn't ship one. A .gz
// older than its source is treated as stale and rebuilt. singleflight keeps
// concurrent requests from compressing the same file twice.
func ensureGzipSibling(full string) (string, error) {
	gzPath := full + ".gz"
	src, err := os.Stat(full)
	if err != nil {
		return "", err
	}
	if gz, err := os.Stat(gzPath); err == nil && !gz.ModTime().Before(src.ModTime()) {
		return gzPath, nil
	}

	_, err, _ = gzipGroup.Do(gzPath, func() (interface{}, error) {
		data, err := os.ReadFile(full)
		if err != nil {
			return nil, err
		}
		tmp, err := os.CreateTemp(filepath.Dir(full), ".gz-tmp-*")
		if err != nil {
			return nil, err
		}
		defer os.Remove(tmp.Name())

		zw := gzip.NewWriter(tmp)
		if _, err := zw.Write(data); err != nil {
			tmp.Close()
			return nil, err
		}
		if err := zw.Close(); err != nil {
			tmp.Close()
			return nil, err
		}
		if err := tmp.Close(); err != nil {
			return nil, err
		}
		// Match the source mtime so the freshness check above keeps passing.
		if err := os.Chtimes(tmp.Name(), src.ModTime(), src.ModTime()); err != nil {
			return nil, err
		}
		return nil, os.Rename(tmp.Name(), gzPath)
	})
	if err != nil {
		return "", err
	}
	return gzPath, nil
}

// staticCacheControl picks the cache policy for a forecast file. Every run
// reuses the same filenames, so a bare URL may only be cached briefly: a
// long-lived copy would show the last run's frames on the new run's
// timeline. The map requests per-run files as ?run=<forecast_start>, and
// those URLs never change content while that run is current, so they can
// be cached for good. A run that is no longer current is not cached at
// all: the file on disk now belongs to a newer run, and caching it under
// the old run's URL would pin the mismatch.
// runBundleName matches forecast bundles, which are named per run
// (swell_20261028_12Z.bin) and so never change once published.
var runBundleName = regexp.MustCompile(`_\d{8}_\d{2}Z\.bin$`)

func staticCacheControl(path, requestedRun, currentRun string) string {
	switch {
	case strings.HasSuffix(path, "metadata.json"):
		return "public, max-age=60"
	case runBundleName.MatchString(path):
		return "public, max-age=604800, immutable"
	case requestedRun == "":
		return "public, max-age=300"
	case requestedRun == currentRun:
		return "public, max-age=604800, immutable"
	default:
		return "no-store"
	}
}

// currentRunID is metadata.json's forecast_start, cached via currentRunBundles.
func currentRunID(staticDir string) string {
	return windForecastStart(staticDir)
}

// staticHandler serves the static dir with cache headers. tides.json (~100KB
// of hourly series) goes to gzip-capable clients as a .gz sibling,
// generated and cached on demand.
func staticHandler(staticDir string) gin.HandlerFunc {
	return func(c *gin.Context) {
		clean := path.Clean("/" + c.Param("filepath"))
		full := filepath.Join(staticDir, filepath.FromSlash(clean))

		runDir := modelDirForStaticPath(staticDir, clean)
		c.Header("Cache-Control", staticCacheControl(clean, c.Query("run"), currentRunID(runDir)))

		if strings.HasSuffix(clean, "tides.json") && strings.Contains(c.GetHeader("Accept-Encoding"), "gzip") {
			if gzPath, err := ensureGzipSibling(full); err == nil {
				c.Header("Content-Encoding", "gzip")
				c.Header("Content-Type", "application/json")
				c.Header("Vary", "Accept-Encoding")
				c.File(gzPath)
				return
			}
		}
		c.File(full)
	}
}

func getenvDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func loadDotEnv(path string) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}

	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")

		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		value = strings.TrimSpace(value)
		if key == "" {
			continue
		}
		if _, exists := os.LookupEnv(key); exists {
			continue
		}

		if len(value) >= 2 {
			first := value[0]
			last := value[len(value)-1]
			if (first == '\'' && last == '\'') || (first == '"' && last == '"') {
				value = value[1 : len(value)-1]
			}
		}

		if err := os.Setenv(key, value); err != nil {
			return err
		}
	}
	return nil
}

func healthHandler(db *sql.DB, staticDir string, surfStore *SurfZoneStore) gin.HandlerFunc {
	return func(c *gin.Context) {
		problems := []string{}
		warnings := []string{}
		if err := db.Ping(); err != nil {
			problems = append(problems, "database unreachable")
		}

		// Beach forecasts degrade the page, not the service: an NWS outage
		// with zones still cached is a warning; no zones at all (and a
		// failing refresh) means the beach layer is actually down.
		if surfStore != nil {
			if err, zones := surfStore.LastError(), surfStore.ZoneCount(); err != nil {
				if zones == 0 {
					problems = append(problems, fmt.Sprintf("surf zone data unavailable: %v", err))
				} else {
					warnings = append(warnings, fmt.Sprintf("surf zone refresh: %v", err))
				}
			}
		}

		metadataPath := filepath.Join(staticDir, "metadata.json")
		if raw, err := os.ReadFile(metadataPath); err != nil {
			problems = append(problems, "metadata.json unreadable")
		} else {
			var meta struct {
				Timestamp string `json:"timestamp"`
			}
			if json.Unmarshal(raw, &meta) != nil {
				problems = append(problems, "metadata.json malformed")
			} else if ts, err := time.Parse(time.RFC3339, meta.Timestamp); err != nil {
				problems = append(problems, "metadata timestamp malformed")
			} else if time.Since(ts) > 24*time.Hour {
				problems = append(problems, fmt.Sprintf("contour data stale (%.0fh old)", time.Since(ts).Hours()))
			}
		}

		if len(problems) > 0 {
			c.JSON(http.StatusServiceUnavailable, gin.H{"status": "degraded", "problems": problems, "warnings": warnings})
			return
		}
		resp := gin.H{"status": "ok"}
		if len(warnings) > 0 {
			resp["warnings"] = warnings
		}
		c.JSON(http.StatusOK, resp)
	}
}

// run configures and starts the OpenSwells HTTP server. It blocks until the
// process receives an interrupt or termination signal.
func run() {
	// Runtime config comes from the environment, then the config
	// directory's env file (see paths.go). Under systemd the same file is
	// also the unit's EnvironmentFile, so loading it again changes nothing.
	envFile := filepath.Join(configDir(), appEnvFile)
	if err := loadDotEnv(envFile); err != nil {
		log.Printf("warning: failed to load %s: %v", envFile, err)
	}

	ctx := context.Background()

	// Firebase credentials are optional: without them the app still serves
	// forecasts, and sign-in and favorites are disabled (authClient stays nil).
	var err error
	credPath := firebaseCredentialsPath()
	if credPath == "" {
		log.Printf("no Firebase credentials (FIREBASE_CREDENTIALS unset, no %s); sign-in and favorites are disabled",
			filepath.Join(configDir(), firebaseKeyFile))
	} else if _, statErr := os.Stat(credPath); statErr != nil {
		log.Printf("warning: Firebase credentials not found at %q; sign-in and favorites are disabled: %v", credPath, statErr)
	} else {
		app, err := firebase.NewApp(ctx, nil, option.WithCredentialsFile(credPath))
		if err != nil {
			log.Fatalf("error initializing firebase app from %q: %v", credPath, err)
		}
		authClient, err = app.Auth(ctx)
		if err != nil {
			log.Fatalf("error getting firebase auth client: %v", err)
		}
	}

	dbPath := getenvDefault("DB_PATH", filepath.Join(dataDir(), "main.db"))
	forecastDir := getenvDefault("FORECAST_DIR", filepath.Join(dataDir(), "forecast"))
	if err := requireWritableDir(filepath.Dir(dbPath)); err != nil {
		log.Fatal(err)
	}
	if err := legacyDBGuard(dbPath, os.Getenv("DB_PATH") != ""); err != nil {
		log.Fatal(err)
	}
	log.Printf("database %s, forecasts %s", dbPath, forecastDir)
	go runForecastCacheWarmer(context.Background(), forecastDir)
	port := getenvDefault("PORT", "8081")

	db := openDatabase(dbPath)
	defer db.Close()

	// Product analytics are opt-in (ANALYTICS=on), so a self-hosted copy
	// records nothing unless its operator chooses to. They live in their own
	// database file, never main.db (see analytics.go).
	analyticsPath := getenvDefault("ANALYTICS_DB_PATH", filepath.Join(dataDir(), "analytics.db"))
	if !analyticsEnabled(os.Getenv("ANALYTICS")) {
		log.Printf("analytics off (set ANALYTICS=on to record first-party analytics)")
	} else if filepath.Clean(analyticsPath) == filepath.Clean(dbPath) {
		log.Printf("warning: analytics disabled: ANALYTICS_DB_PATH must not be the user database (%s)", dbPath)
	} else if adb, err := openAnalyticsDB(analyticsPath); err != nil {
		log.Printf("warning: analytics disabled: failed to open %s: %v", analyticsPath, err)
	} else {
		log.Printf("analytics %s", analyticsPath)
		analytics = NewAnalyticsRecorder(adb, getenvPositiveInt("ANALYTICS_RETENTION_DAYS", defaultRetentionDays))
		go analytics.Run(context.Background())
		defer analytics.Close()
	}

	stationStore = NewStationStore(db)
	if err := stationStore.Load(); err != nil {
		log.Fatalf("failed to load station list: %v", err)
	}
	go stationStore.RunRefresher()

	spotStore, err = NewSpotStore(getenvDefault("SPOTS_PATH", "./data/spots.json"))
	if err != nil {
		log.Fatalf("failed to load surf spots: %v", err)
	}
	camStore, err = NewCamStore(getenvDefault("CAMS_PATH", "./data/cams.json"))
	if err != nil {
		log.Printf("warning: failed to load live cams: %v", err)
		camStore = &CamStore{bySpot: map[string][]SpotCam{}}
	} else if camStore.Count() > 0 {
		log.Printf("loaded %d live cams across %d spots", camStore.Count(), camStore.SpotCount())
	}
	siteURL, err := canonicalSiteURL(getenvDefault("SITE_URL", "https://openswells.com"))
	if err != nil {
		log.Fatal(err)
	}
	regionTree = NewRegionTree(spotStore.All())
	if err := regionTree.checkUniqueNames(); err != nil {
		log.Printf("warning: %v", err)
	}
	go runSpotSnapshotWarmer(context.Background(), forecastDir, spotStore.All())
	go ensoTracker.run(context.Background(), filepath.Join(dataDir(), "enso"))
	landPath := getenvDefault("LAND_PATH", "./data/land_10m.bin.gz")
	if landStore, err = LoadLandStore(landPath); err != nil {
		log.Printf("warning: share cards will have no land: %v", err)
	}
	seoIndex, err := NewSEOIndex(siteURL, spotStore, regionTree, stationStore, forecastDir)
	if err != nil {
		log.Fatalf("failed to build SEO index: %v", err)
	}

	surfZoneStore := NewSurfZoneStore(db, strings.Split(getenvDefault("SURF_ZONE_STATES", "ca"), ","))
	if err := surfZoneStore.LoadGeometry(); err != nil {
		log.Printf("warning: failed to load surf zone geometry cache: %v", err)
	}
	go surfZoneStore.RunRefresher()

	if os.Getenv("GIN_MODE") == "" {
		gin.SetMode(gin.ReleaseMode)
	}
	router := gin.New()
	router.Use(gin.Logger(), gin.Recovery(), securityHeaders())

	cache := NewCache(3 * time.Hour)
	templateDir := getenvDefault("TEMPLATE_DIR", "./web/templates")
	tmpl := loadTemplates(templateDir)

	router.ForwardedByClientIP = true
	trustedProxies := strings.Split(getenvDefault("TRUSTED_PROXIES", "127.0.0.1,::1"), ",")
	if err := router.SetTrustedProxies(trustedProxies); err != nil {
		log.Fatalf("failed to set proxies: %v", err)
	}
	maxRateEntries := getenvPositiveInt("RATE_LIMIT_MAX_CLIENTS", 10000)
	publicLimiter := newKeyedRateLimiter(
		getenvPositiveInt("RATE_LIMIT_RPM", 120),
		getenvPositiveInt("RATE_LIMIT_BURST", 30),
		maxRateEntries,
	)
	staticLimiter := newKeyedRateLimiter(
		getenvPositiveInt("STATIC_RATE_LIMIT_RPM", 600),
		getenvPositiveInt("STATIC_RATE_LIMIT_BURST", 100),
		maxRateEntries,
	)
	expensiveLimiter := newKeyedRateLimiter(
		getenvPositiveInt("EXPENSIVE_RATE_LIMIT_RPM", 12),
		getenvPositiveInt("EXPENSIVE_RATE_LIMIT_BURST", 4),
		maxRateEntries,
	)
	summaryIPLimiter := newKeyedRateLimiter(
		getenvPositiveInt("SUMMARY_RATE_LIMIT_RPM", 6),
		getenvPositiveInt("SUMMARY_RATE_LIMIT_BURST", 2),
		maxRateEntries,
	)
	userLimiter := newKeyedRateLimiter(
		getenvPositiveInt("USER_RATE_LIMIT_RPM", 30),
		getenvPositiveInt("USER_RATE_LIMIT_BURST", 10),
		maxRateEntries,
	)
	expensiveConcurrency := concurrencyLimit(getenvPositiveInt("EXPENSIVE_MAX_CONCURRENT", 16))
	summaryConcurrency := concurrencyLimit(getenvPositiveInt("SUMMARY_MAX_CONCURRENT", 4))
	// Signed-out summaries are public, so they get their own slots and can
	// never starve signed-in users of theirs.
	guestSummaryConcurrency := concurrencyLimit(getenvPositiveInt("GUEST_SUMMARY_MAX_CONCURRENT", 2))

	frontendAssets, err := webstatic.FrontendAssets()
	if err != nil {
		log.Fatalf("Failed to load embedded frontend manifest: %v", err)
	}
	frontendDistFS, err := webstatic.FrontendSubFS()
	if err != nil {
		log.Fatalf("Failed to open embedded frontend dist FS: %v", err)
	}
	frontendFileServer := http.StripPrefix("/assets/dist/", http.FileServer(http.FS(frontendDistFS)))

	// Every page links /favicon.svg (pwameta); clients that skip the link
	// still ask for /favicon.ico, so serve the same icon there.
	favicon := func(c *gin.Context) {
		c.Header("Cache-Control", "public, max-age=86400")
		c.Data(http.StatusOK, "image/svg+xml", webstatic.FaviconSVG)
	}
	router.GET("/favicon.svg", favicon)
	router.GET("/favicon.ico", favicon)
	registerBrandRoutes(router, staticLimiter.middleware(clientIPKey))
	router.GET("/assets/dist/*filepath", staticLimiter.middleware(clientIPKey), func(c *gin.Context) {
		if strings.HasPrefix(c.Param("filepath"), "/assets/") {
			c.Header("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			c.Header("Cache-Control", "public, max-age=3600")
		}
		frontendFileServer.ServeHTTP(c.Writer, c.Request)
	})
	router.GET("/assets/firebase-auth.js", staticLimiter.middleware(clientIPKey), func(c *gin.Context) {
		c.Header("Cache-Control", versionedAssetCacheControl(c.Request.URL.RawQuery, firebaseAuthJSURL))
		c.Data(http.StatusOK, "application/javascript; charset=utf-8", webstatic.FirebaseAuthJS)
	})
	router.GET("/assets/theme.css", staticLimiter.middleware(clientIPKey), func(c *gin.Context) {
		c.Header("Cache-Control", "public, max-age=3600")
		c.Data(http.StatusOK, "text/css; charset=utf-8", webstatic.ThemeCSS)
	})
	router.GET("/assets/pages.css", staticLimiter.middleware(clientIPKey), func(c *gin.Context) {
		c.Header("Cache-Control", versionedAssetCacheControl(c.Request.URL.RawQuery, pagesCSSURL))
		c.Data(http.StatusOK, "text/css; charset=utf-8", webstatic.PagesCSS)
	})
	router.GET("/assets/units.js", staticLimiter.middleware(clientIPKey), func(c *gin.Context) {
		c.Header("Cache-Control", "public, max-age=3600")
		c.Data(http.StatusOK, "application/javascript; charset=utf-8", webstatic.UnitsJS)
	})
	router.GET("/assets/events.js", staticLimiter.middleware(clientIPKey), func(c *gin.Context) {
		c.Header("Cache-Control", versionedAssetCacheControl(c.Request.URL.RawQuery, eventsJSURL))
		c.Data(http.StatusOK, "application/javascript; charset=utf-8", webstatic.EventsJS)
	})
	router.GET("/static/*filepath", staticLimiter.middleware(clientIPKey), staticHandler(forecastDir))
	if err := registerPWARoutes(router, staticLimiter.middleware(clientIPKey)); err != nil {
		log.Fatalf("Failed to set up PWA routes: %v", err)
	}
	router.GET("/robots.txt", seoIndex.handleRobots)
	router.GET("/sitemap.xml", seoIndex.handleSitemapIndex)
	router.GET("/sitemaps/:name", seoIndex.handleSitemap)
	// Analytics beacons get their own limit and are registered before the
	// shared public limiter, so beacons never use up a visitor's page budget.
	eventsLimiter := newKeyedRateLimiter(
		getenvPositiveInt("EVENTS_RATE_LIMIT_RPM", 60),
		getenvPositiveInt("EVENTS_RATE_LIMIT_BURST", 30),
		maxRateEntries,
	)
	router.POST("/api/e", eventsLimiter.middleware(clientIPKey), analyticsEventHandler(siteHost(siteURL)))
	// Dynamic pages and APIs share a per-client ceiling. Expensive and
	// authenticated routes below have additional, tighter buckets.
	router.Use(publicLimiter.middleware(clientIPKey))
	router.Any("/__/auth/*filepath", firebaseAuthProxy())
	router.GET("/__/firebase/init.json", firebaseAuthProxy())
	router.GET("/healthz", healthHandler(db, forecastDir, surfZoneStore))
	router.GET("/api/buoys", publicCORS(), stationStore.handleList)
	router.GET("/api/models", publicCORS(), modelsHandler(forecastDir))
	router.GET("/api/wind/:stationId", publicCORS(), expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, windForecastHandler(forecastDir))
	router.GET("/api/beaches", publicCORS(), surfZoneStore.handleList)
	router.GET("/api/beach/:zoneId", publicCORS(), surfZoneStore.handleZone)
	router.GET("/api/spots", publicCORS(), spotStore.handleList)
	router.GET("/api/spots/:slug", publicCORS(), expensiveConcurrency, spotAPISnapshotHandler(forecastDir, siteURL))
	router.GET("/api/forecast", publicCORS(), expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, coordinateForecastHandler(forecastDir, siteURL))
	router.GET("/api/detail/spot/:slug", publicCORS(), expensiveConcurrency, spotDetailHandler(forecastDir, surfZoneStore, siteURL))
	router.GET("/api/spots/:slug/cams", spotCamsHandler())
	router.GET("/api/detail/buoy/:stationId", expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, buoyDetailHandler(cache, siteURL))
	// JSON for the mobile app's map cards (see mobile_api.go).
	router.GET("/api/spot-report/:spotID", expensiveConcurrency, spotSummaryHandler(forecastDir))
	router.GET("/api/buoy-report/:stationId", expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, buoySummaryHandler())

	// Public v1 API: clean, versioned endpoints with reports and forecasts
	// decoupled for spots and buoys. Legacy /api/* routes above remain intact.
	v1 := router.Group("/api/v1", publicCORS())
	v1.GET("/models", modelsHandler(forecastDir))
	v1.GET("/forecast", expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, coordinateForecastHandler(forecastDir, siteURL))
	v1.GET("/spots", spotStore.handleList)
	v1.GET("/regions", v1RegionsHandler(regionTree, siteURL))
	v1.GET("/spots/forecasts", expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, v1BulkForecastHandler(siteURL))
	v1.GET("/spots/:slug/report", expensiveConcurrency, v1SpotReportHandler(forecastDir, siteURL))
	v1.GET("/spots/:slug/forecast", expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, v1SpotForecastHandler(forecastDir, surfZoneStore, siteURL))
	v1.GET("/buoys", stationStore.handleList)
	v1.GET("/buoys/:stationId/report", expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, v1BuoyReportHandler(siteURL))
	v1.GET("/buoys/:stationId/forecast", expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, v1BuoyForecastHandler(cache, forecastDir, siteURL))
	v1.GET("/beaches", surfZoneStore.handleList)
	v1.GET("/beaches/:zoneId", surfZoneStore.handleZone)
	router.GET("/embed/spot/:slug", expensiveConcurrency, embedSpotHandler(tmpl, forecastDir, siteURL))
	router.GET(developersPagePath, developersPageHandler(tmpl, siteURL))
	router.GET("/surf-spots/:slug", expensiveConcurrency, spotPageHandler(tmpl, forecastDir, surfZoneStore, siteURL))
	router.GET("/surf-spots/:slug/card.jpg", expensiveConcurrency, spotCardHandler(forecastDir))
	router.GET("/surf-spots/:slug/heatmap.png", expensiveConcurrency, spotHeatmapHandler(forecastDir))
	router.GET("/surf-spots/:slug/exposure.png", staticLimiter.middleware(clientIPKey), spotExposureMapHandler())
	regionPages := regionHandler(tmpl, forecastDir, siteURL, regionTree)
	router.GET(regionIndexPath, expensiveConcurrency, regionPages)
	router.GET(regionIndexPath+"/*path", expensiveConcurrency, regionPages)
	router.GET(ensoPagePath, ensoPageHandler(tmpl, siteURL, forecastDir))
	router.GET(ensoPagePath+"/sst-anomaly.jpg", staticLimiter.middleware(clientIPKey), ensoSSTMapHandler)
	router.GET(ensoPagePath+"/card.jpg", staticLimiter.middleware(clientIPKey), ensoCardHandler)
	router.GET(ensoPagePath+"/swell-map.jpg", expensiveConcurrency, pacificSwellMapHandler(forecastDir))

	router.GET("/", func(c *gin.Context) {
		var published int64
		if t, ok := currentHeatmapMeta(forecastDir).Published(); ok {
			published = t.UnixMilli()
		}
		renderTemplate(c, tmpl, "landing.html", LandingPageData{
			SEO: SEOPage{
				Title:       "OpenSwells | Free 16-Day Surf Forecasts",
				Description: "Explore free 16-day swell forecasts, current conditions and live surf cams for thousands of surf spots worldwide.",
				Canonical:   siteURL + "/", OpenGraphTitle: "OpenSwells Surf Forecasts",
			},
			SpotCount:       spotStore.Count(),
			BuoyCount:       stationStore.ActiveCount(),
			CamCount:        camStore.SpotCount(),
			Live:            landing.reportForModel(forecastDir, spotStore, surfZoneStore, siteURL, c.Query("spot"), c.Query("model")),
			ENSO:            newENSOTeaser(ensoTracker.Current()),
			Board:           landing.ranking(forecastDir, spotStore),
			PublishedUnixMs: published,
		})
	})

	router.GET("/about", func(c *gin.Context) {
		renderTemplate(c, tmpl, "about.html", nil)
	})

	router.GET("/research", func(c *gin.Context) {
		renderTemplate(c, tmpl, "research.html", ResearchPageData{
			SEO: SEOPage{
				Title:          "OpenSwells SFNO Wave Model Research & Results | OpenSwells",
				Description:    "How we trained an 18.3M-parameter multi-swell Spherical Fourier Neural Operator (SFNO) on 13 years of ERA5 ocean waves and benchmarked it against NOAA GFS-Wave at NDBC buoys.",
				Canonical:      siteURL + "/research",
				OpenGraphTitle: "OpenSwells SFNO Wave Model Research & Results",
			},
			SpotCount: spotStore.Count(),
			BuoyCount: stationStore.ActiveCount(),
			Models:    listForecastModels(forecastDir),
		})
	})

	router.GET("/map", func(c *gin.Context) {
		renderTemplate(c, tmpl, "app_shell.html", AppShellPageData{
			SEO: SEOPage{
				Title:          "Interactive Surf Forecast Map | OpenSwells",
				Description:    "Explore swell, wind, tide, buoy, and surf-spot forecasts on the OpenSwells interactive map.",
				Canonical:      siteURL + "/map",
				OpenGraphTitle: "OpenSwells Interactive Surf Forecast Map",
			},
			JS:            frontendAssets.JS,
			CSS:           frontendAssets.CSS,
			AuthEnabled:   authClient != nil,
			InitialView:   "map",
			Models:        listForecastModels(forecastDir),
			SelectedModel: resolveModel(c.Query("model")),
		})
	})

	// Favorites work without an account (they live in the browser until
	// the visitor signs in), so the page renders even with sign-in off.
	renderFavoritesPage := func(c *gin.Context) {
		renderTemplate(c, tmpl, "app_shell.html", AppShellPageData{
			SEO: SEOPage{
				Title: "Favorites · OpenSwells",
			},
			JS:            frontendAssets.JS,
			CSS:           frontendAssets.CSS,
			AuthEnabled:   authClient != nil,
			InitialView:   "favorites",
			SearchView:    c.Request.URL.Path == "/favorites/search",
			Models:        listForecastModels(forecastDir),
			SelectedModel: resolveModel(c.Query("model")),
		})
	}
	router.GET("/favorites", renderFavoritesPage)
	router.GET("/favorites/search", renderFavoritesPage)

	// Full-page beach forecast, shown standalone or inside the map's modal
	// iframe (same pattern as /forecast/:stationId).
	router.GET("/beach/:zoneId", func(c *gin.Context) {
		zoneID := strings.ToUpper(c.Param("zoneId"))
		if !surfZoneIDRe.MatchString(zoneID) {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown zone"})
			return
		}
		f, ok := surfZoneStore.Get(zoneID)
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown zone"})
			return
		}
		renderTemplate(c, tmpl, "beach.html", f)
	})

	router.GET("/forecast/:stationId", expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, func(c *gin.Context) {
		stationId := c.Param("stationId")
		if !validBuoyID(stationId) {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown station"})
			return
		}

		swellreport, swellErr := getSwellReport(stationId)
		if swellErr != nil {
			log.Printf("Warning: failed to get swell report for buoy %s: %v", stationId, swellErr)
			swellreport = SwellReport{StationId: stationId}
		}

		windreport, windErr := getWindReport(stationId)
		if windErr != nil {
			log.Printf("Warning: failed to get wind report for buoy %s: %v", stationId, windErr)
			windreport = WindReport{StationId: stationId}
		}

		forecastdata, forecastErr := getForecast(cache, stationId)
		if forecastErr != nil {
			// Current NDBC observations and the GFS-Wave station bulletin are
			// independent. Keep the useful report when NOMADS has no bulletin
			// for a mapped station instead of replacing the page with a 500.
			log.Printf("Warning: forecast unavailable for buoy %s: %v", stationId, forecastErr)
			forecastdata = ForecastData{}
		}

		buoyName := stationStore.DisplayName(stationId)
		location, hasLoc := stationStore.Location(stationId)
		_, offline := stationStore.OfflineSince(stationId)
		returndata := BuoyPageData{
			SEO:              buoySEOPage(siteURL, stationId, buoyName, location, hasLoc, offline),
			ForecastData:     forecastdata,
			SwellReport:      swellreport,
			WindReport:       windreport,
			BuoyName:         buoyName,
			HasSwellError:    swellErr != nil,
			HasWindError:     windErr != nil,
			HasForecastError: forecastErr != nil,
			ForecastSummary:  generateForecastSummary(forecastdata, time.UTC),
			ShareURL:         siteURL + "/forecast/" + url.PathEscape(stationId),
		}
		if hasLoc {
			returndata.Latitude = location.Latitude
			returndata.Longitude = location.Longitude
		}
		renderTemplate(c, tmpl, "buoy.html", returndata)
	})

	reportHandler := func(c *gin.Context, templateName string) {
		stationId := c.Param("stationId")
		if !stationIDRe.MatchString(stationId) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid station ID"})
			return
		}
		windreport, err := getWindReport(stationId)
		if err != nil {
			log.Println(err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to get wind report"})
			return
		}
		swellreport, err := getSwellReport(stationId)
		if err != nil {
			log.Println(err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to get swell report"})
			return
		}
		renderTemplate(c, tmpl, templateName, ReportData{WindReport: windreport, SwellReport: swellreport})
	}

	router.GET("/report/:stationId", expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, func(c *gin.Context) {
		reportHandler(c, "report")
	})

	router.GET("/forecast-summary", requireAuth(), summaryIPLimiter.middleware(clientIPKey), userLimiter.middleware(authenticatedUserKey), summaryConcurrency, func(c *gin.Context) {
		c.Header("Content-Type", "text/html; charset=utf-8")
		renderForecastSummary(c.Writer, tmpl, cache, c.GetString("uid"), db, forecastDir, c.Query("model"), c.Query("detailed") == "1", viewerLocation(c.Query("tz")))
	})
	router.GET("/forecast-summary/guest", summaryIPLimiter.middleware(clientIPKey), guestSummaryConcurrency, guestSummaryHandler(tmpl, cache, forecastDir))

	realtimeHandler := func(c *gin.Context, extension string) {
		stationId := c.Param("stationId")
		if !stationIDRe.MatchString(stationId) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid station ID"})
			return
		}
		resp, err := ndbcClient.Get("https://www.ndbc.noaa.gov/data/realtime2/" + stationId + extension)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to fetch data"})
			return
		}
		defer resp.Body.Close()

		c.Header("Content-Type", resp.Header.Get("Content-Type"))
		c.Status(resp.StatusCode)
		io.Copy(c.Writer, resp.Body)
	}

	api := router.Group("/api")
	api.GET("/realtime/:stationId", publicCORS(), expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, func(c *gin.Context) {
		realtimeHandler(c, ".spec")
	})
	api.GET("/realtime/wind/:stationId", publicCORS(), expensiveLimiter.middleware(clientIPKey), expensiveConcurrency, func(c *gin.Context) {
		realtimeHandler(c, ".txt")
	})

	api.POST("/auth", func(c *gin.Context) {
		if authClient == nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"error": "Sign-in is not configured on this server"})
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
		var req struct {
			IDToken string `json:"idToken"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				c.JSON(http.StatusRequestEntityTooLarge, gin.H{"error": "Request body too large"})
				return
			}
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request"})
			return
		}

		token, err := authClient.VerifyIDToken(c.Request.Context(), req.IDToken)
		if err != nil {
			c.JSON(http.StatusUnauthorized, gin.H{"error": "Invalid ID token"})
			return
		}

		user, err := authClient.GetUser(c.Request.Context(), token.UID)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Error fetching user"})
			return
		}

		c.JSON(http.StatusOK, gin.H{
			"name":  user.DisplayName,
			"email": user.Email,
		})
	})

	favorites := api.Group("/favorites", requireAuth(), userLimiter.middleware(authenticatedUserKey))
	favorites.GET("", func(c *gin.Context) {
		uid := c.GetString("uid")
		buoys, spots, order, err := getFavoritesForUser(db, uid)
		if err != nil {
			log.Printf("Failed to get user favorites: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to get user favorites"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"buoys": buoys, "spots": spots, "order": order})
	})
	favorites.POST("", mergeFavoritesHandler(db))
	favorites.PUT("/order", reorderFavoritesHandler(db))
	// The favorites page's data as JSON, for the mobile app. Same cost and
	// limits as /forecast-summary.
	favorites.GET("/summary", summaryIPLimiter.middleware(clientIPKey), summaryConcurrency, favoritesSummaryHandler(cache, db, forecastDir))
	favorites.POST("/:buoyID", func(c *gin.Context) {
		buoyID := c.Param("buoyID")
		if !validBuoyID(buoyID) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Unknown buoy ID"})
			return
		}
		if err := insertUserBuoy(db, c.GetString("uid"), buoyID); err != nil {
			if errors.Is(err, errFavoriteLimit) {
				c.JSON(http.StatusConflict, gin.H{"error": fmt.Sprintf("Favorites are limited to %d locations", maxFavoritesPerUser)})
				return
			}
			log.Printf("Failed to insert user buoy: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to add favorite"})
			return
		}
		buoys, spots, order, err := getFavoritesForUser(db, c.GetString("uid"))
		if err != nil {
			c.JSON(http.StatusOK, gin.H{"message": "Favorite added"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"message": "Favorite added", "buoys": buoys, "spots": spots, "order": order})
	})
	favorites.DELETE("/:buoyID", func(c *gin.Context) {
		if err := deleteUserBuoy(db, c.GetString("uid"), c.Param("buoyID")); err != nil {
			log.Printf("Failed to delete user buoy: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to remove favorite"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"message": "Favorite removed"})
	})

	// Spot favorites live in their own group: gin can't mix a static
	// "spots" segment with the ":buoyID" wildcard above.
	spotFavorites := api.Group("/spot-favorites", requireAuth(), userLimiter.middleware(authenticatedUserKey))
	spotFavorites.POST("/:spotID", func(c *gin.Context) {
		spotID := c.Param("spotID")
		if _, ok := spotStore.Get(spotID); !ok {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Unknown spot ID"})
			return
		}
		if err := insertUserSpot(db, c.GetString("uid"), spotID); err != nil {
			if errors.Is(err, errFavoriteLimit) {
				c.JSON(http.StatusConflict, gin.H{"error": fmt.Sprintf("Favorites are limited to %d locations", maxFavoritesPerUser)})
				return
			}
			log.Printf("Failed to insert user spot: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to add favorite"})
			return
		}
		buoys, spots, order, err := getFavoritesForUser(db, c.GetString("uid"))
		if err != nil {
			c.JSON(http.StatusOK, gin.H{"message": "Favorite added"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"message": "Favorite added", "buoys": buoys, "spots": spots, "order": order})
	})
	spotFavorites.DELETE("/:spotID", func(c *gin.Context) {
		if err := deleteUserSpot(db, c.GetString("uid"), c.Param("spotID")); err != nil {
			log.Printf("Failed to delete user spot: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to remove favorite"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"message": "Favorite removed"})
	})

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           router,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       20 * time.Second,
		WriteTimeout:      90 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}

	go func() {
		log.Printf("listening on :%s", port)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("server error: %v", err)
		}
	}()

	shutdownCtx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	<-shutdownCtx.Done()

	log.Println("shutting down...")
	timeoutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(timeoutCtx); err != nil {
		log.Printf("graceful shutdown failed: %v", err)
	}
}
