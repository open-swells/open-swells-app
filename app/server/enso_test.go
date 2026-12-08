package main

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

const weeklyFixture = ` Weekly SST data starts week centered on 2Sept1981

                Nino1+2      Nino3        Nino34        Nino4
 Week          SST SSTA     SST SSTA     SST SSTA     SST SSTA
 02SEP1981     20.6-0.1     24.8-0.1     26.5-0.2     28.3-0.3
 25NOV2026     28.0 5.9     29.8 4.7     30.1 3.4     30.1 1.6
`

func TestParseNinoWeekly(t *testing.T) {
	weeks, err := parseNinoWeekly([]byte(weeklyFixture))
	if err != nil {
		t.Fatal(err)
	}
	if len(weeks) != 2 {
		t.Fatalf("got %d weeks, want 2", len(weeks))
	}
	w := weeks[0]
	if !w.Date.Equal(time.Date(1981, 9, 2, 0, 0, 0, 0, time.UTC)) {
		t.Errorf("date %v", w.Date)
	}
	if w.SST != [4]float64{20.6, 24.8, 26.5, 28.3} || w.Anom != [4]float64{-0.1, -0.1, -0.2, -0.3} {
		t.Errorf("week %+v", w)
	}
	if weeks[1].Anom[nino34] != 3.4 || weeks[1].Anom[nino12] != 5.9 {
		t.Errorf("week %+v", weeks[1])
	}
}

func TestParseONIAndEvents(t *testing.T) {
	var b strings.Builder
	b.WriteString(" SEAS  YR   TOTAL   ANOM\n")
	// 1997: neutral to MAM, then a strong El Niño through MJJ 1998;
	// 2026: El Niño from MJJ to the end of the record.
	anoms := map[int][]float64{
		1997: {-0.5, -0.4, -0.2, 0.1, 0.6, 1.0, 1.4, 1.7, 2.0, 2.2, 2.3, 2.4},
		1998: {2.2, 1.9, 1.4, 1.0, 0.5, 0.0, -0.6, -0.8, -1.0, -1.1, -1.3, -1.4},
		2026: {-0.2, 0.0, 0.2, 0.4, 0.4, 0.6, 1.2},
	}
	for _, y := range []int{1997, 1998, 2026} {
		for i, a := range anoms[y] {
			fmt.Fprintf(&b, "  %s %d  27.00  %.2f\n", oniSeasons[i], y, a)
		}
	}
	oni, err := parseONI([]byte(b.String()))
	if err != nil {
		t.Fatal(err)
	}
	events := findElNinoEvents(oni)
	if len(events) != 2 {
		t.Fatalf("got %d events, want 2: %+v", len(events), events)
	}
	if e := events[0]; e.label(oni) != "1997–98" || oni[e.Peak].Anom != 2.4 || e.Ongoing {
		t.Errorf("1997 event %+v (%s)", e, e.label(oni))
	}
	if e := events[1]; !e.Ongoing || e.label(oni) != "2026–27" {
		t.Errorf("2026 event %+v (%s)", e, e.label(oni))
	}
}

func TestParseSOIUsesStandardizedTable(t *testing.T) {
	soi := `(STAND TAHITI - STAND DARWIN)  SEA LEVEL PRESS
                        ANOMALY
YEAR   JAN   FEB   MAR   APR   MAY   JUN   JUL   AUG   SEP   OCT   NOV   DEC
2026   1.8   2.4   2.0  -1.1  -1.5  -2.4  -4.0  -1.8  -3.3  -1.7-999.9-999.9
(STAND TAHITI - STAND DARWIN)  SEA LEVEL PRESS
                    STANDARDIZED    DATA
YEAR   JAN   FEB   MAR   APR   MAY   JUN   JUL   AUG   SEP   OCT   NOV   DEC
2026   1.1   1.4   1.2  -0.6  -0.9  -1.4  -2.4  -1.1  -2.0  -1.1-999.9-999.9
2027-999.9-999.9-999.9-999.9-999.9-999.9-999.9-999.9-999.9-999.9-999.9-999.9
`
	months, err := parseSOI([]byte(soi))
	if err != nil {
		t.Fatal(err)
	}
	if len(months) != 10 {
		t.Fatalf("got %d months, want 10", len(months))
	}
	if last := months[9]; last.Year != 2026 || last.Month != 10 || last.Value != -1.1 {
		t.Errorf("last month %+v", last)
	}
}

