package main

// El Niño tracking: the /el-nino page reads NOAA's public ENSO indices
// (CPC's weekly Niño-region SSTs, the ONI, the SOI, the equatorial heat
// content, PSL's MEI.v2 and CPC's monthly diagnostic discussion) and Coral
// Reef Watch's daily SST anomaly map. They change at most daily, so a
// background loop fetches them every few hours, keeps each source's last
// good copy, and saves the raw files so a restart has them at once.

import (
	"bytes"
	"context"
	"fmt"
	"html"
	"image"
	"image/draw"
	_ "image/png"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	xdraw "golang.org/x/image/draw"
)

const ensoRefreshEvery = 3 * time.Hour

// ensoSource is one upstream file.
type ensoSource struct {
	Name string // the file name in the cache directory
	URL  string
	Max  int64 // largest plausible response
}

var (
	ensoWeekly     = ensoSource{"wksst9120.for", "https://www.cpc.ncep.noaa.gov/data/indices/wksst9120.for", 4 << 20}
	ensoONI        = ensoSource{"oni.ascii.txt", "https://www.cpc.ncep.noaa.gov/data/indices/oni.ascii.txt", 1 << 20}
	ensoSOI        = ensoSource{"soi.txt", "https://www.cpc.ncep.noaa.gov/data/indices/soi", 1 << 20}
	ensoMEI        = ensoSource{"meiv2.data", "https://psl.noaa.gov/enso/mei/data/meiv2.data", 1 << 20}
	ensoHeat       = ensoSource{"heat_content_index.txt", "https://www.cpc.ncep.noaa.gov/products/analysis_monitoring/ocean/index/heat_content_index.txt", 1 << 20}
	ensoDiscussion = ensoSource{"ensodisc.html", "https://www.cpc.ncep.noaa.gov/products/analysis_monitoring/enso_advisory/ensodisc.shtml", 1 << 20}
	ensoSSTMap     = ensoSource{"sst_anomaly.png", "https://coralreefwatch.noaa.gov/data_current/5km/v3.1_op/daily/png/ct5km_ssta_v3.1_global_current.png", 8 << 20}

	ensoSources = []ensoSource{ensoWeekly, ensoONI, ensoSOI, ensoMEI, ensoHeat, ensoDiscussion, ensoSSTMap}
)

var ensoClient = &http.Client{Timeout: 60 * time.Second}

// Niño regions in the order of CPC's weekly file.
const (
	nino12 = iota
	nino3
	nino34
	nino4
)

var ninoNames = [4]string{"Niño 1+2", "Niño 3", "Niño 3.4", "Niño 4"}

type ninoWeek struct {
	Date time.Time // the week's center
	SST  [4]float64
	Anom [4]float64
}

// oniSeason is a 3-month running mean of Niño 3.4. Year is the year of
// the season's middle month ("DJF 1950" is Dec 1949 to Feb 1950).
type oniSeason struct {
	Season string
	Year   int
	Index  int // 0 for DJF ... 11 for NDJ
	Total  float64
	Anom   float64
}

func (s oniSeason) Label() string { return fmt.Sprintf("%s %d", s.Season, s.Year) }

// monthValue is one month (or, for the MEI, one two-month season, Month
// being its first month) of an index.
type monthValue struct {
	Year, Month int
	Value       float64
}

type ensoDiscussionText struct {
	Issued, Status, Synopsis, Summary, Next string
}

// ensoData is everything parsed, each part from its source's last good copy.
type ensoData struct {
	Weeks      []ninoWeek
	ONI        []oniSeason
	SOI        []monthValue // standardized Tahiti minus Darwin
	MEI        []monthValue
	Heat       []monthValue // upper 300m, 180-100W
	Discussion ensoDiscussionText
	// SSTMap is the Pacific crop of Coral Reef Watch's map, as JPEG, and
	// SSTTime when it was cropped (its URL's version).
	SSTMap  []byte
	SSTTime time.Time
	// sstCard is the map for the share card, cardW x cardH, from the date
	// line to South America right of the panel; nil if the frame wasn't
	// found. Card is the finished share card, as JPEG.
	sstCard *image.RGBA
	Card    []byte
	Updated time.Time
}

