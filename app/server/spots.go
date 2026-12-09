package main

// Surf spots: ~6k named breaks loaded from data/spots.json. Unlike buoys they
// have no station bulletin, so a spot's forecast is sampled from the
// pipeline's per-spot series, falling back to the coarse swell bundle the
// pipeline writes into the static dir — nearest wet grid point per forecast
// hour, interpolated to hourly rows so the buoy forecast template renders
// them unchanged.
//
// The spot list is static per deploy, so /api/spots serves bytes marshaled
// (and gzipped) once at startup.

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"html/template"
	"log"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/zsefvlol/timezonemapper"
)

var spotStore *SpotStore

type Spot struct {
	// Optional IANA override for small islands the coordinate lookup misses.
	TimeZone string  `json:"timezone,omitempty"`
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	Lat      float64 `json:"lat"`
	Lon      float64 `json:"lon"`
	Region   string  `json:"region,omitempty"`
	// Optional hand-tuned point to sample the wave grid at, for spots
	// where the nearest grid cell to the beach itself picks badly
	// (deep bays, island shadows).
	SampleLat *float64 `json:"sample_lat,omitempty"`
	SampleLon *float64 `json:"sample_lon,omitempty"`
	// Optional hand-tuned [from, to] arc of swell directions (degrees true,
	// clockwise) this break can receive; drives the condition classifier.
	SwellWindow []float64 `json:"swell_window,omitempty"`
	// Computed from a high-resolution coastline by
	// grib-parse-collect/spot_facing.py: the bearing the beach faces and
	// the arcs of open sea it sees. A hand-tuned SwellWindow wins.
	Facing    *float64     `json:"facing,omitempty"`
	OpenWater [][2]float64 `json:"open_water,omitempty"`
}

// samplePoint is where this spot reads the wave/wind grids.
func (s Spot) samplePoint() (lat, lon float64) {
	if s.SampleLat != nil && s.SampleLon != nil {
		return *s.SampleLat, *s.SampleLon
	}
	return s.Lat, s.Lon
}

type SpotStore struct {
	byID     map[string]Spot
	spots    []Spot
	seoNames map[string]string
	listJSON []byte // pre-marshaled /api/spots payload
	listGzip []byte
}

func NewSpotStore(path string) (*SpotStore, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var spots []Spot
	if err := json.Unmarshal(raw, &spots); err != nil {
		return nil, fmt.Errorf("parsing %s: %w", path, err)
	}

	byID := make(map[string]Spot, len(spots))
	validSpots := make([]Spot, 0, len(spots))
	nameCounts := make(map[string]int, len(spots))
	nameKeys := make(map[string]int, len(spots))
	list := make([]gin.H, 0, len(spots))
	for _, s := range spots {
		if s.ID == "" || s.Name == "" {
			continue
		}
		byID[s.ID] = s
		validSpots = append(validSpots, s)
		nameCounts[strings.ToLower(strings.TrimSpace(s.Name))]++
		nameKeys[spotNameKey(s)]++
		list = append(list, gin.H{
			"id": s.ID, "name": s.Name, "lat": s.Lat, "lon": s.Lon, "region": s.Region,
		})
	}
	listJSON, err := json.Marshal(list)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(listJSON); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	sort.Slice(validSpots, func(i, j int) bool { return validSpots[i].ID < validSpots[j].ID })
	seoNames := make(map[string]string, len(validSpots))
	coordinateCounts := make(map[string]int)
	for _, s := range validSpots {
		if nameKeys[spotNameKey(s)] > 1 {
			coordinateCounts[spotNameKey(s)+"\x00"+coordinateLabel(s.Lat, s.Lon)]++
		}
	}
	coordinateSequence := make(map[string]int)
	for _, s := range validSpots {
		if nameCounts[strings.ToLower(strings.TrimSpace(s.Name))] <= 1 {
			seoNames[s.ID] = s.Name
			continue
		}
		if nameKeys[spotNameKey(s)] <= 1 && strings.TrimSpace(s.Region) != "" {
			seoNames[s.ID] = fmt.Sprintf("%s (%s)", s.Name, s.Region)
			continue
		}
		coordinates := coordinateLabel(s.Lat, s.Lon)
		coordinateKey := spotNameKey(s) + "\x00" + coordinates
		seoNames[s.ID] = fmt.Sprintf("%s (%s)", s.Name, coordinates)
		if coordinateCounts[coordinateKey] > 1 {
			coordinateSequence[coordinateKey]++
			seoNames[s.ID] = fmt.Sprintf("%s (%s, location %d)", s.Name, coordinates, coordinateSequence[coordinateKey])
		}
	}
	return &SpotStore{byID: byID, spots: validSpots, seoNames: seoNames, listJSON: listJSON, listGzip: buf.Bytes()}, nil
}

func (s *SpotStore) Get(id string) (Spot, bool) {
	if s == nil {
		return Spot{}, false
	}
	sp, ok := s.byID[id]
	return sp, ok
}

func (s *SpotStore) Count() int {
	if s == nil {
		return 0
	}
	return len(s.byID)
}

func (s *SpotStore) All() []Spot {
	if s == nil {
		return nil
	}
	return s.spots
}

func spotNameKey(spot Spot) string {
	return strings.ToLower(strings.TrimSpace(spot.Name)) + "\x00" + strings.ToLower(strings.TrimSpace(spot.Region))
}

func coordinateLabel(lat, lon float64) string {
	latHemisphere, lonHemisphere := "N", "E"
	if lat < 0 {
		latHemisphere = "S"
		lat = -lat
	}
	if lon < 0 {
		lonHemisphere = "W"
		lon = -lon
	}
	return fmt.Sprintf("%.3f°%s, %.3f°%s", lat, latHemisphere, lon, lonHemisphere)
}

// SEOName is normally the human name. Region and coordinates only
// disambiguate source records whose names collide.
func (s *SpotStore) SEOName(spot Spot) string {
	if s != nil && s.seoNames[spot.ID] != "" {
		return s.seoNames[spot.ID]
	}
	return spot.Name
}

type NearbySpot struct {
	ID       string
	Name     string
	Region   string
	Distance float64
}

