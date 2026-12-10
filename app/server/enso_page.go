package main

import (
	"fmt"
	"html/template"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

const ensoPagePath = "/el-nino"

// ENSO phase thresholds on the Niño 3.4 anomaly (°C), as NOAA uses them.
const (
	ensoThreshold   = 0.5
	ensoModerate    = 1.0
	ensoStrong      = 1.5
	ensoVeryStrong  = 2.0
	ensoEventMinLen = 5 // overlapping seasons at or past the threshold
)

// ensoStrength names an anomaly's strength: "weak", "moderate",
// "strong" or "very strong", or "" inside the neutral band.
func ensoStrength(anom float64) string {
	a := math.Abs(anom)
	switch {
	case a >= ensoVeryStrong:
		return "very strong"
	case a >= ensoStrong:
		return "strong"
	case a >= ensoModerate:
		return "moderate"
	case a >= ensoThreshold:
		return "weak"
	}
	return ""
}

// ensoPhase is "El Niño", "La Niña" or "ENSO-neutral" for a Niño 3.4
// anomaly.
func ensoPhase(anom float64) string {
	switch {
	case anom >= ensoThreshold:
		return "El Niño"
	case anom <= -ensoThreshold:
		return "La Niña"
	}
	return "ENSO-neutral"
}

// ensoTone is the CSS class for a value's warm/cool sign: an anomaly
// past the threshold is warm or cool. flip is for the SOI, which is
// negative in El Niño.
func ensoTone(v float64, flip bool) string {
	if flip {
		v = -v
	}
	switch {
	case v >= ensoThreshold:
		return "warm"
	case v <= -ensoThreshold:
		return "cool"
	}
	return "neutral"
}

func signed(v float64, digits int) string {
	s := strconv.FormatFloat(v, 'f', digits, 64)
	if v >= 0 && !strings.HasPrefix(s, "-") {
		s = "+" + s
	}
	return strings.Replace(s, "-", "−", 1)
}

// ensoEvent is an El Niño episode in the ONI: five or more overlapping
// seasons at or above +0.5°C, or the run the record ends on.
type ensoEvent struct {
	Start, End int // indexes into the ONI seasons
	Peak       int
	Ongoing    bool
}

func findElNinoEvents(oni []oniSeason) []ensoEvent { return findENSOEvents(oni, 1) }

// findENSOEvents finds El Niño episodes (sign 1) or La Niña ones (-1);
// a La Niña's peak is its most negative season.
func findENSOEvents(oni []oniSeason, sign float64) []ensoEvent {
	var events []ensoEvent
	for i := 0; i < len(oni); {
		if sign*oni[i].Anom < ensoThreshold {
			i++
			continue
		}
		j := i
		peak := i
		for j < len(oni) && sign*oni[j].Anom >= ensoThreshold {
			if sign*oni[j].Anom > sign*oni[peak].Anom {
				peak = j
			}
			j++
		}
		ongoing := j == len(oni)
		if j-i >= ensoEventMinLen || ongoing {
			events = append(events, ensoEvent{Start: i, End: j - 1, Peak: peak, Ongoing: ongoing})
		}
		i = j
	}
	return events
}

// onsetYear is the year an event developed in: the year of its peak,
// less one when it peaked early in the next year (DJF to MAM).
func (e ensoEvent) onsetYear(oni []oniSeason) int {
	p := oni[e.Peak]
	if p.Index <= 3 {
		return p.Year - 1
	}
	return p.Year
}

func (e ensoEvent) label(oni []oniSeason) string {
	y := e.onsetYear(oni)
	return fmt.Sprintf("%d–%02d", y, (y+1)%100)
}

// --- Page data ----------------------------------------------------------

type ensoTile struct {
	Label, Value, Unit, Note, Tone string
}

type ensoEventRow struct {
	Name, Span, Peak, PeakSeason, Strength, Tone string
	Seasons                                      int
	Current                                      bool
}

type ensoWeekRow struct {
	Date string
	Anom [4]string
	Tone [4]string
}

// Chart data for the page's script. Values are null where there is no data.
type ensoTick struct {
	I     int    `json:"i"`
	Label string `json:"label"`
}

type ensoSeries struct {
	Name   string     `json:"name"`
	Values []*float64 `json:"values"`
	Lead   bool       `json:"lead,omitempty"` // drawn heavier
}

type ensoChart struct {
	Labels []string     `json:"labels"`
	Ticks  []ensoTick   `json:"ticks"`
	Series []ensoSeries `json:"series"`
	// Flip colors negative bars warm (the SOI).
	Flip bool `json:"flip,omitempty"`
}

type ensoCharts struct {
	Weekly ensoChart `json:"weekly"`
	ONI    ensoChart `json:"oni"`
	Events ensoChart `json:"events"`
	SOI    ensoChart `json:"soi"`
	Heat   ensoChart `json:"heat"`
}

type ensoFAQ struct {
	Q, A string
}

type ENSOPageData struct {
	SEO   SEOPage
	Ready bool

	Heading string
	// Updated is when the page's data last changed, for people and for
	// dateModified.
	Updated, UpdatedISO string

	Phase, PhaseTone, Headline string
	Status, Issued, Next       string
	Synopsis, Summary          string

	Tiles      []ensoTile
	Weeks      []ensoWeekRow
	RegionName [4]string
	Events     []ensoEventRow
	EventNames []string // the compared events, in chart order
	Charts     ensoCharts

	SSTMap, SSTAlt string
	SwellMap       string

	// One-sentence readings of each chart, in the markup for readers and
	// search engines alike (the charts themselves are drawn by script).
	WeeklySummary, EventSummary, ONISummary, HeatSummary, SOISummary string
	FAQ                                                              []ensoFAQ
}

func ptr(v float64) *float64 { return &v }

var monthAbbr = [...]string{"", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}

func monthChart(name string, months []monthValue, n int, flip bool) ensoChart {
	if len(months) > n {
		months = months[len(months)-n:]
	}
	c := ensoChart{Series: []ensoSeries{{Name: name}}, Flip: flip}
	for i, m := range months {
		c.Labels = append(c.Labels, fmt.Sprintf("%s %d", monthAbbr[m.Month], m.Year))
		c.Series[0].Values = append(c.Series[0].Values, ptr(m.Value))
		if m.Month == 1 || m.Month == 7 {
			label := monthAbbr[m.Month]
			if m.Month == 1 {
				label = strconv.Itoa(m.Year)
			}
			c.Ticks = append(c.Ticks, ensoTick{I: i, Label: label})
		}
	}
	return c
}

func ensoPageData(siteURL, staticDir string, d *ensoData) ENSOPageData {
	data := ENSOPageData{
		Heading:    "El Niño Tracker",
		RegionName: ninoNames,
		SwellMap:   pacificSwellMapPath(staticDir),
	}
	canonical := siteURL + ensoPagePath
	if d == nil || len(d.Weeks) == 0 || len(d.ONI) == 0 {
		// Nothing to index until the data loads.
		data.SEO = SEOPage{
			Title:          "El Niño Tracker: Latest ENSO Update | OpenSwells",
			Description:    ensoStaticDescription,
			Canonical:      canonical,
			OpenGraphTitle: data.Heading,
			NoIndex:        true,
		}
		return data
	}
	data.Ready = true

	// Headline: this week's Niño 3.4 and the latest ONI.
	last := d.Weeks[len(d.Weeks)-1]
	n34 := last.Anom[nino34]
	data.Phase = ensoPhaseLabel(n34)
	data.PhaseTone = ensoTone(n34, false)
	data.Headline = fmt.Sprintf("Niño 3.4 sea surface temperatures were %s°C from average the week of %s.",
		signed(n34, 1), last.Date.Format("January 2"))
	data.Status = d.Discussion.Status
	data.Issued = d.Discussion.Issued
	data.Next = d.Discussion.Next
	data.Synopsis = d.Discussion.Synopsis
	data.Summary = d.Discussion.Summary

	weekNote := "Week of " + last.Date.Format("Jan 2")
	if len(d.Weeks) > 1 {
		prev := d.Weeks[len(d.Weeks)-2]
		weekNote += " · " + signed(n34-prev.Anom[nino34], 1) + " vs prior week"
	}
	oni := d.ONI[len(d.ONI)-1]
	oniNote := oni.Label()
	if s := ensoStrength(oni.Anom); s != "" {
		oniNote += " · " + s
	}
	data.Tiles = []ensoTile{
		{Label: "Niño 3.4 weekly", Value: signed(n34, 1), Unit: "°C", Note: weekNote, Tone: ensoTone(n34, false)},
		{Label: "ONI (3-month)", Value: signed(oni.Anom, 2), Unit: "°C", Note: oniNote, Tone: ensoTone(oni.Anom, false)},
		{Label: "Niño 1+2 weekly", Value: signed(last.Anom[nino12], 1), Unit: "°C", Note: "Off Peru and Ecuador", Tone: ensoTone(last.Anom[nino12], false)},
	}
	if n := len(d.Heat); n > 0 {
		h := d.Heat[n-1]
		data.Tiles = append(data.Tiles, ensoTile{Label: "Upper-ocean heat", Value: signed(h.Value, 2), Unit: "°C",
			Note: fmt.Sprintf("0–300m, 180–100°W · %s %d", monthAbbr[h.Month], h.Year), Tone: ensoTone(h.Value, false)})
	}
	if n := len(d.SOI); n > 0 {
		s := d.SOI[n-1]
		data.Tiles = append(data.Tiles, ensoTile{Label: "Southern Oscillation", Value: signed(s.Value, 1),
			Note: fmt.Sprintf("%s %d · negative is El Niño-like", monthAbbr[s.Month], s.Year), Tone: ensoTone(s.Value, true)})
	}
	if n := len(d.MEI); n > 0 {
		m := d.MEI[n-1]
		data.Tiles = append(data.Tiles, ensoTile{Label: "MEI.v2", Value: signed(m.Value, 2),
			Note: fmt.Sprintf("Multivariate index · %s %d", meiSeasons[m.Month-1], m.Year), Tone: ensoTone(m.Value, false)})
	}

	// Weekly chart and table: the last year.
	weeks := d.Weeks
	if len(weeks) > 52 {
		weeks = weeks[len(weeks)-52:]
	}
	order := []int{nino34, nino12, nino3, nino4}
	for _, r := range order {
		s := ensoSeries{Name: ninoNames[r], Lead: r == nino34}
		for _, w := range weeks {
			s.Values = append(s.Values, ptr(w.Anom[r]))
		}
		data.Charts.Weekly.Series = append(data.Charts.Weekly.Series, s)
	}
	for i, w := range weeks {
		data.Charts.Weekly.Labels = append(data.Charts.Weekly.Labels, "Week of "+w.Date.Format("Jan 2, 2006"))
		if i == 0 || w.Date.Month() != weeks[i-1].Date.Month() {
			label := w.Date.Format("Jan")
			if w.Date.Month() == time.January {
				label = w.Date.Format("2006")
			}
			if i > 0 {
				data.Charts.Weekly.Ticks = append(data.Charts.Weekly.Ticks, ensoTick{I: i, Label: label})
			}
		}
	}
	recent := d.Weeks
	if len(recent) > 8 {
		recent = recent[len(recent)-8:]
	}
	for i := len(recent) - 1; i >= 0; i-- {
		w := recent[i]
		row := ensoWeekRow{Date: w.Date.Format("Jan 2, 2006")}
		for r := 0; r < 4; r++ {
			row.Anom[r] = signed(w.Anom[r], 1)
			row.Tone[r] = ensoTone(w.Anom[r], false)
		}
		data.Weeks = append(data.Weeks, row)
	}

	// ONI history since 1950.
	oniChart := ensoChart{Series: []ensoSeries{{Name: "ONI"}}}
	for i, s := range d.ONI {
		oniChart.Labels = append(oniChart.Labels, s.Label())
		oniChart.Series[0].Values = append(oniChart.Series[0].Values, ptr(s.Anom))
		if s.Index == 0 && s.Year%10 == 0 {
			oniChart.Ticks = append(oniChart.Ticks, ensoTick{I: i, Label: strconv.Itoa(s.Year)})
		}
	}
	data.Charts.ONI = oniChart

	// El Niño events, strongest first, the current one always listed.
	events := findElNinoEvents(d.ONI)
	var current *ensoEvent
	if n := len(events); n > 0 && events[n-1].Ongoing {
		current = &events[n-1]
	}
	ranked := append([]ensoEvent(nil), events...)
	sort.SliceStable(ranked, func(i, j int) bool { return d.ONI[ranked[i].Peak].Anom > d.ONI[ranked[j].Peak].Anom })
	var rows []ensoEvent
	for _, e := range ranked {
		if len(rows) < 8 || (current != nil && e.Start == current.Start) {
			rows = append(rows, e)
		}
	}
	for _, e := range rows {
		peak := d.ONI[e.Peak]
		span := d.ONI[e.Start].Label() + " – "
		if e.Ongoing {
			span += "ongoing"
		} else {
			span += d.ONI[e.End].Label()
		}
		data.Events = append(data.Events, ensoEventRow{
			Name: e.label(d.ONI), Span: span, Peak: signed(peak.Anom, 2), PeakSeason: peak.Label(),
			Strength: ensoStrength(peak.Anom), Tone: ensoTone(peak.Anom, false),
			Seasons: e.End - e.Start + 1, Current: e.Ongoing,
		})
	}

	// Compare the current event (or the latest) with the three strongest
	// before it, season by season from FMA of the onset year to MAM of the
	// next.
	var compare []ensoEvent
	if current != nil {
		compare = append(compare, *current)
	}
	for _, e := range ranked {
		if len(compare) == 4 {
			break
		}
		if current == nil || e.Start != current.Start {
			compare = append(compare, e)
		}
	}
	bySeason := map[[2]int]float64{}
	for _, s := range d.ONI {
		bySeason[[2]int{s.Year, s.Index}] = s.Anom
	}
	evChart := ensoChart{}
	for k := 2; k < 12+4; k++ {
		label := oniSeasons[k%12]
		if k >= 12 {
			label += " (yr 2)"
		}
		evChart.Labels = append(evChart.Labels, label)
		if k%2 == 0 {
			evChart.Ticks = append(evChart.Ticks, ensoTick{I: k - 2, Label: oniSeasons[k%12]})
		}
	}
	for i, e := range compare {
		y := e.onsetYear(d.ONI)
		s := ensoSeries{Name: e.label(d.ONI), Lead: i == 0 && e.Ongoing}
		for k := 2; k < 12+4; k++ {
			if v, ok := bySeason[[2]int{y + k/12, k % 12}]; ok {
				s.Values = append(s.Values, ptr(v))
			} else {
				s.Values = append(s.Values, nil)
			}
		}
		evChart.Series = append(evChart.Series, s)
		data.EventNames = append(data.EventNames, s.Name)
	}
	data.Charts.Events = evChart

	data.Charts.SOI = monthChart("SOI", d.SOI, 36, true)
	data.Charts.Heat = monthChart("Heat content", d.Heat, 36, false)

	if d.SSTMap != nil {
		data.SSTMap = fmt.Sprintf("%s/sst-anomaly.jpg?v=%s", ensoPagePath, strconv.FormatInt(d.SSTTime.Unix(), 36))
		data.SSTAlt = fmt.Sprintf("Map of Pacific Ocean sea surface temperature anomalies on %s, showing %s along the equator",
			d.SSTTime.UTC().Format("January 2, 2006"), map[string]string{
				"warm": "El Niño's band of warmer-than-average water",
				"cool": "La Niña's band of cooler-than-average water",
			}[data.PhaseTone])
		if data.PhaseTone == "neutral" {
			data.SSTAlt = fmt.Sprintf("Map of Pacific Ocean sea surface temperature anomalies on %s", d.SSTTime.UTC().Format("January 2, 2006"))
		}
	}

	updated := last.Date
	if d.SSTTime.After(updated) {
		updated = d.SSTTime
	}
	data.Updated = updated.UTC().Format("January 2, 2006")
	data.UpdatedISO = updated.UTC().Format(time.RFC3339)

	var currentLabel string
	if current != nil {
		currentLabel = current.label(d.ONI)
		data.Heading = "El Niño " + currentLabel + " Tracker"
	}
	ensoSummaries(&data, d, weeks, events, current)
	data.FAQ = ensoFAQs(data, d, events, current)
	data.SEO = ensoSEO(siteURL, data, d, currentLabel)
	return data
}

const ensoStaticDescription = "Track El Niño and La Niña: weekly Niño 3.4 sea surface temperatures, the ONI, Southern Oscillation, ocean heat content, NOAA's ENSO outlook and the Pacific swell map."

// ensoPhaseLabel is the phase with its strength: "Very strong El Niño".
func ensoPhaseLabel(anom float64) string {
	phase := ensoPhase(anom)
	if s := ensoStrength(anom); s != "" {
		phase = strings.ToUpper(s[:1]) + s[1:] + " " + phase
	}
	return phase
}

func ordinal(n int) string {
	suffix := "th"
	if n%100 < 11 || n%100 > 13 {
		switch n % 10 {
		case 1:
			suffix = "st"
		case 2:
			suffix = "nd"
		case 3:
			suffix = "rd"
		}
	}
	return strconv.Itoa(n) + suffix
}

// eventRank is the current event's place among El Niños by peak ONI,
// 1 for the highest.
func eventRank(oni []oniSeason, events []ensoEvent, current ensoEvent) int {
	rank := 1
	for _, e := range events {
		if e.Start != current.Start && oni[e.Peak].Anom > oni[current.Peak].Anom {
			rank++
		}
	}
	return rank
}

func ensoSummaries(data *ENSOPageData, d *ensoData, weeks []ninoWeek, events []ensoEvent, current *ensoEvent) {
	first, last := weeks[0], weeks[len(weeks)-1]
	warmest := 0
	for r := range last.Anom {
		if math.Abs(last.Anom[r]) > math.Abs(last.Anom[warmest]) {
			warmest = r
		}
	}
	data.WeeklySummary = fmt.Sprintf("Over the past year Niño 3.4 went from %s°C (week of %s) to %s°C (week of %s). %s is now the furthest from average, at %s°C.",
		signed(first.Anom[nino34], 1), first.Date.Format("Jan 2, 2006"), signed(last.Anom[nino34], 1), last.Date.Format("Jan 2, 2006"),
		ninoNames[warmest], signed(last.Anom[warmest], 1))

	if current != nil {
		peak := d.ONI[current.Peak]
		record := current
		for i := range events {
			if d.ONI[events[i].Peak].Anom > d.ONI[record.Peak].Anom {
				record = &events[i]
			}
		}
		rank := eventRank(d.ONI, events, *current)
		s := fmt.Sprintf("The %s El Niño's ONI has reached %s°C (%s), ", current.label(d.ONI), signed(peak.Anom, 2), peak.Label())
		if rank == 1 {
			s += "the highest ONI peak of any El Niño since 1950."
		} else {
			s += fmt.Sprintf("the %s highest ONI peak of any El Niño since 1950; the highest is %s°C, in %s.",
				ordinal(rank), signed(d.ONI[record.Peak].Anom, 2), record.label(d.ONI))
		}
		data.EventSummary = s
	}

	ninas := findENSOEvents(d.ONI, -1)
	data.ONISummary = fmt.Sprintf("Since 1950 the ONI has recorded %d El Niño and %d La Niña episodes. The latest season, %s, is %s°C.",
		len(events), len(ninas), d.ONI[len(d.ONI)-1].Label(), signed(d.ONI[len(d.ONI)-1].Anom, 2))

	if n := len(d.Heat); n > 1 {
		h, prev := d.Heat[n-1], d.Heat[n-2]
		data.HeatSummary = fmt.Sprintf("In %s %d the upper ocean was %s°C from average, against %s°C the month before.",
			monthAbbr[h.Month], h.Year, signed(h.Value, 2), signed(prev.Value, 2))
	}
	if n := len(d.SOI); n > 0 {
		s := d.SOI[n-1]
		run := 0
		for i := n - 1; i >= 0 && (d.SOI[i].Value < 0) == (s.Value < 0); i-- {
			run++
		}
		sign := "negative"
		if s.Value >= 0 {
			sign = "positive"
		}
		data.SOISummary = fmt.Sprintf("The SOI was %s in %s %d, %s for %d %s in a row.",
			signed(s.Value, 1), monthAbbr[s.Month], s.Year, sign, run, plural(run, "month", "months"))
	}
}

func ensoFAQs(data ENSOPageData, d *ensoData, events []ensoEvent, current *ensoEvent) []ensoFAQ {
	last := d.Weeks[len(d.Weeks)-1]
	n34 := last.Anom[nino34]
	oni := d.ONI[len(d.ONI)-1]
	advisory := ""
	if data.Status != "" {
		advisory = " NOAA's ENSO alert status is: " + data.Status + "."
	}
	var now string
	switch ensoPhase(n34) {
	case "El Niño":
		now = fmt.Sprintf("Yes. In the week of %s, sea surface temperatures in the Niño 3.4 region of the equatorial Pacific were %s°C above average, past the +0.5°C El Niño threshold.%s",
			last.Date.Format("January 2, 2006"), signed(n34, 1), advisory)
	case "La Niña":
		now = fmt.Sprintf("No, the Pacific is in La Niña. In the week of %s, Niño 3.4 sea surface temperatures were %s°C from average, past the −0.5°C La Niña threshold.%s",
			last.Date.Format("January 2, 2006"), signed(n34, 1), advisory)
	default:
		now = fmt.Sprintf("No. In the week of %s, Niño 3.4 sea surface temperatures were %s°C from average, inside the ±0.5°C neutral range.%s",
			last.Date.Format("January 2, 2006"), signed(n34, 1), advisory)
	}
	if data.Synopsis != "" {
		now += " NOAA's synopsis: " + data.Synopsis
	}
	faqs := []ensoFAQ{{Q: "Is El Niño happening right now?", A: now}}

	if current != nil {
		peak := d.ONI[current.Peak]
		a := fmt.Sprintf("By the historical Oceanic Niño Index (ONI), the %s El Niño is %s: its 3-month average has reached %s°C (%s), the %s highest ONI peak of any El Niño since 1950. NOAA counts +1.5°C as strong and +2.0°C as very strong.",
			current.label(d.ONI), ensoStrength(peak.Anom), signed(peak.Anom, 2), peak.Label(), ordinal(eventRank(d.ONI, events, *current)))
		a = strings.Replace(a, "the 1st highest", "the highest", 1)
		faqs = append(faqs, ensoFAQ{Q: "How strong is the current El Niño?", A: a})
	}

	faqs = append(faqs,
		ensoFAQ{Q: "What are Niño 3.4 and the ONI?", A: fmt.Sprintf("Niño 3.4 is the region of the equatorial Pacific from 5°N to 5°S and 170°W to 120°W. Its sea surface temperature anomaly is the main measure of El Niño and La Niña. The Oceanic Niño Index (ONI) is its 3-month running average, and an El Niño episode is five or more overlapping seasons at +0.5°C or above. This page's charts and event rankings use this historical ONI, which runs back to 1950. Since February 1, 2026, NOAA's Climate Prediction Center officially monitors and forecasts ENSO with the Relative Oceanic Niño Index (RONI) instead: Niño 3.4 minus the average across the global tropics, rescaled to match the ONI, so peaks and rankings here can differ from NOAA's official RONI values. The latest ONI, for %s, is %s°C.", oni.Label(), signed(oni.Anom, 2))},
		ensoFAQ{Q: "How does El Niño affect surf?", A: "In El Niño winters the North Pacific jet stream tends to stretch east and south, so storms form closer to Hawaii and the U.S. West Coast. That usually brings bigger, more frequent and more westerly swell to Hawaii and California, along with more rain and onshore wind. The eastern Pacific hurricane season also tends to be busier, sending south swell to Mexico and Southern California. These are tendencies, not a forecast for any one swell."},
		ensoFAQ{Q: "How often is this El Niño tracker updated?", A: "The sea surface temperature map updates daily, the Niño region temperatures weekly, and the ONI, Southern Oscillation, heat content and MEI monthly. NOAA's ENSO diagnostic discussion comes out monthly, on the second Thursday. The Pacific swell map shows the GFS-Wave model for the current hour."},
	)
	return faqs
}

func ensoSEO(siteURL string, data ENSOPageData, d *ensoData, currentLabel string) SEOPage {
	canonical := siteURL + ensoPagePath
	last := d.Weeks[len(d.Weeks)-1]
	oni := d.ONI[len(d.ONI)-1]
	title := "El Niño Tracker: Latest ENSO Update & Pacific Sea Temperatures | OpenSwells"
	if currentLabel != "" {
		title = "El Niño " + currentLabel + " Tracker: Latest ENSO Update | OpenSwells"
	}
	description := fmt.Sprintf("%s: Niño 3.4 is %s°C from average (week of %s), ONI %s°C. Pacific sea temperature maps, ENSO indices, NOAA's outlook and the swell map.",
		data.Phase, signed(last.Anom[nino34], 1), last.Date.Format("Jan 2, 2006"), signed(oni.Anom, 2))

	page := SEOPage{
		Title:          title,
		Description:    description,
		Canonical:      canonical,
		OpenGraphTitle: fmt.Sprintf("%s: Niño 3.4 at %s°C", data.Phase, signed(last.Anom[nino34], 1)),
		OGDescription:  data.Synopsis,
	}
	if d.Card != nil {
		page.ImageURL = fmt.Sprintf("%s%s/card.jpg?v=%s", siteURL, ensoPagePath, strconv.FormatInt(d.SSTTime.Unix(), 36)+"-"+last.Date.Format("20060102"))
		page.ImageAlt = fmt.Sprintf("%s: Niño 3.4 at %s°C, over a map of Pacific sea surface temperature anomalies", data.Phase, signed(last.Anom[nino34], 1))
	}

	noaa := map[string]interface{}{"@type": "Organization", "name": "NOAA Climate Prediction Center", "url": "https://www.cpc.ncep.noaa.gov/"}
	webPage := map[string]interface{}{
		"@type": "WebPage", "@id": canonical + "#webpage", "url": canonical,
		"name": data.Heading, "headline": data.Heading + ": " + data.Phase, "description": description,
		"dateModified": data.UpdatedISO, "inLanguage": "en",
		"isPartOf":   map[string]interface{}{"@type": "WebSite", "name": "OpenSwells", "url": siteURL + "/"},
		"breadcrumb": map[string]interface{}{"@id": canonical + "#breadcrumb"},
		"about": map[string]interface{}{
			"@type": "Thing", "name": "El Niño–Southern Oscillation",
			"sameAs": "https://en.wikipedia.org/wiki/El_Niño–Southern_Oscillation",
		},
		"mainEntity": map[string]interface{}{"@id": canonical + "#dataset"},
	}
	if page.ImageURL != "" {
		webPage["primaryImageOfPage"] = map[string]interface{}{"@type": "ImageObject", "url": page.ImageURL, "width": cardW, "height": cardH}
	}
	dataset := map[string]interface{}{
		"@type": "Dataset", "@id": canonical + "#dataset", "url": canonical,
		"name":        "El Niño and ENSO indices: Niño 3.4, ONI, SOI and equatorial heat content",
		"description": "Weekly sea surface temperature anomalies for the Niño 1+2, 3, 3.4 and 4 regions, the Oceanic Niño Index since 1950, the Southern Oscillation Index, the equatorial upper-ocean heat content anomaly and the Multivariate ENSO Index, from NOAA, with the current ENSO status.",
		"keywords":    []string{"El Niño", "La Niña", "ENSO", "Niño 3.4", "Oceanic Niño Index", "sea surface temperature anomaly", "Southern Oscillation Index"},
		"creator":     noaa,
		"isBasedOn": []string{
			ensoWeekly.URL, ensoONI.URL, ensoSOI.URL, ensoHeat.URL, ensoMEI.URL, ensoDiscussion.URL,
		},
		"license":             "https://www.usa.gov/government-works",
		"isAccessibleForFree": true,
		"dateModified":        data.UpdatedISO,
		"temporalCoverage":    fmt.Sprintf("1950-01/%s", last.Date.Format("2006-01-02")),
		"spatialCoverage": map[string]interface{}{
			"@type": "Place", "name": "Equatorial Pacific Ocean",
			"geo": map[string]interface{}{"@type": "GeoShape", "box": "-10 160 10 -80"},
		},
		"variableMeasured": []string{"Niño 3.4 SST anomaly", "Niño 1+2 SST anomaly", "Niño 3 SST anomaly", "Niño 4 SST anomaly", "Oceanic Niño Index", "Southern Oscillation Index", "Equatorial upper-ocean heat content anomaly", "Multivariate ENSO Index"},
	}
	var questions []interface{}
	for _, f := range data.FAQ {
		questions = append(questions, map[string]interface{}{
			"@type": "Question", "name": f.Q,
			"acceptedAnswer": map[string]interface{}{"@type": "Answer", "text": f.A},
		})
	}
	page.StructuredData = map[string]interface{}{
		"@context": "https://schema.org",
		"@graph": []interface{}{
			webPage,
			map[string]interface{}{"@type": "BreadcrumbList", "@id": canonical + "#breadcrumb", "itemListElement": []interface{}{
				map[string]interface{}{"@type": "ListItem", "position": 1, "name": "OpenSwells", "item": siteURL + "/"},
				map[string]interface{}{"@type": "ListItem", "position": 2, "name": "El Niño tracker", "item": canonical},
			}},
			dataset,
			map[string]interface{}{"@type": "FAQPage", "@id": canonical + "#faq", "mainEntity": questions},
		},
	}
	return page
}

// --- Home page popup --------------------------------------------------------

// ensoTeaser is the home page's El Niño popup.
type ensoTeaser struct {
	Phase, Tone string
	Nino34      string // "+3.4"
	Week        string // "Nov 25"
	// Trend is the last few months of weekly Niño 3.4 anomalies as SVG
	// paths in a ensoTrendW x ensoTrendH box: Line the series, Area the
	// series closed to the zero line, ZeroY that line's height.
	Trend ensoTrend
	// Key names this week's reading, so a popup dismissed last week
	// shows again when there is a new one.
	Key string
}

// newENSOTeaser is the popup for the latest week, or nil inside the
// neutral band, where there's nothing to point at.
func newENSOTeaser(d *ensoData) *ensoTeaser {
	if d == nil || len(d.Weeks) == 0 {
		return nil
	}
	last := d.Weeks[len(d.Weeks)-1]
	n34 := last.Anom[nino34]
	if ensoPhase(n34) == "ENSO-neutral" {
		return nil
	}
	return &ensoTeaser{
		Phase:  ensoPhaseLabel(n34),
		Tone:   ensoTone(n34, false),
		Nino34: signed(n34, 1),
		Week:   last.Date.Format("Jan 2"),
		Trend:  newENSOTrend(d.Weeks),
		Key:    last.Date.Format("2006-01-02"),
	}
}

const (
	ensoTrendWeeks = 26 // about six months
	ensoTrendW     = 248
	ensoTrendH     = 40
)

type ensoTrend struct {
	Line, Area string
	ZeroY      string
	Since      string // "Jun" for the first week shown
	Ok         bool
}

// newENSOTrend draws the last ensoTrendWeeks of Niño 3.4 on a scale that
// always includes zero, so the line reads as distance from average.
func newENSOTrend(weeks []ninoWeek) ensoTrend {
	if len(weeks) > ensoTrendWeeks {
		weeks = weeks[len(weeks)-ensoTrendWeeks:]
	}
	if len(weeks) < 2 {
		return ensoTrend{}
	}
	lo, hi := 0.0, 0.0
	for _, w := range weeks {
		lo, hi = math.Min(lo, w.Anom[nino34]), math.Max(hi, w.Anom[nino34])
	}
	if hi-lo < 1 {
		hi = lo + 1
	}
	const pad = 3.0 // keep the stroke inside the box
	x := func(i int) float64 { return float64(i) / float64(len(weeks)-1) * ensoTrendW }
	y := func(v float64) float64 { return pad + (hi-v)/(hi-lo)*(ensoTrendH-2*pad) }
	var line strings.Builder
	for i, w := range weeks {
		cmd := "L"
		if i == 0 {
			cmd = "M"
		}
		fmt.Fprintf(&line, "%s%.1f %.1f", cmd, x(i), y(w.Anom[nino34]))
	}
	zero := y(0)
	return ensoTrend{
		Line:  line.String(),
		Area:  fmt.Sprintf("%sL%.1f %.1fL0 %.1fZ", line.String(), x(len(weeks)-1), zero, zero),
		ZeroY: fmt.Sprintf("%.1f", zero),
		Since: weeks[0].Date.Format("Jan"),
		Ok:    true,
	}
}

// --- Pacific swell map ------------------------------------------------------

const (
	pacificMapW = 1600
	pacificMapH = 900
)

// pacificView spans the Pacific from Asia to the Americas.
func pacificView() mercView {
	return viewAt(197, 14, 176, pacificMapW, pacificMapH, 0.5, 0.5)
}

func pacificSwellMapPath(staticDir string) string {
	path := ensoPagePath + "/swell-map.jpg"
	if v := imageVersion(staticDir, time.Now()); v != "" {
		path += "?v=" + v
	}
	return path
}

func pacificSwellMap(frame *heatmapFrame) ([]byte, error) {
	view := pacificView()
	var spots []Spot
	if spotStore != nil {
		for _, s := range spotStore.All() {
			lon := math.Mod(s.Lon+360, 360)
			if lon >= view.X0 && lon <= view.X1 && s.Lat <= view.North() && s.Lat >= view.South() {
				spots = append(spots, s)
			}
		}
	}
	return renderMap(frame, view, regionMarkers(spots, view, 3.5))
}

// --- Handlers ---------------------------------------------------------------

func ensoPageHandler(tmpl *template.Template, siteURL, staticDir string) gin.HandlerFunc {
	return func(c *gin.Context) {
		data := ensoPageData(siteURL, staticDir, ensoTracker.Current())
		status := http.StatusOK
		if !data.Ready {
			// Tell crawlers to come back rather than index an empty page.
			c.Header("Retry-After", "120")
			status = http.StatusServiceUnavailable
		}
		renderTemplateStatus(c, tmpl, "elnino.html", data, status)
	}
}

func ensoCardHandler(c *gin.Context) {
	d := ensoTracker.Current()
	if d == nil || d.Card == nil {
		c.Status(http.StatusNotFound)
		return
	}
	c.Header("Cache-Control", "public, max-age=3600")
	c.Data(http.StatusOK, "image/jpeg", d.Card)
}

func ensoSSTMapHandler(c *gin.Context) {
	d := ensoTracker.Current()
	if d == nil || d.SSTMap == nil {
		c.Status(http.StatusNotFound)
		return
	}
	if c.Query("v") == strconv.FormatInt(d.SSTTime.Unix(), 36) {
		c.Header("Cache-Control", "public, max-age=86400")
	} else {
		c.Header("Cache-Control", "public, max-age=600")
	}
	c.Data(http.StatusOK, "image/jpeg", d.SSTMap)
}

func pacificSwellMapHandler(staticDir string) gin.HandlerFunc {
	return func(c *gin.Context) {
		serveFrameImage(c, staticDir, mapCache, "map\x00el-nino-pacific", "image/jpeg", 3600, pacificSwellMap)
	}
}