type ensoStore struct {
	dir string // raw file cache; "" for none

	mu   sync.RWMutex
	raw  map[string][]byte
	data *ensoData
	// sstSource is the PNG the current SST crop came from; only rebuild
	// touches it, from the one refresh goroutine.
	sstSource []byte
}

var ensoTracker = &ensoStore{raw: map[string][]byte{}}

func (s *ensoStore) Current() *ensoData {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.data
}

// run loads the cached files, then refreshes them now and every
// ensoRefreshEvery.
func (s *ensoStore) run(ctx context.Context, dir string) {
	s.dir = dir
	if dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			log.Printf("enso: no cache directory: %v", err)
			s.dir = ""
		}
	}
	s.loadCache()
	for {
		s.refresh(ctx)
		select {
		case <-ctx.Done():
			return
		case <-time.After(ensoRefreshEvery):
		}
	}
}

func (s *ensoStore) loadCache() {
	if s.dir == "" {
		return
	}
	s.mu.Lock()
	for _, src := range ensoSources {
		if b, err := os.ReadFile(filepath.Join(s.dir, src.Name)); err == nil && len(b) > 0 {
			s.raw[src.Name] = b
		}
	}
	s.mu.Unlock()
	s.rebuild()
}

func (s *ensoStore) refresh(ctx context.Context) {
	for _, src := range ensoSources {
		b, err := fetchEnsoSource(ctx, src)
		if err != nil {
			log.Printf("enso: %s: %v", src.Name, err)
			continue
		}
		s.mu.Lock()
		s.raw[src.Name] = b
		s.mu.Unlock()
		if s.dir != "" {
			tmp := filepath.Join(s.dir, src.Name+".tmp")
			if err := os.WriteFile(tmp, b, 0o644); err == nil {
				_ = os.Rename(tmp, filepath.Join(s.dir, src.Name))
			}
		}
	}
	s.rebuild()
}

func fetchEnsoSource(ctx context.Context, src ensoSource) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, src.URL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "OpenSwells (+https://openswells.com)")
	resp, err := ensoClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("status %s", resp.Status)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, src.Max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > src.Max {
		return nil, fmt.Errorf("larger than %d bytes", src.Max)
	}
	if len(b) == 0 {
		return nil, fmt.Errorf("empty response")
	}
	return b, nil
}

// rebuild parses every raw file into a new ensoData. A source that fails
// to parse keeps its part of the previous data.
func (s *ensoStore) rebuild() {
	s.mu.RLock()
	raw := make(map[string][]byte, len(s.raw))
	for k, v := range s.raw {
		raw[k] = v
	}
	prev := s.data
	s.mu.RUnlock()

	d := &ensoData{Updated: time.Now()}
	if prev != nil {
		*d = *prev
		d.Updated = time.Now()
	}
	parse := func(src ensoSource, f func([]byte) error) {
		if b, ok := raw[src.Name]; ok {
			if err := f(b); err != nil {
				log.Printf("enso: parse %s: %v", src.Name, err)
			}
		}
	}
	parse(ensoWeekly, func(b []byte) (err error) {
		weeks, err := parseNinoWeekly(b)
		if err == nil {
			d.Weeks = weeks
		}
		return err
	})
	parse(ensoONI, func(b []byte) error {
		oni, err := parseONI(b)
		if err == nil {
			d.ONI = oni
		}
		return err
	})
	parse(ensoSOI, func(b []byte) error {
		soi, err := parseSOI(b)
		if err == nil {
			d.SOI = soi
		}
		return err
	})
	parse(ensoMEI, func(b []byte) error {
		mei, err := parseMEI(b)
		if err == nil {
			d.MEI = mei
		}
		return err
	})
	parse(ensoHeat, func(b []byte) error {
		heat, err := parseHeatContent(b)
		if err == nil {
			d.Heat = heat
		}
		return err
	})
	parse(ensoDiscussion, func(b []byte) error {
		disc, err := parseENSODiscussion(b)
		if err == nil {
			d.Discussion = disc
		}
		return err
	})
	parse(ensoSSTMap, func(b []byte) error {
		// Decoding a 2MP PNG is the only costly step; skip it when the
		// file hasn't changed.
		if d.SSTMap != nil && bytes.Equal(b, s.sstSource) {
			return nil
		}
		jpg, card, err := cropSSTAnomalyMap(b)
		if err == nil {
			d.SSTMap, d.sstCard = jpg, card
			d.SSTTime = time.Now()
			s.sstSource = b
		}
		return err
	})
	if card, err := renderENSOCard(d); err != nil {
		log.Printf("enso: share card: %v", err)
	} else {
		d.Card = card
	}

	s.mu.Lock()
	s.data = d
	s.mu.Unlock()
}