func haversineMiles(aLat, aLon, bLat, bLon float64) float64 {
	const earthRadiusMiles = 3958.8
	toRadians := math.Pi / 180
	dLat := (bLat - aLat) * toRadians
	dLon := (bLon - aLon) * toRadians
	a := math.Sin(dLat/2)*math.Sin(dLat/2) +
		math.Cos(aLat*toRadians)*math.Cos(bLat*toRadians)*math.Sin(dLon/2)*math.Sin(dLon/2)
	return 2 * earthRadiusMiles * math.Asin(math.Sqrt(a))
}

func (s *SpotStore) Nearby(spot Spot, limit int) []NearbySpot {
	return s.nearest(spot.Lat, spot.Lon, limit, spot.ID)
}

// nearest is the limit spots closest to (lat, lon), nearest first, leaving
// out the spot excludeID.
func (s *SpotStore) nearest(lat, lon float64, limit int, excludeID string) []NearbySpot {
	if s == nil || limit <= 0 {
		return nil
	}
	nearby := make([]NearbySpot, 0, limit)
	less := func(i, j int) bool {
		if nearby[i].Distance == nearby[j].Distance {
			return nearby[i].ID < nearby[j].ID
		}
		return nearby[i].Distance < nearby[j].Distance
	}
	for _, candidate := range s.spots {
		if candidate.ID == excludeID {
			continue
		}
		entry := NearbySpot{
			ID: candidate.ID, Name: candidate.Name, Region: candidate.Region,
			Distance: haversineMiles(lat, lon, candidate.Lat, candidate.Lon),
		}
		if len(nearby) < limit {
			nearby = append(nearby, entry)
			sort.Slice(nearby, less)
			continue
		}
		last := nearby[len(nearby)-1]
		if entry.Distance < last.Distance || (entry.Distance == last.Distance && entry.ID < last.ID) {
			nearby[len(nearby)-1] = entry
			sort.Slice(nearby, less)
		}
	}
	return nearby
}

// NearMeSpot is a spot in /api/spots-nearby: where it is, how far, and its
// surf now when the snapshots have it.
type NearMeSpot struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Region     string  `json:"region,omitempty"`
	Lat        float64 `json:"lat"`
	Lon        float64 `json:"lon"`
	DistanceMi float64 `json:"distanceMi"`
	Surf       string  `json:"surf,omitempty"` // e.g. "3–4ft"
	SurfHiFt   float64 `json:"surfHiFt,omitempty"`
	Rating     string  `json:"rating,omitempty"`
}

const (
	nearMeDefault = 8
	nearMeMax     = 20
)

// nearbyHandler lists the spots closest to ?lat=&lon= (the "Near me"
// buttons), each with its current surf from the snapshot cache, or built on
// the spot while the cache warms up after a restart. Callers round the
// position to ~1km, so responses cache well and the server never sees a
// precise location.
func (s *SpotStore) nearbyHandler(staticDir string) gin.HandlerFunc {
	return func(c *gin.Context) { s.handleNearby(c, staticDir) }
}

func (s *SpotStore) handleNearby(c *gin.Context, staticDir string) {
	lat, errLat := strconv.ParseFloat(c.Query("lat"), 64)
	lon, errLon := strconv.ParseFloat(c.Query("lon"), 64)
	if errLat != nil || errLon != nil || math.IsNaN(lat) || math.IsNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "lat and lon are required"})
		return
	}
	limit := nearMeDefault
	if n, err := strconv.Atoi(c.Query("limit")); err == nil && n > 0 {
		limit = min(n, nearMeMax)
	}
	snaps := spotSnapshots.Current()
	out := make([]NearMeSpot, 0, limit)
	for _, n := range s.nearest(lat, lon, limit, "") {
		spot, _ := s.Get(n.ID)
		entry := NearMeSpot{
			ID: n.ID, Name: n.Name, Region: n.Region, Lat: spot.Lat, Lon: spot.Lon,
			DistanceMi: math.Round(n.Distance*10) / 10,
		}
		snap, ok := snaps.Get(n.ID)
		if snaps == nil && staticDir != "" {
			snap, ok = buildSpotSnapshot(staticDir, spot, time.Now())
		}
		if ok && snap.HasNow() {
			entry.Surf, entry.SurfHiFt, entry.Rating = snap.Surf, snap.SurfHiFt, snap.Rating
		}
		out = append(out, entry)
	}
	c.Header("Cache-Control", "public, max-age=600")
	c.JSON(http.StatusOK, gin.H{"spots": out})
}

func (s *SpotStore) handleList(c *gin.Context) {
	if s == nil {
		c.JSON(http.StatusOK, []gin.H{})
		return
	}
	c.Header("Cache-Control", "public, max-age=3600")
	c.Header("Vary", "Accept-Encoding")
	if strings.Contains(c.GetHeader("Accept-Encoding"), "gzip") {
		c.Header("Content-Encoding", "gzip")
		c.Data(http.StatusOK, "application/json", s.listGzip)
		return
	}
	c.Data(http.StatusOK, "application/json", s.listJSON)
}

// --- Swell grid sampling --------------------------------------------------

type swellPoint struct {
	Lon, Lat float64
	H, P, D  [3]float64
	Has      [3]bool
	// Wind sea is only in the per-spot file; the coarse grids lack it.
	WindSea    waveTrain
	HasWindSea bool
}

// waveTrain is one wave system: height (m), mean period (s), and the
// direction it comes from (degrees true).
type waveTrain struct {
	H, P, D float64
}

// swellNearest is the coarse swell grid's nearest wet cell within ~3 deg of
// (lat, lon) at a forecast hour (the partitions grid is ~1.67 deg spaced,
// so anything farther is not this spot's water); the error means the run
// has no such hour.
func swellNearest(staticDir string, hour int, lat, lon float64) (swellPoint, bool, error) {
	b, err := loadRunBundle(staticDir, "swell")
	if err != nil {
		return swellPoint{}, false, err
	}
	f, err := b.frame(hour)
	if err != nil {
		return swellPoint{}, false, err
	}
	var vars [3][3]int
	for i := range vars {
		n := strconv.Itoa(i + 1)
		vars[i] = [3]int{b.varIndex("h" + n), b.varIndex("p" + n), b.varIndex("d" + n)}
	}
	for _, c := range b.nearbyCells(lat, lon, 9) {
		pt := swellPoint{Lat: c.Lat, Lon: c.Lon}
		found := false
		for i, v := range vars {
			h, okH := f.value(v[0], c.Index)
			p, okP := f.value(v[1], c.Index)
			d, okD := f.value(v[2], c.Index)
			if okH && okP && okD {
				pt.H[i], pt.P[i], pt.D[i] = h, p, d
				pt.Has[i] = true
				found = true
			}
		}
		if found {
			return pt, true, nil
		}
	}
	return swellPoint{}, false, nil
}

