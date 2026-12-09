package main

// Routes for the server-drawn images: spot and region share cards (Open
// Graph images) and the heatmap overlay for the spot page's exposure map.

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"log"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/sync/singleflight"
)

// imageCache holds encoded images by key. Keys carry the frame they were
// drawn from, so old entries are simply never asked for again; a full
// cache evicts one entry per insert. Concurrent misses for one key share
// a single render (a card render allocates ~25MB).
type imageCache struct {
	mu     sync.Mutex
	max    int
	data   map[string][]byte
	flight singleflight.Group
}

func newImageCache(max int) *imageCache {
	return &imageCache{max: max, data: map[string][]byte{}}
}

func (c *imageCache) get(key string) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	b, ok := c.data[key]
	return b, ok
}

func (c *imageCache) put(key string, b []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for k := range c.data {
		if len(c.data) < c.max {
			break
		}
		delete(c.data, k)
	}
	c.data[key] = b
}

// renderSlots caps simultaneous image renders. Each holds ~25MB of
// buffers and a core for 0.1-0.3s, and the app server has 1GB of RAM and
// one CPU: a burst of uncached cards (a crawler, a shared link unfurling
// in many places) waits its turn instead of exhausting memory.
var renderSlots = make(chan struct{}, 2)

func withRenderSlot(render func() ([]byte, error)) ([]byte, error) {
	renderSlots <- struct{}{}
	defer func() { <-renderSlots }()
	return render()
}

// getOrRender returns the cached image, rendering it once on a miss.
func (c *imageCache) getOrRender(key string, render func() ([]byte, error)) ([]byte, error) {
	if b, ok := c.get(key); ok {
		return b, nil
	}
	v, err, _ := c.flight.Do(key, func() (interface{}, error) {
		if b, ok := c.get(key); ok {
			return b, nil
		}
		b, err := withRenderSlot(render)
		if err == nil {
			c.put(key, b)
		}
		return b, err
	})
	if err != nil {
		return nil, err
	}
	return v.([]byte), nil
}

// serveFrameImage serves an image drawn from the current heatmap frame,
// cached under the frame it was drawn from. Without a frame (a publish in
// progress, no forecast yet) it draws one without the heatmap and
// serves it briefly, uncached, so the gap isn't pinned for an hour.
func serveFrameImage(c *gin.Context, staticDir string, cache *imageCache, name, contentType string, maxAge int, render func(frame *heatmapFrame) ([]byte, error)) {
	serveFrameImageAt(c, staticDir, cache, name, contentType, maxAge, time.Now(), render)
}

// serveFrameImageAt is serveFrameImage drawn from the frame nearest at.
func serveFrameImageAt(c *gin.Context, staticDir string, cache *imageCache, name, contentType string, maxAge int, at time.Time, render func(frame *heatmapFrame) ([]byte, error)) {
	frame, err := heatmapFrameAt(staticDir, at)
	var body []byte
	if err != nil {
		log.Printf("%s without heatmap: %v", strings.ReplaceAll(name, "\x00", " "), err)
		if body, err = withRenderSlot(func() ([]byte, error) { return render(nil) }); err != nil {
			c.Status(http.StatusInternalServerError)
			return
		}
		maxAge = 60
	} else if body, err = cache.getOrRender(name+"\x00"+frame.Version, func() ([]byte, error) { return render(frame) }); err != nil {
		c.Status(http.StatusInternalServerError)
		return
	}
	c.Header("Cache-Control", fmt.Sprintf("public, max-age=%d", maxAge))
	c.Data(http.StatusOK, contentType, body)
}

var (
	cardCache    = newImageCache(400) // ~65KB each
	previewCache = newImageCache(800) // ~10KB each
	mapCache     = newImageCache(300) // ~120KB each
)