// --- Parsers ------------------------------------------------------------

var (
	ensoNumber   = regexp.MustCompile(`-?\d*\.\d+|-?\d+`)
	weeklyNumber = regexp.MustCompile(`-?\d+\.\d`)
)

// parseNinoWeekly reads CPC's weekly Niño-region file:
//
//	02SEP1981     20.6-0.1     24.8-0.1     26.5-0.2     28.3-0.3
//
// A negative anomaly runs into the SST before it.
func parseNinoWeekly(b []byte) ([]ninoWeek, error) {
	var weeks []ninoWeek
	for _, line := range strings.Split(string(b), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		date, err := time.Parse("02Jan2006", fields[0])
		if err != nil {
			continue
		}
		nums := weeklyNumber.FindAllString(strings.Join(fields[1:], " "), -1)
		if len(nums) != 8 {
			continue
		}
		w := ninoWeek{Date: date}
		for i := 0; i < 4; i++ {
			w.SST[i], _ = strconv.ParseFloat(nums[2*i], 64)
			w.Anom[i], _ = strconv.ParseFloat(nums[2*i+1], 64)
		}
		weeks = append(weeks, w)
	}
	if len(weeks) == 0 {
		return nil, fmt.Errorf("no weeks")
	}
	return weeks, nil
}

var oniSeasons = []string{"DJF", "JFM", "FMA", "MAM", "AMJ", "MJJ", "JJA", "JAS", "ASO", "SON", "OND", "NDJ"}

func oniSeasonIndex(s string) int {
	for i, name := range oniSeasons {
		if name == s {
			return i
		}
	}
	return -1
}

// parseONI reads CPC's ONI table: "  DJF 1950  25.01  -1.32".
func parseONI(b []byte) ([]oniSeason, error) {
	var out []oniSeason
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) != 4 {
			continue
		}
		idx := oniSeasonIndex(f[0])
		year, err1 := strconv.Atoi(f[1])
		total, err2 := strconv.ParseFloat(f[2], 64)
		anom, err3 := strconv.ParseFloat(f[3], 64)
		if idx < 0 || err1 != nil || err2 != nil || err3 != nil {
			continue
		}
		out = append(out, oniSeason{Season: f[0], Year: year, Index: idx, Total: total, Anom: anom})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("no seasons")
	}
	return out, nil
}

// parseYearRows reads "YEAR v1 v2 ... v12" rows, skipping missing values
// (-999.9 and below), into months. Values may run together
// ("-1.7-999.9").
func parseYearRows(lines []string) []monthValue {
	var out []monthValue
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if len(line) < 5 {
			continue
		}
		year, err := strconv.Atoi(line[:4])
		if err != nil || year < 1800 || year > 2200 {
			continue
		}
		nums := ensoNumber.FindAllString(line[4:], -1)
		if len(nums) != 12 {
			continue
		}
		for i, n := range nums {
			v, err := strconv.ParseFloat(n, 64)
			if err != nil || v <= -99 {
				continue
			}
			out = append(out, monthValue{Year: year, Month: i + 1, Value: v})
		}
	}
	return out
}

// parseSOI reads the standardized section of CPC's SOI file (the second
// of its two tables).
func parseSOI(b []byte) ([]monthValue, error) {
	text := string(b)
	i := strings.Index(text, "STANDARDIZED")
	if i < 0 {
		return nil, fmt.Errorf("no standardized table")
	}
	out := parseYearRows(strings.Split(text[i:], "\n"))
	if len(out) == 0 {
		return nil, fmt.Errorf("no months")
	}
	return out, nil
}