// --- NWPS nearshore point sampling ----------------------------------------
// NWPS CG1 point grids (nwps_points_<wfo>_<grid>_<run>.bin) carry the
// combined sea state (h/p/d) at ~2-4 km spacing out to 144 h. Where a spot
// falls inside a domain, that combined value becomes the forecast's
// headline number and the global partitions stay as the breakdown.

// H is the combined wind-wave-and-swell height (total sea state, what the
// heatmap shows); S is total swell with wind sea excluded; P/D are the
// dominant component's period and direction (usually the swell).
type nwpsPoint struct {
	Lon, Lat, H, S, P, D float64
}

// nwpsMaxDist2 is how far (squared degrees) a spot's NWPS cell may be:
// cells are a few km apart, so a nearest cell farther than ~0.1 deg means
// the spot is outside the domain, not that its cell is offshore.
const nwpsMaxDist2 = 0.01

// nwpsNearest is a domain's nearest wet cell within ~0.1 deg at an hour,
// with its squared-degree distance. Fields other than h missing at that
// cell read 0.
func nwpsNearest(staticDir string, d nwpsDomain, hour int, lat, lon float64) (nwpsPoint, float64, bool) {
	b, err := loadGridBundle(filepath.Join(staticDir, d.File))
	if err != nil {
		return nwpsPoint{}, 0, false
	}
	f, err := b.frame(hour)
	if err != nil {
		return nwpsPoint{}, 0, false
	}
	vh, vs, vp, vd := b.varIndex("h"), b.varIndex("s"), b.varIndex("p"), b.varIndex("d")
	for _, c := range b.nearbyCells(lat, lon, nwpsMaxDist2) {
		h, ok := f.value(vh, c.Index)
		if !ok {
			continue
		}
		s, _ := f.value(vs, c.Index)
		p, _ := f.value(vp, c.Index)
		dir, _ := f.value(vd, c.Index)
		return nwpsPoint{Lon: c.Lon, Lat: c.Lat, H: h, S: s, P: p, D: dir}, c.Dist, true
	}
	return nwpsPoint{}, 0, false
}

type nwpsDomain struct {
	WFO   string `json:"wfo"`
	Grid  string `json:"grid"`
	Hours []int  `json:"hours"`
	File  string `json:"file"` // the domain's bundle
}

// nwpsPointDomains is the nwps_points index from the run's metadata.
func nwpsPointDomains(staticDir string) []nwpsDomain {
	return currentRunBundles(staticDir).NwpsPoints
}

// nwpsDomainsNear keeps the domains whose lattice reaches (lat, lon), so a
// spot outside every domain (nearly all of them: NWPS covers a few
// offices' waters) skips the per-hour lookups altogether. A domain whose
// bundle can't be read is kept, and fails per hour as before.
func nwpsDomainsNear(staticDir string, domains []nwpsDomain, lat, lon float64) []nwpsDomain {
	var near []nwpsDomain
	for _, d := range domains {
		if b, err := loadGridBundle(filepath.Join(staticDir, d.File)); err == nil && !b.reaches(lat, lon, nwpsMaxDist2) {
			continue
		}
		near = append(near, d)
	}
	return near
}

// nwpsSample returns the combined sea state closest to the spot across every
// domain covering this hour (domains can overlap; the nearest cell wins).
func nwpsSample(staticDir string, domains []nwpsDomain, hour int, lat, lon float64) *nwpsPoint {
	var best *nwpsPoint
	bestDist := math.MaxFloat64
	for _, d := range domains {
		covered := false
		for _, h := range d.Hours {
			if h == hour {
				covered = true
				break
			}
		}
		if !covered {
			continue
		}
		if p, dist, ok := nwpsNearest(staticDir, d, hour, lat, lon); ok && dist < bestDist {
			pCopy := p
			best, bestDist = &pCopy, dist
		}
	}
	return best
}

// lerpAngle interpolates degrees along the shortest arc.
func lerpAngle(a, b, frac float64) float64 {
	diff := math.Mod(b-a+540, 360) - 180
	return math.Mod(a+diff*frac+360, 360)
}

// partitionPerms are the ways to pair one sample's three partition slots
// with another's.
var partitionPerms = [6][3]int{{0, 1, 2}, {0, 2, 1}, {1, 0, 2}, {1, 2, 0}, {2, 0, 1}, {2, 1, 0}}

// partitionUnmatched is what leaving a wave train unpaired costs, in
// partitionDistance units: a pair farther apart than twice this (say 6 s of
// period, 60 degrees of direction, or 3 s and 30 degrees together) is two
// different swells rather than one that changed.
const partitionUnmatched = 1.0

// partitionDistance is how unlike two wave trains are: 1 per 3 s of period
// or 30 degrees of direction. Height is left out, since a swell filling in
// or fading doubles or halves within hours while keeping its period and
// direction.
func partitionDistance(a, b swellPoint, i, j int) float64 {
	return math.Abs(a.P[i]-b.P[j])/3 + angDiff(a.D[i], b.D[j])/30
}

// matchPartitions pairs a's partition slots with b's: match[i] is the slot
// of b holding the swell in a's slot i, or -1 when b has no such swell.
//
// The model numbers a point's partitions by size, hour by hour, so a swell
// keeps no fixed slot: when a building swell overtakes a fading one they
// trade places. Pairing by slot would then interpolate each into the other
// (a 16 s groundswell and a 7 s windswell meeting at a 11 s swell that
// never existed), which is what rows between 3-hourly samples showed about
// one time in six.
func matchPartitions(a, b swellPoint) [3]int {
	best, bestCost := partitionPerms[0], math.MaxFloat64
	for _, perm := range partitionPerms {
		cost := 0.0
		for i, j := range perm {
			switch {
			case a.Has[i] && b.Has[j]:
				cost += math.Min(partitionDistance(a, b, i, j), 2*partitionUnmatched)
			case a.Has[i] || b.Has[j]:
				cost += partitionUnmatched
			}
		}
		if cost < bestCost-1e-9 { // ties keep the earlier, more slot-aligned pairing
			best, bestCost = perm, cost
		}
	}
	match := [3]int{-1, -1, -1}
	for i, j := range best {
		if a.Has[i] && b.Has[j] && partitionDistance(a, b, i, j) < 2*partitionUnmatched {
			match[i] = j
		}
	}
	return match
}