// imageVersion names the hour an image shows, for its URL: a link shared
// in a later hour gets a fresh image instead of a messenger's cached one.
// The publish time tells apart a rerun of the same model cycle.
func imageVersion(staticDir string, now time.Time) string {
	meta := currentHeatmapMeta(staticDir)
	hour, ok := meta.hourNear(now)
	if !ok {
		return ""
	}
	v := fmt.Sprintf("%s-%03d", meta.ForecastStart, hour)
	if t, ok := meta.Published(); ok {
		v += "-" + strconv.FormatInt(t.Unix(), 36)
	}
	return v
}

// --- Spot cards ------------------------------------------------------------

// SpotCardPath is the spot's share card URL path; day (YYYY-MM-DD, or "")
// is a forecast day the card shows instead of now.
func SpotCardPath(staticDir, id, day string) string {
	path := "/surf-spots/" + id + "/card.jpg"
	q := url.Values{}
	if v := imageVersion(staticDir, time.Now()); v != "" {
		q.Set("v", v)
	}
	if day != "" {
		q.Set("day", day)
	}
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	return path
}

// validCardDay is day when it is a calendar date, else "".
func validCardDay(day string) string {
	if _, err := time.Parse("2006-01-02", day); err != nil || len(day) != 10 {
		return ""
	}
	return day
}

// cardDay is the forecast day a spot card shows and the hour of its
// heatmap: ?day= from tomorrow through the forecast's 16 days (in the
// spot's time zone) and its midday, else "" and now. Today is now.
func cardDay(spot Spot, day string, now time.Time) (string, time.Time) {
	loc := spotLocation(spot)
	date, err := time.ParseInLocation("2006-01-02", validCardDay(day), loc)
	if err != nil {
		return "", now
	}
	today := now.In(loc)
	start := time.Date(today.Year(), today.Month(), today.Day(), 0, 0, 0, 0, loc)
	if !date.After(start) || date.After(start.AddDate(0, 0, 16)) {
		return "", now
	}
	return day, time.Date(date.Year(), date.Month(), date.Day(), 12, 0, 0, 0, loc)
}

// spotCardInfo is what a spot card says and draws: the panel, the swells
// arriving, and the hour whose heatmap it shows.
type spotCardInfo struct {
	Panel  cardPanel
	Arrows []cardSwellArrow
	At     time.Time
	Day    string // the forecast day shown, "" for now
}

// spotCardContent describes the spot now, or on day (YYYY-MM-DD in the
// spot's time zone) when the forecast has it: that day's surf and rating
// as the spot page's day cards give them, and the swells and wind at
// midday.
func spotCardContent(staticDir string, spot Spot, day string, now time.Time) spotCardInfo {
	info := spotCardInfo{
		Panel: cardPanel{
			Title:    spotStore.SEOName(spot),
			Subtitle: spot.Region,
			Footer:   "openswells.com · 16-day forecasts",
		},
		At: now,
	}
	if info.Panel.Subtitle == "" {
		info.Panel.Subtitle = "Surf forecast"
	}
	forecastData, hours := spotForecast(staticDir, spot)
	loc := spotLocation(spot)
	if day = validCardDay(day); day != "" && len(forecastData.Forecast) > 0 {
		conditions := spotConditions(staticDir, spot, hours)
		summary := generateForecastSummary(forecastData, loc)
		applyConditionSummary(summary, conditionsFromRun(conditions, forecastData), loc)
		for _, d := range summary {
			if d.Date != day {
				continue
			}
			date, _ := time.ParseInLocation("2006-01-02", day, loc)
			info.Day, info.At = day, time.Date(date.Year(), date.Month(), date.Day(), 12, 0, 0, 0, loc)
			info.Panel.Label = strings.ToUpper(date.Format("Mon, Jan 2"))
			info.Panel.Big, info.Panel.Rating = surfFeet(d.WaveHeight), d.Condition
			if c, ok := conditionNearTime(conditions, info.At); ok && c.HasWind {
				info.Panel.Lines = append(info.Panel.Lines, fmt.Sprintf("Midday wind %.0f mph %s", c.WindMph, compassPoint(c.WindDir)))
			}
			if report, ok := spotReportAt(staticDir, spot, forecastData, info.At); ok {
				info.Arrows = spotCardArrows(report)
			}
			return info
		}
	}
	// Now: the snapshot every page shows, and the swells arriving.
	if snap, ok := spotSnapshotOrBuild(staticDir, spot); ok && snap.HasNow() {
		info.Panel.Label = "SURF NOW"
		info.Panel.Big, info.Panel.Rating = surfFeet(snap.Surf), snap.Rating
		if mph, err := strconv.ParseFloat(snap.WindMph, 64); err == nil {
			if dir, err := strconv.ParseFloat(snap.WindDir, 64); err == nil {
				info.Panel.Lines = append(info.Panel.Lines, windLine(mph, dir))
			} else {
				info.Panel.Lines = append(info.Panel.Lines, fmt.Sprintf("Wind %.0f mph", mph))
			}
		}
	}
	if report, ok := spotReport(staticDir, spot, forecastData); ok {
		info.Arrows = spotCardArrows(report)
	}
	return info
}