// parseMEI reads PSL's MEI.v2 file: a "1979 2026" header, then a row of
// twelve two-month seasons (DJ, JF, ... ND) per year.
func parseMEI(b []byte) ([]monthValue, error) {
	out := parseYearRows(strings.Split(string(b), "\n"))
	if len(out) == 0 {
		return nil, fmt.Errorf("no seasons")
	}
	return out, nil
}

var meiSeasons = []string{"DJ", "JF", "FM", "MA", "AM", "MJ", "JJ", "JA", "AS", "SO", "ON", "ND"}

// parseHeatContent reads CPC's equatorial upper-ocean heat content
// index, keeping the 180-100W column: "2026    10     2.12      2.91       3.31".
func parseHeatContent(b []byte) ([]monthValue, error) {
	var out []monthValue
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) != 5 {
			continue
		}
		year, err1 := strconv.Atoi(f[0])
		month, err2 := strconv.Atoi(f[1])
		v, err3 := strconv.ParseFloat(f[4], 64)
		if err1 != nil || err2 != nil || err3 != nil || month < 1 || month > 12 {
			continue
		}
		out = append(out, monthValue{Year: year, Month: month, Value: v})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("no months")
	}
	return out, nil
}

var (
	htmlComment  = regexp.MustCompile(`(?s)<!--.*?-->`)
	htmlScript   = regexp.MustCompile(`(?is)<(script|style)\b.*?</(script|style)>`)
	htmlTag      = regexp.MustCompile(`<[^>]*>`)
	discDate     = regexp.MustCompile(`^\d{1,2} [A-Z][a-z]+ \d{4}$`)
	discNext     = regexp.MustCompile(`next ENSO Diagnostics? Discussion is scheduled for (\d{1,2} [A-Z][a-z]+ \d{4})`)
	discFigRef   = regexp.MustCompile(`\s*\[Figs?\.[^\]]*\]`)
	discSpaceRun = regexp.MustCompile(`[ \t\x{a0}]+`)
)

// parseENSODiscussion pulls the alert status, synopsis, the first
// paragraph of the discussion and the issue dates out of CPC's ENSO
// diagnostic discussion page.
func parseENSODiscussion(b []byte) (ensoDiscussionText, error) {
	text := htmlComment.ReplaceAllString(string(b), "")
	text = htmlScript.ReplaceAllString(text, "")
	text = htmlTag.ReplaceAllString(text, "")
	text = html.UnescapeString(text)
	var lines []string
	for _, l := range strings.Split(text, "\n") {
		l = strings.TrimSpace(discSpaceRun.ReplaceAllString(l, " "))
		if l != "" {
			lines = append(lines, l)
		}
	}
	var d ensoDiscussionText
	// rest is the text after a label on its line, or the next line.
	rest := func(i int, label string) (string, int) {
		after := strings.TrimSpace(lines[i][strings.Index(lines[i], label)+len(label):])
		if after != "" || i+1 >= len(lines) {
			return after, i
		}
		return lines[i+1], i + 1
	}
	for i := 0; i < len(lines); i++ {
		l := lines[i]
		switch {
		case d.Issued == "" && discDate.MatchString(l):
			d.Issued = l
		case d.Status == "" && strings.Contains(l, "ENSO Alert System Status:"):
			d.Status, i = rest(i, "ENSO Alert System Status:")
		case d.Synopsis == "" && strings.HasPrefix(l, "Synopsis:"):
			d.Synopsis, i = rest(i, "Synopsis:")
			if i+1 < len(lines) {
				d.Summary = strings.TrimSpace(discFigRef.ReplaceAllString(lines[i+1], ""))
			}
		}
	}
	if m := discNext.FindStringSubmatch(strings.Join(lines, " ")); m != nil {
		d.Next = m[1]
	}
	if d.Status == "" || d.Synopsis == "" {
		return d, fmt.Errorf("no alert status or synopsis")
	}
	return d, nil
}

// --- SST anomaly map --------------------------------------------------------

// The Pacific crop of Coral Reef Watch's global map: its plot is a plate
// carrée from 20°E eastward around the world, 90°N to 90°S, in a black
// frame with the title, axes and color bar outside it.
const (
	sstPlotWest = 20.0
	sstCropWest = 105.0 // °E
	sstCropEast = 290.0 // °E, i.e. 70°W
	sstCropN    = 40.0
	sstCropS    = -40.0
)