// lerpSwell blends two grid samples. Each partition is interpolated toward
// the same swell in the later sample, whichever slot that is in (see
// matchPartitions); one with no counterpart holds the earlier sample's
// values, so a system fading out doesn't blend with an unrelated one.
func lerpSwell(a, b swellPoint, frac float64) swellPoint {
	out := a
	for i, j := range matchPartitions(a, b) {
		if j >= 0 {
			out.H[i] = a.H[i] + (b.H[j]-a.H[i])*frac
			out.P[i] = a.P[i] + (b.P[j]-a.P[i])*frac
			out.D[i] = lerpAngle(a.D[i], b.D[j], frac)
		}
	}
	if a.HasWindSea && b.HasWindSea {
		out.WindSea = waveTrain{
			H: a.WindSea.H + (b.WindSea.H-a.WindSea.H)*frac,
			P: a.WindSea.P + (b.WindSea.P-a.WindSea.P)*frac,
			D: lerpAngle(a.WindSea.D, b.WindSea.D, frac),
		}
	}
	return out
}

// lerpNwps blends two nearshore samples; when only the earlier end exists
// (the 144 h NWPS horizon falls mid-interval) its value is held.
func lerpNwps(a, b *nwpsPoint, frac float64) *nwpsPoint {
	if a == nil {
		return nil
	}
	out := *a
	if b != nil {
		out.H = a.H + (b.H-a.H)*frac
		out.S = a.S + (b.S-a.S)*frac
		out.P = a.P + (b.P-a.P)*frac
		out.D = lerpAngle(a.D, b.D, frac)
	}
	return &out
}

// swellRow renders one forecast row. With an NWPS sample the combined
// nearshore sea state is the headline (primary) and the global partitions
// shift down a slot as the breakdown; without one the partitions fill the
// slots from primary as before.
func swellRow(p swellPoint, n *nwpsPoint, t time.Time) ForecastRow {
	row := ForecastRow{
		Date: fmt.Sprintf("%d %d", t.Day(), t.Hour()),
		Time: t,
	}
	slots := []*[3]*string{
		{&row.PrimaryWaveHeight, &row.PrimaryPeriod, &row.PrimaryDegrees},
		{&row.SecondaryWaveHeight, &row.SecondaryPeriod, &row.SecondaryDegrees},
		{&row.TertiaryWaveHeight, &row.TertiaryPeriod, &row.TertiaryDegrees},
		{&row.QuaternaryWaveHeight, &row.QuaternaryPeriod, &row.QuaternaryDegrees},
	}
	next := 0
	if n != nil {
		*slots[0][0] = fmt.Sprintf("%.1f", n.H)
		*slots[0][1] = fmt.Sprintf("%.1f", n.P)
		*slots[0][2] = fmt.Sprintf("%.0f", n.D)
		next = 1
	}
	for i := 0; i < 3 && next < len(slots); i++ {
		if !p.Has[i] {
			continue
		}
		*slots[next][0] = fmt.Sprintf("%.1f", p.H[i])
		*slots[next][1] = fmt.Sprintf("%.1f", p.P[i])
		*slots[next][2] = fmt.Sprintf("%.0f", p.D[i])
		next++
	}
	if p.HasWindSea {
		row.WindSeaHeight = fmt.Sprintf("%.1f", p.WindSea.H)
		row.WindSeaPeriod = fmt.Sprintf("%.1f", p.WindSea.P)
		row.WindSeaDegrees = fmt.Sprintf("%.0f", p.WindSea.D)
	}
	return row
}

// swellComps extracts the trains present in a grid sample, wind sea
// included, for the condition classifier.
func swellComps(p swellPoint) []SwellComponent {
	comps := make([]SwellComponent, 0, 4)
	for i := 0; i < 3; i++ {
		if p.Has[i] {
			comps = append(comps, SwellComponent{HeightM: p.H[i], PeriodS: p.P[i], DirDeg: p.D[i]})
		}
	}
	if p.HasWindSea && p.WindSea.H > 0 {
		comps = append(comps, SwellComponent{HeightM: p.WindSea.H, PeriodS: p.WindSea.P, DirDeg: p.WindSea.D, WindSea: true})
	}
	return comps
}

// spotSample is one model hour at a spot: the swell partitions plus the
// NWPS nearshore sea state when the spot lies inside a domain.
type spotSample struct {
	hour int
	p    swellPoint
	nwps *nwpsPoint
}

// spotForecast builds a buoy-bulletin-shaped forecast for a spot, with
// hourly rows (the forecast chart assumes consecutive hourly rows, like
// bulletins). It reads the spot's full-resolution series from
// spot_forecasts.json.gz and falls back to the coarse map grids when the
// file doesn't cover the spot.
// The second return is the same hourly timeline as wave trains (swell
// partitions plus wind sea, rescaled to the NWPS nearshore sea state where
// there is one; see calibrateNearshore), feeding the condition classifier.
func spotForecast(staticDir string, spot Spot) (ForecastData, []hourSwells) {
	lat, lon := spot.samplePoint()
	if set, series, ok := spotSeriesFor(staticDir, spot.ID); ok {
		if forecast, hours := fileSpotForecast(staticDir, set, series, lat, lon); len(forecast.Forecast) > 0 {
			return forecast, hours
		}
	}
	return gridSpotForecast(staticDir, lat, lon)
}

// maxBridgeHours is the longest stretch between model samples that is
// interpolated across. The model's own cadence is 3 hours past f120, so
// this bridges one failed forecast hour anywhere in a run and no more.
const maxBridgeHours = 6