func TestParseMEIAndHeat(t *testing.T) {
	mei, err := parseMEI([]byte("  1979     2026\n2026    -0.76    -0.95    -1.03    -0.64     0.27     1.52     2.41     2.54     2.37     2.53  -999.00  -999.00\n  -999.00\nMultivariate ENSO Index Version 2 (MEI.v2)\n"))
	if err != nil {
		t.Fatal(err)
	}
	if len(mei) != 10 || mei[9].Value != 2.53 || meiSeasons[mei[9].Month-1] != "SO" {
		t.Errorf("mei %+v", mei)
	}
	heat, err := parseHeatContent([]byte("Equtorial Upper 300m temperature\nYR    MON   130E-80W   160E-80W   180W-100W \n1979    1      .56       .49        .39\n2026   10     2.12      2.91       3.31\n"))
	if err != nil {
		t.Fatal(err)
	}
	if len(heat) != 2 || heat[0].Value != 0.39 || heat[1].Value != 3.31 || heat[1].Month != 10 {
		t.Errorf("heat %+v", heat)
	}
}

func TestParseENSODiscussion(t *testing.T) {
	page := `<html><head><title>CPC</title><script>var x = "<b>";</script></head><body>
<!-- a comment with Synopsis: in it -->
<td>EL NI&Ntilde;O/SOUTHERN OSCILLATION (ENSO)</td>
<td>12 November 2026	</td>
<p><strong>ENSO Alert System Status: </strong>
El Ni&ntilde;o Advisory</p>
<p><strong>Synopsis:</strong>&nbsp;
El Ni&ntilde;o continues to strengthen (remaining greater than a 79&#37; chance).</p>
<p>Compared to last month, El Ni&ntilde;o strengthened [Fig. 1]. The indices increased [Figs. 6-7-8].</p>
<p>The next ENSO Diagnostics Discussion is scheduled for 10 December 2026.</p>
</body></html>`
	d, err := parseENSODiscussion([]byte(page))
	if err != nil {
		t.Fatal(err)
	}
	want := ensoDiscussionText{
		Issued:   "12 November 2026",
		Status:   "El Niño Advisory",
		Synopsis: "El Niño continues to strengthen (remaining greater than a 79% chance).",
		Summary:  "Compared to last month, El Niño strengthened. The indices increased.",
		Next:     "10 December 2026",
	}
	if d != want {
		t.Errorf("got  %+v\nwant %+v", d, want)
	}
}

// A synthetic Coral Reef Watch layout: a 2:1 black frame inside margins,
// a shorter dark color bar below it.
func TestCropSSTAnomalyMap(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 900, 560))
	for y := 0; y < 560; y++ {
		for x := 0; x < 900; x++ {
			img.Set(x, y, color.White)
		}
	}
	black := color.Black
	left, top, w := 50, 40, 720
	for x := left; x <= left+w; x++ {
		img.Set(x, top, black)
		img.Set(x, top+w/2, black)
	}
	for y := top; y <= top+w/2; y++ {
		img.Set(left, y, black)
		img.Set(left+w, y, black)
	}
	for x := 150; x < 750; x++ { // color bar outline
		img.Set(x, 500, black)
		img.Set(x, 520, black)
	}
	frame, ok := findPlotFrame(img)
	if !ok || frame != image.Rect(left, top, left+w, top+w/2) {
		t.Fatalf("frame %v %v", frame, ok)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	out, card, err := cropSSTAnomalyMap(buf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if card == nil || card.Bounds().Dx() != cardW || card.Bounds().Dy() != cardH {
		t.Errorf("card map %v", card)
	}
	crop, err := jpeg.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatal(err)
	}
	wantW := int((sstCropEast - sstCropWest) / 360 * float64(w))
	wantH := int((sstCropN - sstCropS) / 180 * float64(w/2))
	if d := crop.Bounds().Dx() - wantW; d < -1 || d > 1 {
		t.Errorf("crop width %d, want %d", crop.Bounds().Dx(), wantW)
	}
	if d := crop.Bounds().Dy() - wantH; d < -1 || d > 1 {
		t.Errorf("crop height %d, want %d", crop.Bounds().Dy(), wantH)
	}
}