// cropSSTAnomalyMap finds the global map's frame and cuts out the
// Pacific between sstCropWest/East and sstCropN/S for the page, and the
// share card's map. If the frame isn't where it should be (the layout
// changed) the page gets the whole image and the card none.
func cropSSTAnomalyMap(b []byte) (page []byte, card *image.RGBA, err error) {
	src, _, err := image.Decode(bytes.NewReader(b))
	if err != nil {
		return nil, nil, err
	}
	rgba := image.NewRGBA(src.Bounds())
	draw.Draw(rgba, rgba.Bounds(), src, src.Bounds().Min, draw.Src)
	frame, ok := findPlotFrame(rgba)
	if !ok {
		log.Printf("enso: SST map frame not found; serving the whole map")
		page, err = encodeJPEG(rgba)
		return page, nil, err
	}
	page, err = encodeJPEG(rgba.SubImage(sstRect(frame, sstCropWest, sstCropEast, sstCropN, sstCropS)))
	if err != nil {
		return nil, nil, err
	}
	// The card spans the same longitudes at the card's shape, scaled up;
	// its panel covers the western Pacific, leaving the date line to
	// South America in view.
	halfLat := (sstCropEast - sstCropWest) * float64(cardH) / float64(cardW) / 2
	card = image.NewRGBA(image.Rect(0, 0, cardW, cardH))
	xdraw.CatmullRom.Scale(card, card.Bounds(), rgba, sstRect(frame, sstCropWest, sstCropEast, halfLat, -halfLat), draw.Src, nil)
	return page, card, nil
}

// sstRect is the pixel rectangle of a lon/lat box (°E, °N) in the plot frame.
func sstRect(frame image.Rectangle, west, east, north, south float64) image.Rectangle {
	fw, fh := float64(frame.Dx()), float64(frame.Dy())
	return image.Rect(
		frame.Min.X+int(math.Round((west-sstPlotWest)/360*fw)),
		frame.Min.Y+int(math.Round((90-north)/180*fh)),
		frame.Min.X+int(math.Round((east-sstPlotWest)/360*fw)),
		frame.Min.Y+int(math.Round((90-south)/180*fh)),
	)
}

func isFrameDark(img *image.RGBA, x, y int) bool {
	c := img.RGBAAt(x, y)
	return c.R < 70 && c.G < 70 && c.B < 70
}

// findPlotFrame finds the map's frame: the outermost columns that are
// dark nearly all the way down give its sides, the first such row its top,
// and its bottom must be a dark row half its width below (the color bar
// under the map has dark rows too).
func findPlotFrame(img *image.RGBA) (image.Rectangle, bool) {
	b := img.Bounds()
	line := func(n int, dark func(i int) bool) bool {
		hits, total := 0, 0
		for i := 0; i < n; i += 4 {
			total++
			if dark(i) {
				hits++
			}
		}
		return total > 0 && float64(hits)/float64(total) > 0.95
	}
	left, right := -1, -1
	y0, yn := b.Min.Y+b.Dy()*3/10, b.Dy()*2/5
	for x := b.Min.X; x < b.Max.X; x++ {
		if line(yn, func(i int) bool { return isFrameDark(img, x, y0+i) }) {
			if left < 0 {
				left = x
			}
			right = x
		}
	}
	if left < 0 || right-left < 200 {
		return image.Rectangle{}, false
	}
	x0, xn := left+(right-left)/5, (right-left)*3/5
	darkRow := func(y int) bool {
		return y >= b.Min.Y && y < b.Max.Y && line(xn, func(i int) bool { return isFrameDark(img, x0+i, y) })
	}
	top := -1
	for y := b.Min.Y; y < b.Max.Y && top < 0; y++ {
		if darkRow(y) {
			top = y
		}
	}
	if top < 0 {
		return image.Rectangle{}, false
	}
	want := top + (right-left)/2
	for y := want - 4; y <= want+4; y++ {
		if darkRow(y) {
			return image.Rect(left, top, right, y), true
		}
	}
	return image.Rectangle{}, false
}