// fileSpotForecast uses the spot's own series. A failed hour is null in
// the file; a short hole is interpolated across like the gaps between
// 3-hourly samples (one failed download would otherwise cut a 16-day
// forecast off at that hour), while a hole longer than maxBridgeHours ends
// the forecast, or, among the hours before the run's start, drops what
// precedes it. Hours before the start come from earlier runs (see
// backfillSpotForecasts).
func fileSpotForecast(staticDir string, set *spotForecastSet, series *spotSeries, lat, lon float64) (ForecastData, []hourSwells) {
	start, err := time.Parse(forecastRunLayout, set.ForecastStart)
	if err != nil {
		return ForecastData{}, nil
	}
	var samples []spotSample
	for i, hour := range set.Hours {
		p, ok := series.point(i)
		if !ok {
			continue
		}
		if n := len(samples); n > 0 && hour-samples[n-1].hour > maxBridgeHours {
			if samples[n-1].hour >= 0 {
				break
			}
			samples = samples[:0]
		}
		samples = append(samples, spotSample{hour: hour, p: p})
	}
	if len(samples) == 0 || samples[len(samples)-1].hour < 0 {
		return ForecastData{}, nil // nothing from this run: don't show only the past
	}
	attachNwps(staticDir, samples, lat, lon)
	return buildSpotForecast(start, samples)
}

// attachNwps adds the nearshore sample to each hour. NWPS point grids are
// 3-hourly, so hours between them interpolate the neighboring samples.
// Hours backfilled from earlier runs have none: those runs' grids are gone.
func attachNwps(staticDir string, samples []spotSample, lat, lon float64) {
	domains := nwpsDomainsNear(staticDir, nwpsPointDomains(staticDir), lat, lon)
	if len(domains) == 0 {
		return
	}
	byHour := map[int]*nwpsPoint{}
	nwpsAt := func(hour int) *nwpsPoint {
		n, ok := byHour[hour]
		if !ok {
			n = nwpsSample(staticDir, domains, hour, lat, lon)
			byHour[hour] = n
		}
		return n
	}
	for i := range samples {
		hour := samples[i].hour
		if hour < 0 {
			continue
		}
		base := hour - hour%3
		if base == hour {
			samples[i].nwps = nwpsAt(hour)
			continue
		}
		samples[i].nwps = lerpNwps(nwpsAt(base), nwpsAt(base+3), float64(hour-base)/3)
	}
}

// buildSpotForecast interpolates model samples (hourly or 3-hourly) to
// hourly forecast rows.
func buildSpotForecast(start time.Time, samples []spotSample) (ForecastData, []hourSwells) {
	if len(samples) == 0 {
		return ForecastData{}, nil
	}
	var rows []ForecastRow
	var hours []hourSwells
	var nearshore []*nwpsPoint
	for i := 0; i < len(samples)-1; i++ {
		gap := samples[i+1].hour - samples[i].hour
		for sub := 0; sub < gap; sub++ {
			hour := samples[i].hour + sub
			frac := float64(sub) / float64(gap)
			p := lerpSwell(samples[i].p, samples[i+1].p, frac)
			n := lerpNwps(samples[i].nwps, samples[i+1].nwps, frac)
			t := start.Add(time.Duration(hour) * time.Hour)
			rows = append(rows, swellRow(p, n, t))
			hours = append(hours, hourSwells{Time: t, Comps: swellComps(p)})
			nearshore = append(nearshore, n)
		}
	}
	last := samples[len(samples)-1]
	lastT := start.Add(time.Duration(last.hour) * time.Hour)
	rows = append(rows, swellRow(last.p, last.nwps, lastT))
	hours = append(hours, hourSwells{Time: lastT, Comps: swellComps(last.p)})
	nearshore = append(nearshore, last.nwps)
	calibrateNearshore(hours, nearshore)

	return ForecastData{Forecast: rows, Date: start.Format("2006010215")}, hours
}

// gridSpotForecast is the coarse fallback: the nearest point of every
// 3-hourly ~1.67 deg swell grid.
// Only the leading gap-free run of hours is used: rows after a missing
// file would land on the wrong timeline slot.
func gridSpotForecast(staticDir string, lat, lon float64) (ForecastData, []hourSwells) {
	start, err := time.Parse("20060102_15Z", windForecastStart(staticDir))
	if err != nil {
		return ForecastData{}, nil
	}

	nwpsDomains := nwpsPointDomains(staticDir)
	var samples []spotSample
	for hour := 0; hour <= windMaxHour; hour += 3 {
		if n := len(samples); n > 0 && hour-samples[n-1].hour > maxBridgeHours {
			break // past the run's horizon, or a hole too long to bridge
		}
		p, ok, err := swellNearest(staticDir, hour, lat, lon)
		if err != nil {
			// Hour not in this run: models with a coarser cadence (SFNO is
			// 6-hourly) skip it and buildSpotForecast interpolates across.
			continue
		}
		if !ok {
			if len(samples) == 0 {
				return ForecastData{}, nil // no wave grid near this spot at all
			}
			// A later frame can occasionally omit a coastal cell. Keep the
			// valid leading run instead of discarding the entire forecast.
			break
		}
		samples = append(samples, spotSample{
			hour: hour,
			p:    p,
			nwps: nwpsSample(staticDir, nwpsDomains, hour, lat, lon),
		})
	}
	return buildSpotForecast(start, samples)
}

// spotWind is the spot's wind series: hourly from its own full-resolution
// cell when the spot file covers it, else the coarse wind grids. Wind only
// from backfilled hours doesn't count: the current run has none there.
func spotWind(staticDir string, spot Spot) []WindSample {
	if set, series, ok := spotSeriesFor(staticDir, spot.ID); ok {
		if samples := series.wind(set.Hours); len(samples) > 0 && samples[len(samples)-1].Hour >= 0 {
			return samples
		}
	}
	lat, lon := spot.samplePoint()
	return windSeriesFor(staticDir, lat, lon)
}

// spotFacing is the bearing (degrees true) from the beach toward open
// water: the middle of a curated swell window when the spot has one, then
// the coastline-derived facing, otherwise estimated as the bearing to the
// nearest wet wave-grid cell: the spot's full-resolution cell first, then
// the coarse grid when that cell sits too close to the spot to give a
// direction.
func spotFacing(staticDir string, spot Spot) (float64, bool) {
	if len(spot.SwellWindow) == 2 {
		return circularMid(spot.SwellWindow[0], spot.SwellWindow[1]), true
	}
	if spot.Facing != nil {
		return *spot.Facing, true
	}
	if _, series, ok := spotSeriesFor(staticDir, spot.ID); ok {
		if deg, ok := bearingToCell(spot, series.Cell[0], series.Cell[1]); ok {
			return deg, true
		}
	}
	p, ok, err := swellNearest(staticDir, 0, spot.Lat, spot.Lon)
	if err != nil || !ok {
		return 0, false
	}
	return bearingToCell(spot, p.Lat, p.Lon)
}