// windLine is e.g. "Wind 8 mph from the WNW".
func windLine(mph, dir float64) string {
	return fmt.Sprintf("Wind %.0f mph from the %s", mph, compassPoint(dir))
}

// conditionNearTime is the classified hour nearest t, within three hours.
func conditionNearTime(conds []HourlyCondition, t time.Time) (HourlyCondition, bool) {
	best, found := HourlyCondition{}, false
	var bestDiff int64
	for _, c := range conds {
		diff := c.UnixMs - t.UnixMilli()
		if diff < 0 {
			diff = -diff
		}
		if !found || diff < bestDiff {
			best, bestDiff, found = c, diff, true
		}
	}
	return best, found && bestDiff <= 3*3600*1000
}

// spotCardArrows are the swells arriving at the spot now, as the spot
// page's exposure map draws them: primary and secondary, the smaller on
// top so the larger never hides it.
func spotCardArrows(report SpotReport) []cardSwellArrow {
	type train struct {
		arrow cardSwellArrow
		scale float64
	}
	var trains []train
	add := func(kind, deg, ft, period string) {
		if pts, scale, ok := swellArrowShape(deg, ft); ok {
			trains = append(trains, train{cardSwellArrow{Kind: kind, Points: pts, Label: swellLabel(ft, period)}, scale})
		}
	}
	add("primary", report.PrimaryDegrees, report.PrimaryHeight, report.PrimaryPeriod)
	if report.HasSecondary {
		add("secondary", report.SecondaryDegrees, report.SecondaryHeight, report.SecondaryPeriod)
	}
	if len(trains) == 2 && trains[1].scale >= trains[0].scale {
		trains[0], trains[1] = trains[1], trains[0]
	}
	arrows := make([]cardSwellArrow, len(trains))
	for i, t := range trains {
		arrows[i] = t.arrow
	}
	return arrows
}

// swellLabel is a train's height and period as a card shows them, e.g.
// "2.3ft at 14s" (from "2.3" and "14.4"): whole feet from 10ft up and
// whole seconds, so the label stays short.
func swellLabel(ft, period string) string {
	h, err := strconv.ParseFloat(ft, 64)
	if err != nil {
		return ""
	}
	label := strconv.FormatFloat(h, 'f', 1, 64)
	if h >= 10 {
		label = strconv.FormatFloat(math.Round(h), 'f', 0, 64)
	}
	label = strings.TrimSuffix(label, ".0") + "ft"
	if p, err := strconv.ParseFloat(period, 64); err == nil && p > 0 {
		label += fmt.Sprintf(" at %.0fs", p)
	}
	return label
}

// spotCardSpanDeg is how much longitude a spot card shows: the coast
// around the beach, wide enough that the heatmap shows the swell's
// structure rather than one flat color.
const spotCardSpanDeg = 6