// The page renders from real NOAA files when ENSO_FIXTURES names a
// directory of them (as the store caches them).
func TestENSOPageRenders(t *testing.T) {
	dir := os.Getenv("ENSO_FIXTURES")
	if dir == "" {
		t.Skip("ENSO_FIXTURES not set")
	}
	store := &ensoStore{dir: dir, raw: map[string][]byte{}}
	store.loadCache()
	d := store.Current()
	if d == nil || len(d.Weeks) == 0 || len(d.ONI) == 0 {
		t.Fatal("no data")
	}
	data := ensoPageData("https://openswells.com", t.TempDir(), d)
	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))
	var buf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&buf, "elnino.html", data); err != nil {
		t.Fatal(err)
	}
	if out := os.Getenv("ENSO_RENDER_OUT"); out != "" {
		_ = os.WriteFile(out, buf.Bytes(), 0o644)
	}
	page := buf.String()
	if !strings.Contains(page, data.Phase) {
		t.Errorf("page lacks the phase %q", data.Phase)
	}
	for _, want := range []string{`"@type":"Dataset"`, `"@type":"FAQPage"`, `"@type":"BreadcrumbList"`, `og:image`, `<time datetime=`, `Is El Niño happening right now?`} {
		if !strings.Contains(page, want) {
			t.Errorf("page lacks %s", want)
		}
	}
	if n := len([]rune(data.SEO.Description)); n > 170 {
		t.Errorf("description is %d characters: %s", n, data.SEO.Description)
	}
	if data.SEO.NoIndex {
		t.Error("noindex with data")
	}
	if len(d.Card) == 0 {
		t.Error("no share card")
	}
	if out := os.Getenv("ENSO_CARD_OUT"); out != "" {
		_ = os.WriteFile(out, d.Card, 0o644)
	}
}

func TestENSOPageWithoutData(t *testing.T) {
	data := ensoPageData("https://openswells.com", t.TempDir(), nil)
	if data.Ready {
		t.Fatal("ready without data")
	}
	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))
	var buf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&buf, "elnino.html", data); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), "still loading") {
		t.Error("no loading note")
	}
	if !data.SEO.NoIndex {
		t.Error("an empty page is indexable")
	}
}

func TestOrdinal(t *testing.T) {
	for n, want := range map[int]string{1: "1st", 2: "2nd", 3: "3rd", 4: "4th", 11: "11th", 12: "12th", 13: "13th", 21: "21st", 22: "22nd", 101: "101st", 111: "111th"} {
		if got := ordinal(n); got != want {
			t.Errorf("ordinal(%d) = %s, want %s", n, got, want)
		}
	}
}

// Before the data loads the page is a 503 that crawlers retry, not an
// empty page to index.
func TestENSOPageUnavailableUntilLoaded(t *testing.T) {
	prev := ensoTracker
	ensoTracker = &ensoStore{raw: map[string][]byte{}}
	defer func() { ensoTracker = prev }()
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET(ensoPagePath, ensoPageHandler(loadTemplates(filepath.Join("..", "web", "templates")), "https://openswells.com", t.TempDir()))
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, ensoPagePath, nil))
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") == "" {
		t.Errorf("status %d, Retry-After %q", w.Code, w.Header().Get("Retry-After"))
	}
	if !strings.Contains(w.Body.String(), `content="noindex`) {
		t.Error("no noindex")
	}
}

func TestENSOTeaser(t *testing.T) {
	if newENSOTeaser(nil) != nil {
		t.Error("teaser without data")
	}
	week := func(anom float64) *ensoData {
		w := ninoWeek{Date: time.Date(2026, 11, 25, 0, 0, 0, 0, time.UTC)}
		w.Anom[nino34] = anom
		return &ensoData{Weeks: []ninoWeek{w}}
	}
	if newENSOTeaser(week(0.3)) != nil {
		t.Error("teaser in a neutral week")
	}
	got := newENSOTeaser(week(3.4))
	want := &ensoTeaser{Phase: "Very strong El Niño", Tone: "warm", Nino34: "+3.4", Week: "Nov 25", Key: "2026-11-25"}
	if got != nil {
		got.Trend = ensoTrend{} // one week draws no line
	}
	if got == nil || *got != *want {
		t.Errorf("got %+v, want %+v", got, want)
	}
	if got := newENSOTeaser(week(-1.2)); got == nil || got.Phase != "Moderate La Niña" || got.Tone != "cool" {
		t.Errorf("La Niña teaser %+v", got)
	}
}

func TestENSOTrend(t *testing.T) {
	var weeks []ninoWeek
	for i := 0; i < 40; i++ {
		w := ninoWeek{Date: time.Date(2026, 1, 7, 0, 0, 0, 0, time.UTC).AddDate(0, 0, 7*i)}
		w.Anom[nino34] = float64(i) / 10
		weeks = append(weeks, w)
	}
	got := newENSOTrend(weeks)
	if !got.Ok || got.Since != "Apr" {
		t.Fatalf("trend %+v", got)
	}
	// rising from +1.4 to +3.9: starts low, ends at the top, zero below both
	if !strings.HasPrefix(got.Line, "M0.0 ") || !strings.HasSuffix(got.Line, "L248.0 3.0") {
		t.Errorf("line %q", got.Line)
	}
	if got.ZeroY != "37.0" {
		t.Errorf("zero at %s", got.ZeroY)
	}
	if newENSOTrend(weeks[:1]).Ok {
		t.Error("trend from one week")
	}
}