// bearingToCell is the bearing (degrees true) from the spot to a grid cell,
// false when the cell is on top of the spot and carries no direction.
func bearingToCell(spot Spot, lat, lon float64) (float64, bool) {
	dLon := lon - spot.Lon
	if dLon > 180 {
		dLon -= 360
	} else if dLon < -180 {
		dLon += 360
	}
	dx := dLon * math.Cos(spot.Lat*math.Pi/180)
	dy := lat - spot.Lat
	if math.Hypot(dx, dy) < 0.05 { // grid cell on top of the spot: no direction signal
		return 0, false
	}
	return math.Mod(math.Atan2(dx, dy)*180/math.Pi+360, 360), true
}

// spotConditions runs the classifier over a spot's hourly timeline.
func spotConditions(staticDir string, spot Spot, hours []hourSwells) []HourlyCondition {
	if len(hours) == 0 {
		return nil
	}
	windStart, err := time.Parse("20060102_15Z", windForecastStart(staticDir))
	var wind []WindSample
	if err == nil {
		wind = spotWind(staticDir, spot)
	}
	conds := conditionSeries(hours, wind, windStart, err == nil, spotBeach(staticDir, spot))
	markDaylight(conds, spot.Lat, spot.Lon)
	return conds
}

// conditionsFromRun drops the hours backfilled before the forecast's run,
// matching generateForecastSummary, so a day isn't rated by hours past.
func conditionsFromRun(conds []HourlyCondition, forecastData ForecastData) []HourlyCondition {
	start, ok := forecastRunStart(forecastData)
	if !ok {
		return conds
	}
	i := 0
	for i < len(conds) && conds[i].UnixMs < start.UnixMilli() {
		i++
	}
	return conds[i:]
}

// spotBeach gathers a spot's exposure for the classifier. Open water only
// applies without a hand-tuned window, which already accounts for it.
func spotBeach(staticDir string, spot Spot) beach {
	b := beach{Window: spot.SwellWindow}
	b.Facing, b.HasFacing = spotFacing(staticDir, spot)
	if len(spot.SwellWindow) != 2 {
		b.OpenWater = spot.OpenWater
	}
	return b
}

// --- Favorites drawer entries ---------------------------------------------

// SpotFavorite is one favorite-spot card in the forecast summary drawer.
// Report is the same current-hour model report the spot page leads with,
// since spots have no live observations to show.
type SpotFavorite struct {
	ID, Name, Region    string
	Latitude, Longitude float64
	Forecast            ForecastData
	Summary             []ForecastSummary
	CurrentConditions   []ConditionCandle
	// Outlook is the hourly surf height and rating behind the favorites
	// row's 16-day strip, from a day back so today's column is complete.
	Outlook   []OutlookHour
	Report    SpotReport
	HasReport bool
	HasError  bool
}

// OutlookHour is one hour of a favorite's 16-day strip: the surf range's
// top in feet, its label ("3–4ft"), and the rating. Trimmed from
// HourlyCondition because a favorites page carries one series per spot.
type OutlookHour struct {
	UnixMs int64   `json:"t"`
	HiFt   float64 `json:"ft"`
	Surf   string  `json:"surf"`
	Score  int     `json:"score"`
	Rating string  `json:"rating"`
	Light  bool    `json:"light"`
}

func outlookHours(conds []HourlyCondition, now time.Time) []OutlookHour {
	from := now.Add(-24 * time.Hour).UnixMilli()
	hours := make([]OutlookHour, 0, len(conds))
	for _, c := range conds {
		if c.UnixMs < from {
			continue
		}
		hours = append(hours, OutlookHour{UnixMs: c.UnixMs, HiFt: c.SurfHiFt, Surf: c.Surf, Score: c.Score, Rating: c.Rating, Light: c.Light})
	}
	return hours
}

func spotFavoriteEntry(staticDir string, spot Spot, loc *time.Location) SpotFavorite {
	entry := SpotFavorite{ID: spot.ID, Name: spot.Name, Region: spot.Region, Latitude: spot.Lat, Longitude: spot.Lon}
	forecastData, hours := spotForecast(staticDir, spot)
	if len(forecastData.Forecast) == 0 {
		entry.HasError = true
		return entry
	}
	entry.Forecast = forecastData
	entry.Summary = generateForecastSummary(forecastData, loc)
	conditions := spotConditions(staticDir, spot, hours)
	applyConditionSummary(entry.Summary, conditionsFromRun(conditions, forecastData), loc)
	entry.CurrentConditions = currentConditionCandles(conditions)
	entry.Outlook = outlookHours(conditions, time.Now())
	entry.Report, entry.HasReport = spotReport(staticDir, spot, forecastData)
	if c, ok := conditionNear(conditions, entry.Report.ValidUnixMs); ok && entry.HasReport {
		entry.Report.Surf = c.Surf
	}
	return entry
}

// --- Spot forecast page ---------------------------------------------------

// SpotReport is the spot page's "current report": the model forecast valid
// closest to now, standing in for the live observations a buoy would have.
// Heights are pre-converted to feet to match the buoy report cards.
type SpotReport struct {
	Valid                                              string // UTC fallback when JavaScript is unavailable
	ValidUnixMs                                        int64
	PrimaryHeight, PrimaryPeriod, PrimaryDegrees       string
	SecondaryHeight, SecondaryPeriod, SecondaryDegrees string
	HasSecondary                                       bool
	WindSpeed, WindDir                                 string // mph, degrees true
	HasWind                                            bool
	// Set when the primary values are NWPS nearshore data: the primary
	// height is then combined seas (wind waves + swell) and SwellHeight
	// is the true swell with wind sea excluded, in feet.
	SwellHeight string
	// Local wind sea, feet / seconds / degrees true.
	WindSeaHeight, WindSeaPeriod, WindSeaDegrees string
	HasWindSea                                   bool
	// Set when no swell is running and the primary card shows the
	// wind sea instead (enclosed seas, onshore blows).
	PrimaryIsWindSea bool
	// Breaking surf range at the beach this hour, e.g. "3–4ft".
	Surf string
}