func spotCardHandler(staticDir string) gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("slug"))
		if !ok {
			c.Status(http.StatusNotFound)
			return
		}
		now := time.Now()
		day, at := cardDay(spot, c.Query("day"), now)
		serveFrameImageAt(c, staticDir, cardCache, "spot\x00"+spot.ID+"\x00"+day, "image/jpeg", 3600, at, func(frame *heatmapFrame) ([]byte, error) {
			info := spotCardContent(staticDir, spot, day, now)
			return renderSpotCard(frame, spot, info.Panel, info.Arrows)
		})
	}
}

// --- Region cards ----------------------------------------------------------

func regionCardPath(staticDir string, n *RegionNode) string {
	path := n.URL() + "/card.jpg"
	if v := imageVersion(staticDir, time.Now()); v != "" {
		path += "?v=" + v
	}
	return path
}

func regionCard(frame *heatmapFrame, n *RegionNode) ([]byte, error) {
	spots := n.Descendants()
	p := cardPanel{
		Title:  n.Name,
		Label:  "SURF SPOTS",
		Big:    formatCount(len(spots)),
		Footer: "Free 16-day surf forecasts",
	}
	if anc := n.Ancestors(); len(anc) > 0 {
		var names []string
		for i := len(anc) - 1; i >= 0; i-- {
			names = append(names, anc[i].Name)
		}
		p.Subtitle = strings.Join(names, ", ")
	} else {
		p.Subtitle = "Surf forecast"
	}
	if best, ok := bestSnapshot(spots, spotSnapshots.Current()); ok {
		p.Lines = append(p.Lines, fmt.Sprintf("Best now: %s at %s", surfFeet(best.Snap.Surf), best.Spot.Name))
	}
	view := n.cardView()
	r := 6.0
	if len(spots) > 60 {
		r = 4
	}
	return renderCard(frame, view, p, regionMarkers(spots, view, r))
}

type rankedSpot struct {
	Spot Spot
	Snap SpotSnapshot
}

// bestSnapshot is the spot rated highest now, preferring bigger surf on a
// tie.
func bestSnapshot(spots []Spot, snaps SnapshotSet) (rankedSpot, bool) {
	var best rankedSpot
	found := false
	for _, s := range spots {
		snap, ok := snaps.Get(s.ID)
		if !ok || !snap.HasNow() {
			continue
		}
		if !found || snap.Score > best.Snap.Score || (snap.Score == best.Snap.Score && snap.SurfHiFt > best.Snap.SurfHiFt) {
			best, found = rankedSpot{s, snap}, true
		}
	}
	return best, found
}

// --- Exposure map heatmap --------------------------------------------------

// previewSpanDeg is how much longitude the exposure map's heatmap covers:
// comfortably more than the map shows (about a fifth of a degree at its
// zoom), so it never runs out at the edges.
const (
	previewSpanDeg = 0.6
	previewPx      = 128
)

func spotPreviewView(spot Spot) mercView {
	return viewAt(spot.Lon, spot.Lat, previewSpanDeg, previewPx, previewPx, 0.5, 0.5)
}

func spotHeatmapHandler(staticDir string) gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("slug"))
		if !ok {
			c.Status(http.StatusNotFound)
			return
		}
		frame, err := currentHeatmapFrame(staticDir)
		if err != nil {
			c.Status(http.StatusNotFound)
			return
		}
		body, err := previewCache.getOrRender(spot.ID+"\x00"+frame.Version, func() ([]byte, error) {
			var buf bytes.Buffer
			enc := png.Encoder{CompressionLevel: png.BestSpeed}
			err := enc.Encode(&buf, frame.Render(spotPreviewView(spot), true))
			return buf.Bytes(), err
		})
		if err != nil {
			c.Status(http.StatusInternalServerError)
			return
		}
		// A versioned URL for the current hour never changes; anything
		// else (an old page asking for a past hour) gets the current
		// frame, briefly.
		if c.Query("v") == imageVersion(staticDir, time.Now()) {
			c.Header("Cache-Control", "public, max-age=86400")
		} else {
			c.Header("Cache-Control", "public, max-age=300")
		}
		c.Data(http.StatusOK, "image/png", body)
	}
}

// --- Exposure map coastline ------------------------------------------------

