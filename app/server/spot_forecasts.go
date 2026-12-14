package main

// Per-spot forecasts from spot_forecasts.json.gz: the pipeline samples every
// spot at its nearest wet cell of the full-resolution (1/6 deg) wave grid,
// hourly to f120 and 3-hourly after, for the whole run in one file. This
// replaces reading the map's ~1.67 deg swell and wind bundles, which
// remain the fallback for spots the file doesn't cover (a stale or missing
// file, or a spot added to the app but not yet to the pipeline's copy).
//
// Payload (see grib-parse-collect/spot_forecasts.py): "hours" is the run's
// forecast hour list and each spot holds one array per field aligned with
// it, null where a forecast hour failed.
//
// A run starts at its cycle time, so on its own it has none of today's
// hours before then. Those hours are backfilled from earlier runs kept in
// the spot history file (spot_history.go), as negative forecast hours, so
// day views can show today midnight to midnight.

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"sync"
)

const spotForecastsFile = "spot_forecasts.json.gz"

// floatSeries decodes a JSON number array with nulls as NaN. A dedicated
// decoder avoids allocating a *float64 per value: a run holds ~15M values.
type floatSeries []float32

func (s *floatSeries) UnmarshalJSON(data []byte) error {
	data = bytes.TrimSpace(data)
	if bytes.Equal(data, []byte("null")) {
		*s = nil
		return nil
	}
	if len(data) < 2 || data[0] != '[' || data[len(data)-1] != ']' {
		return errors.New("spot forecast series: expected array")
	}
	body := bytes.TrimSpace(data[1 : len(data)-1])
	if len(body) == 0 {
		*s = floatSeries{}
		return nil
	}
	out := make(floatSeries, 0, bytes.Count(body, []byte(","))+1)
	for len(body) > 0 {
		item := body
		if i := bytes.IndexByte(body, ','); i >= 0 {
			item, body = body[:i], body[i+1:]
		} else {
			body = nil
		}
		item = bytes.TrimSpace(item)
		if bytes.Equal(item, []byte("null")) {
			out = append(out, float32(math.NaN()))
			continue
		}
		v, err := strconv.ParseFloat(string(item), 32)
		if err != nil {
			return fmt.Errorf("spot forecast series: %w", err)
		}
		out = append(out, float32(v))
	}
	*s = out
	return nil
}

// MarshalJSON writes NaN as null, the inverse of UnmarshalJSON.
func (s floatSeries) MarshalJSON() ([]byte, error) {
	out := make([]byte, 0, 2+len(s)*5)
	out = append(out, '[')
	for i, v := range s {
		if i > 0 {
			out = append(out, ',')
		}
		if math.IsNaN(float64(v)) {
			out = append(out, "null"...)
		} else {
			out = strconv.AppendFloat(out, float64(v), 'g', -1, 32)
		}
	}
	return append(out, ']'), nil
}

// at returns value i, or NaN when the series is short or absent.
func (s floatSeries) at(i int) float64 {
	if i < 0 || i >= len(s) {
		return math.NaN()
	}
	return float64(s[i])
}

type spotSeries struct {
	Cell      [2]float64  `json:"cell"` // [lat, lon] of the sampled grid cell
	Km        float64     `json:"km"`   // distance from the spot's sample point
	HS        floatSeries `json:"hs"`
	H1        floatSeries `json:"h1"`
	P1        floatSeries `json:"p1"`
	D1        floatSeries `json:"d1"`
	H2        floatSeries `json:"h2"`
	P2        floatSeries `json:"p2"`
	D2        floatSeries `json:"d2"`
	H3        floatSeries `json:"h3"`
	P3        floatSeries `json:"p3"`
	D3        floatSeries `json:"d3"`
	WindSpeed floatSeries `json:"ws"`
	WindDir   floatSeries `json:"wd"`
	// Locally generated wind sea, which the swell partitions exclude.
	// Absent from files written before the pipeline sampled it.
	HW floatSeries `json:"hw"`
	PW floatSeries `json:"pw"`
	DW floatSeries `json:"dw"`

	// Backfilled hours before the run's start, which lead Hours; nil
	// when the set has none.
	pre *spotSeries
}

// spotSeriesFields names the series fields() returns, in order.
var spotSeriesFields = []string{
	"hs", "h1", "p1", "d1", "h2", "p2", "d2", "h3", "p3", "d3", "ws", "wd", "hw", "pw", "dw",
}

// fields lists the series aligned with the run's hours.
func (s *spotSeries) fields() []*floatSeries {
	return []*floatSeries{
		&s.HS, &s.H1, &s.P1, &s.D1, &s.H2, &s.P2, &s.D2, &s.H3, &s.P3, &s.D3,
		&s.WindSpeed, &s.WindDir, &s.HW, &s.PW, &s.DW,
	}
}

// locate maps an index into the set's Hours to the series holding it.
func (s *spotSeries) locate(i int) (*spotSeries, int) {
	if s.pre == nil {
		return s, i
	}
	if n := len(s.pre.HS); i >= n {
		return s, i - n
	}
	return s.pre, i
}

type spotForecastSet struct {
	ForecastStart string                 `json:"forecast_start"`
	Hours         []int                  `json:"hours"`
	Spots         map[string]*spotSeries `json:"spots"`
}

type spotForecastEntry struct {
	modTime int64
	set     *spotForecastSet
}

var (
	spotForecastMu    sync.Mutex
	spotForecastCache = map[string]spotForecastEntry{}
)