// spotReport picks the forecast row whose valid time is closest to now
// (rows are hourly, so there is almost always one on the current hour) and
// the wind sample likewise.
func spotReport(staticDir string, spot Spot, forecastData ForecastData) (SpotReport, bool) {
	return spotReportAt(staticDir, spot, forecastData, time.Now())
}

// spotReportAt is spotReport for the hour nearest at (a share card for a
// future day reports its midday).
func spotReportAt(staticDir string, spot Spot, forecastData ForecastData, at time.Time) (SpotReport, bool) {
	lat, lon := spot.samplePoint()
	now := at.UTC()
	var report SpotReport

	best := -1
	var bestDiff time.Duration
	for i, row := range forecastData.Forecast {
		diff := row.Time.Sub(now)
		if diff < 0 {
			diff = -diff
		}
		if best == -1 || diff < bestDiff {
			best, bestDiff = i, diff
		}
	}
	if best == -1 || bestDiff > 6*time.Hour {
		return report, false
	}
	row := forecastData.Forecast[best]
	report.Valid = row.Time.Format("Jan 2 15:04 UTC")
	report.ValidUnixMs = row.Time.UnixMilli()

	toFeet := func(h string) string {
		meters, err := strconv.ParseFloat(h, 64)
		if err != nil {
			return ""
		}
		return fmt.Sprintf("%.1f", meters*3.28084)
	}
	report.PrimaryHeight = toFeet(row.PrimaryWaveHeight)
	report.PrimaryPeriod = row.PrimaryPeriod
	report.PrimaryDegrees = row.PrimaryDegrees
	report.SecondaryHeight = toFeet(row.SecondaryWaveHeight)
	report.SecondaryPeriod = row.SecondaryPeriod
	report.SecondaryDegrees = row.SecondaryDegrees
	report.HasSecondary = report.SecondaryHeight != ""
	report.WindSeaHeight = toFeet(row.WindSeaHeight)
	report.WindSeaPeriod = row.WindSeaPeriod
	report.WindSeaDegrees = row.WindSeaDegrees
	report.HasWindSea = report.WindSeaHeight != ""
	if report.PrimaryHeight == "" {
		if !report.HasWindSea {
			return report, false
		}
		report.PrimaryHeight, report.PrimaryPeriod, report.PrimaryDegrees =
			report.WindSeaHeight, report.WindSeaPeriod, report.WindSeaDegrees
		report.PrimaryIsWindSea = true
	}

	start, err := time.Parse("20060102_15Z", windForecastStart(staticDir))
	if err == nil {
		// NWPS swell magnitude at the nearest 3-hourly sample, so the card
		// can pair "seas" (the primary height) with the actual swell.
		hour := int(math.Round(row.Time.Sub(start).Hours()/3)) * 3
		if hour >= 0 {
			if n := nwpsSample(staticDir, nwpsDomainsNear(staticDir, nwpsPointDomains(staticDir), lat, lon), hour, lat, lon); n != nil {
				report.SwellHeight = fmt.Sprintf("%.1f", n.S*3.28084)
			}
		}
	}
	if err == nil {
		bestWind := -1
		var bestWindDiff time.Duration
		samples := spotWind(staticDir, spot)
		for i, s := range samples {
			diff := start.Add(time.Duration(s.Hour) * time.Hour).Sub(now)
			if diff < 0 {
				diff = -diff
			}
			if bestWind == -1 || diff < bestWindDiff {
				bestWind, bestWindDiff = i, diff
			}
		}
		if bestWind != -1 && bestWindDiff <= 6*time.Hour {
			report.WindSpeed = fmt.Sprintf("%.0f", samples[bestWind].Speed*2.23694)
			report.WindDir = fmt.Sprintf("%.0f", samples[bestWind].Dir)
			report.HasWind = true
		}
	}
	return report, true
}

// conditionNear is the classified hour at unixMs, if the series has it.
func conditionNear(conds []HourlyCondition, unixMs int64) (HourlyCondition, bool) {
	for _, c := range conds {
		if c.UnixMs == unixMs {
			return c, true
		}
	}
	return HourlyCondition{}, false
}

// spotLocation uses the beach coordinates, rather than the offshore model point.
func spotLocation(spot Spot) *time.Location {
	name := spot.TimeZone
	if name != "" {
		if loc, err := time.LoadLocation(name); err == nil {
			return loc
		}
		log.Printf("spot %q has invalid timezone override %q; using coordinate lookup", spot.ID, name)
	}
	name = timezonemapper.LatLngToTimezoneString(spot.Lat, spot.Lon)
	if name != "" {
		if loc, err := time.LoadLocation(name); err == nil {
			return loc
		}
	}
	log.Printf("spot %q timezone lookup failed at %.6f, %.6f (zone %q); using UTC", spot.ID, spot.Lat, spot.Lon, name)
	return time.UTC
}

type SpotPageData struct {
	TimeZone        string
	SEO             SEOPage
	ForecastData    ForecastData
	SwellReport     SwellReport // StationId feeds the template's wind fetch
	SpotName        string
	Region          string
	HasForecast     bool
	Report          SpotReport
	HasReport       bool
	Zone            SurfZoneForecast
	HasZone         bool
	ForecastSummary []ForecastSummary
	Conditions      []HourlyCondition
	HasConditions   bool
	// RunStartUnixMs is when the forecast's model run starts; the browser
	// rates days only from it on, like the server's summaries.
	RunStartUnixMs int64
	Facing         string // e.g. "SW 225°", empty when unknown
	Exposure       SpotExposure
	HasExposure    bool
	// ExposureMapURL is the exposure map's server-drawn coastline
	// (spotExposureMapHandler), under the wedge and arrows.
	ExposureMapURL string
	PageHeading    string
	Coordinates    string
	Latitude       float64
	Longitude      float64
	NearbySpots    []NearbySpot
	Tide           SpotTide
	HasTide        bool
	// Crumbs lead from the region pages down to the spot (Map alone
	// for a spot without a region).
	Crumbs  []Crumb
	Text    SpotText
	SiteURL string
	// Forecast model metadata for the model switcher dropdown.
	Model         ForecastModel
	Models        []ForecastModel
	ModelQuery    string
	ModelAmpQuery string
}