// The spot page's exposure map is a north-up square of land and water
// around the beach, under the page's SVG wedge and arrows. Drawn here from
// the share cards' Natural Earth land, it replaces a live MapLibre map
// (its library, style, tiles and fonts) with one small PNG.
const (
	exposureSpanDeg = 0.3 // the 1:10m coast stays recognizable down to about here
	exposurePx      = 448 // the square shows at up to 280 CSS px
)

var (
	exposureWater = color.RGBA{0xd4, 0xda, 0xdc, 0xff} // the page's .exposure-map background
	exposureLand  = cardLand                           // the app map's land
	exposureCache = newImageCache(1000)                // ~8KB each
)

func renderExposureMap(spot Spot) ([]byte, error) {
	view := viewAt(spot.Lon, spot.Lat, exposureSpanDeg, exposurePx, exposurePx, 0.5, 0.5)
	rgba := image.NewRGBA(image.Rect(0, 0, view.W, view.H))
	draw.Draw(rgba, rgba.Bounds(), image.NewUniform(exposureWater), image.Point{}, draw.Src)
	landStore.Draw(rgba, view, exposureLand)
	// Two colors and their blends: a 16-color palette is a third the size.
	img := image.NewPaletted(rgba.Bounds(), exposurePalette())
	draw.Draw(img, img.Bounds(), rgba, image.Point{}, draw.Src)
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestCompression}
	err := enc.Encode(&buf, img)
	return buf.Bytes(), err
}

// exposurePalette is water to land in 16 steps, enough for the
// antialiased coast.
func exposurePalette() color.Palette {
	p := make(color.Palette, 16)
	mix := func(a, b uint8, t float64) uint8 { return uint8(math.Round(float64(a) + (float64(b)-float64(a))*t)) }
	for i := range p {
		t := float64(i) / float64(len(p)-1)
		p[i] = color.RGBA{mix(exposureWater.R, exposureLand.R, t), mix(exposureWater.G, exposureLand.G, t), mix(exposureWater.B, exposureLand.B, t), 0xff}
	}
	return p
}

func spotExposureMapHandler() gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("slug"))
		if !ok {
			c.Status(http.StatusNotFound)
			return
		}
		body, err := exposureCache.getOrRender(spot.ID, func() ([]byte, error) { return renderExposureMap(spot) })
		if err != nil {
			c.Status(http.StatusInternalServerError)
			return
		}
		// Coastlines change only with a deploy of new land data.
		c.Header("Cache-Control", "public, max-age=604800")
		c.Data(http.StatusOK, "image/png", body)
	}
}

// --- Region page maps -----------------------------------------------------

// Region page maps are drawn at twice the size they show at.
const (
	regionMapW = 1600
	regionMapH = 560
)

func regionMapPath(staticDir string, n *RegionNode) string {
	path := n.URL() + "/map.jpg"
	if v := imageVersion(staticDir, time.Now()); v != "" {
		path += "?v=" + v
	}
	return path
}

// regionMap is the region's spots on the current swell heatmap.
func regionMap(frame *heatmapFrame, n *RegionNode) ([]byte, error) {
	spots := n.Descendants()
	view := n.mapView(regionMapW, regionMapH, 0)
	r := 8.0
	switch {
	case len(spots) > 1000:
		r = 3.5
	case len(spots) > 60:
		r = 5
	}
	return renderMap(frame, view, regionMarkers(spots, view, r))
}

// regionMarkers places spots in view, shifting each by a world when that
// brings it into the view (regions across the antimeridian).
func regionMarkers(spots []Spot, view mercView, r float64) []cardMarker {
	markers := make([]cardMarker, 0, len(spots))
	for _, s := range spots {
		lon := s.Lon
		for lon < view.X0 && lon+360 <= view.X1+180 {
			lon += 360
		}
		for lon > view.X1 && lon-360 >= view.X0-180 {
			lon -= 360
		}
		markers = append(markers, cardMarker{Lon: lon, Lat: s.Lat, R: r})
	}
	return markers
}