// loadSpotForecasts returns the parsed file, cached by mtime like the grid
// loaders. A file from a different run than metadata.json (the pipeline
// skipped spots on a later run, leaving an old copy behind) is ignored so
// its values never land on the wrong timeline.
//
// A newly read file is backfilled from the spot history, and then folded
// into it (outside the lock, so readers aren't held up by the write).
func loadSpotForecasts(staticDir string) (*spotForecastSet, error) {
	set, history, fresh, err := cachedSpotForecasts(staticDir)
	if err != nil {
		return nil, err
	}
	if fresh {
		updateSpotHistory(staticDir, set, history)
	}
	if start := windForecastStart(staticDir); set.ForecastStart != start {
		return nil, fmt.Errorf("%s is for run %s, metadata is %s", spotForecastsFile, set.ForecastStart, start)
	}
	return set, nil
}

func cachedSpotForecasts(staticDir string) (set *spotForecastSet, history *spotHistory, fresh bool, err error) {
	path := filepath.Join(staticDir, spotForecastsFile)
	info, err := os.Stat(path)
	if err != nil {
		return nil, nil, false, err
	}

	spotForecastMu.Lock()
	defer spotForecastMu.Unlock()
	cached, ok := spotForecastCache[path]
	if ok && cached.modTime == info.ModTime().UnixNano() {
		return cached.set, nil, false, nil
	}
	set, err = readSpotForecasts(path)
	if err != nil {
		return nil, nil, false, err
	}
	history = readSpotHistory(staticDir)
	backfillSpotForecasts(set, history)
	spotForecastCache[path] = spotForecastEntry{modTime: info.ModTime().UnixNano(), set: set}
	return set, history, true, nil
}

func readSpotForecasts(path string) (*spotForecastSet, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		return nil, err
	}
	defer zr.Close()
	var set spotForecastSet
	if err := decodeSpotForecasts(json.NewDecoder(zr), &set); err != nil {
		return nil, fmt.Errorf("decoding %s: %w", path, err)
	}
	return &set, nil
}

// Decode one spot at a time so the decoder's buffer grows only to the
// largest series record, even when the uncompressed run is tens of MiB.
func decodeSpotForecasts(dec *json.Decoder, set *spotForecastSet) error {
	return readForecastObject(dec, func(key string) error {
		switch key {
		case "forecast_start":
			return dec.Decode(&set.ForecastStart)
		case "hours":
			return dec.Decode(&set.Hours)
		case "spots":
			set.Spots = make(map[string]*spotSeries)
			return readForecastObject(dec, func(id string) error {
				var series *spotSeries
				if err := dec.Decode(&series); err != nil {
					return fmt.Errorf("spot %q: %w", id, err)
				}
				set.Spots[id] = series
				return nil
			})
		default:
			var ignored json.RawMessage
			return dec.Decode(&ignored)
		}
	})
}

func readForecastObject(dec *json.Decoder, readValue func(string) error) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if tok != json.Delim('{') {
		return errors.New("expected forecast object")
	}
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return err
		}
		// Token enforces string keys inside JSON objects.
		if err := readValue(key.(string)); err != nil {
			return err
		}
	}
	_, err = dec.Token() // matching closing brace
	return err
}

// spotSeriesFor returns the spot's series from the current run's file,
// with any hours backfilled before it.
func spotSeriesFor(staticDir, spotID string) (*spotForecastSet, *spotSeries, bool) {
	set, err := loadSpotForecasts(staticDir)
	if err != nil {
		return nil, nil, false
	}
	series, ok := set.Spots[spotID]
	return set, series, ok
}

// point converts hour index i into the grid-sample shape the forecast
// builder shares with the coarse-grid path; ok is false for a failed hour.
func (s *spotSeries) point(i int) (swellPoint, bool) {
	s, i = s.locate(i)
	if math.IsNaN(s.HS.at(i)) {
		return swellPoint{}, false
	}
	p := swellPoint{Lat: s.Cell[0], Lon: s.Cell[1]}
	parts := [3][3]floatSeries{
		{s.H1, s.P1, s.D1},
		{s.H2, s.P2, s.D2},
		{s.H3, s.P3, s.D3},
	}
	for n, part := range parts {
		h, per, d := part[0].at(i), part[1].at(i), part[2].at(i)
		if !math.IsNaN(h) && !math.IsNaN(per) && !math.IsNaN(d) {
			p.H[n], p.P[n], p.D[n] = h, per, d
			p.Has[n] = true
		}
	}
	if h, per, d := s.HW.at(i), s.PW.at(i), s.DW.at(i); !math.IsNaN(h) && !math.IsNaN(per) && !math.IsNaN(d) {
		p.WindSea = waveTrain{H: h, P: per, D: d}
		p.HasWindSea = true
	}
	return p, true
}

// wind returns the spot's wind series, skipping hours without wind.
func (s *spotSeries) wind(hours []int) []WindSample {
	samples := []WindSample{}
	for i, hour := range hours {
		src, j := s.locate(i)
		speed, dir := src.WindSpeed.at(j), src.WindDir.at(j)
		if math.IsNaN(speed) || math.IsNaN(dir) {
			continue
		}
		// Undo float32 storage noise (4.1 -> 4.0999999) so the /api/wind
		// payload carries the file's precision: 0.1 m/s, whole degrees.
		samples = append(samples, WindSample{Hour: hour, Speed: math.Round(speed*10) / 10, Dir: math.Round(dir)})
	}
	return samples
}