// facingLabel renders a facing bearing as "SW 225°" for the page header.
func facingLabel(deg float64) string {
	cardinals := []string{"N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"}
	idx := int(math.Round(math.Mod(deg, 360)/22.5)) % 16
	return fmt.Sprintf("%s %.0f°", cardinals[idx], deg)
}

// bearingLabel is facingLabel for a model direction string ("195" -> "SSW
// 195°"), empty when it is not a number.
func bearingLabel(deg string) string {
	d, err := strconv.ParseFloat(deg, 64)
	if err != nil {
		return ""
	}
	return facingLabel(d)
}

func spotPageHandler(tmpl *template.Template, staticDir string, zones *SurfZoneStore, siteURL string) gin.HandlerFunc {
	return func(c *gin.Context) {
		spot, ok := spotStore.Get(c.Param("slug"))
		if !ok {
			c.JSON(http.StatusNotFound, gin.H{"error": "Unknown spot"})
			return
		}
		data := spotPageDataForModel(staticDir, zones, siteURL, spot, c.Query("model"))
		// A link to a forecast day previews that day's card.
		if day, _ := cardDay(spot, c.Query("day"), time.Now()); day != "" {
			data.SEO.ImageURL = siteURL + SpotCardPath(staticDir, spot.ID, day)
			date, _ := time.Parse("2006-01-02", day)
			data.SEO.ImageAlt = fmt.Sprintf("Surf forecast for %s on %s, on a swell height map", spotStore.SEOName(spot), date.Format("Monday, January 2"))
		}
		renderTemplate(c, tmpl, "spot.html", data)
	}
}

// spotPageData gathers everything the spot page (and the spotreport
// component it shares with the landing page) renders for one spot, using the
// default NOAA GFS-Wave model.
func spotPageData(staticDir string, zones *SurfZoneStore, siteURL string, spot Spot) SpotPageData {
	return spotPageDataForModel(staticDir, zones, siteURL, spot, defaultModelID)
}

// spotPageDataForModel gathers spot page data for the requested forecast model.
// Astronomical tides and share cards always come from the base forecast dir.
func spotPageDataForModel(baseForecastDir string, zones *SurfZoneStore, siteURL string, spot Spot, modelID string) SpotPageData {
	model := resolveModel(modelID)
	staticDir := modelForecastDir(baseForecastDir, model.ID)
	forecastData, hours := spotForecast(staticDir, spot)
	report, hasReport := spotReport(staticDir, spot, forecastData)
	conditions := spotConditions(staticDir, spot, hours)
	now, hasNow := conditionNear(conditions, report.ValidUnixMs)
	hasNow = hasNow && hasReport
	if hasNow {
		report.Surf = now.Surf
	}
	// Summaries and browser charts share the beach's local calendar days.
	loc := spotLocation(spot)
	var runStartMs int64
	if start, ok := forecastRunStart(forecastData); ok {
		runStartMs = start.UnixMilli()
	}
	summary := generateForecastSummary(forecastData, loc)
	applyConditionSummary(summary, conditionsFromRun(conditions, forecastData), loc)
	b := spotBeach(baseForecastDir, spot)
	facing := ""
	if b.HasFacing {
		facing = facingLabel(b.Facing)
	}
	exposure, hasExposure := spotExposure(b, report, hasReport)
	// The NWS surf zone report is matched on the spot itself (not the
	// offshore sample point): zones cover the coastal strip.
	zone, hasZone := zones.ZoneForPoint(spot.Lat, spot.Lon)
	var tide SpotTide
	hasTide := false
	if rows := forecastData.Forecast; len(rows) > 0 {
		// a day either side covers local midnight in every time zone
		tide, hasTide = spotTide(baseForecastDir, spot.ID,
			rows[0].Time.Add(-24*time.Hour), rows[len(rows)-1].Time.Add(24*time.Hour))
	}
	seo := spotSEOPage(siteURL, spotStore, spot)
	nearby := spotStore.Nearby(spot, 6)
	region, _ := regionTree.ForSpot(spot.ID)
	crumbs := []Crumb{{Name: "Map", URL: "/map?spot=" + spot.ID + modelAmpQuery(model.ID)}}
	if region != nil {
		crumbs = append(regionCrumbs(region), Crumb{Name: region.Name, URL: region.URL()})
	}
	clock := time.Now()
	text := buildSpotText(spotTextInput{
		Spot: spot, Name: spotStore.SEOName(spot), Region: region, Beach: b,
		Report: report, HasReport: hasReport, Now: now, HasNow: hasNow,
		Days: upcomingDays(forecastData, conditions, loc, clock), Today: clock.In(loc).Format("2006-01-02"),
		Nearby: nearby, HasTide: hasTide, Loc: loc,
	})
	seo.OGDescription = text.Summary
	seo.ImageURL = siteURL + SpotCardPath(baseForecastDir, spot.ID, "")
	seo.ImageAlt = fmt.Sprintf("Swell height map around %s with the swells arriving there now", spotStore.SEOName(spot))
	return SpotPageData{
		TimeZone:        loc.String(),
		SEO:             seo,
		ForecastData:    forecastData,
		SwellReport:     SwellReport{StationId: spot.ID},
		SpotName:        spot.Name,
		Region:          spot.Region,
		HasForecast:     len(forecastData.Forecast) > 0,
		Report:          report,
		HasReport:       hasReport,
		Zone:            zone,
		HasZone:         hasZone,
		ForecastSummary: summary,
		Conditions:      conditions,
		HasConditions:   len(conditions) > 0,
		RunStartUnixMs:  runStartMs,
		Facing:          facing,
		Exposure:        exposure,
		HasExposure:     hasExposure,
		ExposureMapURL:  "/surf-spots/" + url.PathEscape(spot.ID) + "/exposure.png",
		PageHeading:     seo.OpenGraphTitle,
		Coordinates:     coordinateLabel(spot.Lat, spot.Lon),
		Latitude:        spot.Lat,
		Longitude:       spot.Lon,
		NearbySpots:     nearby,
		Tide:            tide,
		HasTide:         hasTide,
		Crumbs:          crumbs,
		Text:            text,
		SiteURL:         siteURL,
		Model:           model,
		Models:          listForecastModels(baseForecastDir),
		ModelQuery:      modelQuery(model.ID),
		ModelAmpQuery:   modelAmpQuery(model.ID),
	}
}
