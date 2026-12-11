package main

import (
	"math"
	"testing"
	"time"
)

func rss(comps []SwellComponent, windSea bool) float64 {
	e := 0.0
	for _, c := range comps {
		if c.WindSea == windSea {
			e += c.HeightM * c.HeightM
		}
	}
	return math.Sqrt(e)
}

func TestCalibrateNearshoreMatchesNwpsEnergy(t *testing.T) {
	comps := []SwellComponent{
		{HeightM: 0.4, PeriodS: 16.7, DirDeg: 276},
		{HeightM: 0.3, PeriodS: 9.4, DirDeg: 260},
		{HeightM: 0.4, PeriodS: 3.7, DirDeg: 266, WindSea: true},
	}
	hours := []hourSwells{{Comps: comps}}
	calibrateNearshore(hours, []*nwpsPoint{{H: 1.0, S: 0.9, P: 14.9, D: 267}})
	got := hours[0].Comps
	if s := rss(got, false); math.Abs(s-0.9) > 1e-9 {
		t.Errorf("swell energy = %.3f m, want 0.9", s)
	}
	if w := rss(got, true); math.Abs(w-math.Sqrt(1-0.81)) > 1e-9 {
		t.Errorf("wind sea = %.3f m, want %.3f", w, math.Sqrt(0.19))
	}
	if got[0].PeriodS != 16.7 || got[0].DirDeg != 276 || math.Abs(got[0].HeightM/got[1].HeightM-0.4/0.3) > 1e-9 {
		t.Errorf("partition shape changed: %+v", got)
	}
	if comps[0].HeightM != 0.4 {
		t.Error("input slice mutated")
	}
}

func TestCalibrateNearshoreTotalOnlyWithoutSwellHeight(t *testing.T) {
	hours := []hourSwells{{Comps: []SwellComponent{
		{HeightM: 0.3, PeriodS: 14},
		{HeightM: 0.4, PeriodS: 4, WindSea: true},
	}}}
	calibrateNearshore(hours, []*nwpsPoint{{H: 1.0}})
	if total := math.Hypot(rss(hours[0].Comps, false), rss(hours[0].Comps, true)); math.Abs(total-1.0) > 1e-9 {
		t.Errorf("total = %.3f m, want 1.0", total)
	}
}

func TestCalibrateNearshoreFadesPastHorizon(t *testing.T) {
	n := 30
	hours := make([]hourSwells, n)
	ns := make([]*nwpsPoint, n)
	for i := range hours {
		hours[i].Comps = []SwellComponent{{HeightM: 0.5, PeriodS: 14}}
	}
	ns[0] = &nwpsPoint{H: 1.0, S: 1.0} // factor 2, then NWPS ends
	calibrateNearshore(hours, ns)
	want := func(i int) float64 {
		if i >= nearshoreFadeHours {
			return 0.5
		}
		return 0.5 * (1 + float64(nearshoreFadeHours-i)/nearshoreFadeHours)
	}
	for i := range hours {
		if h := hours[i].Comps[0].HeightM; math.Abs(h-want(i)) > 1e-9 {
			t.Errorf("hour %d height = %.4f, want %.4f", i, h, want(i))
		}
	}
}

func TestCalibrateNearshoreNoNwpsLeavesTrains(t *testing.T) {
	hours := []hourSwells{{Comps: []SwellComponent{{HeightM: 0.5, PeriodS: 14}}}}
	calibrateNearshore(hours, []*nwpsPoint{nil})
	if hours[0].Comps[0].HeightM != 0.5 {
		t.Errorf("height = %v, want unchanged 0.5", hours[0].Comps[0].HeightM)
	}
}

func TestCalibrateNearshoreConservesEnergyWithoutGlobalWindSea(t *testing.T) {
	// El Porto scenario: global grid has a single 0.6 m @ 7.7 s swell and no
	// WindSea (windE == 0), while NWPS has 1.1 m combined seas (0.55 m swell,
	// 10.1 s primary period from 245 deg). The remaining 0.95 m of NWPS energy
	// must not be dropped.
	hours := []hourSwells{{Comps: []SwellComponent{
		{HeightM: 0.6, PeriodS: 7.7, DirDeg: 266},
	}}}
	calibrateNearshore(hours, []*nwpsPoint{{H: 1.1, S: 0.55, P: 10.1, D: 245}})
	got := hours[0].Comps
	total := math.Hypot(rss(got, false), rss(got, true))
	if math.Abs(total-1.1) > 1e-9 {
		t.Fatalf("total energy = %.3f m, want 1.100 (%+v)", total, got)
	}
	if s := rss(got, false); math.Abs(s-0.55) > 1e-9 {
		t.Errorf("swell = %.3f m, want 0.55", s)
	}
	var ws *SwellComponent
	for i := range got {
		if got[i].WindSea {
			ws = &got[i]
		}
	}
	if ws == nil || ws.PeriodS != 10.1 || ws.DirDeg != 245 {
		t.Fatalf("synthesized wind sea = %+v, want period 10.1 dir 245", ws)
	}

	// Groundswell-dominated (n.S >= rem) caps synthesized wind-sea period so
	// local wind chop isn't broken as 15 s groundswell.
	hours = []hourSwells{{Comps: []SwellComponent{{HeightM: 0.9, PeriodS: 15, DirDeg: 210}}}}
	calibrateNearshore(hours, []*nwpsPoint{{H: 1.1, S: 0.85, P: 15, D: 210}})
	for _, c := range hours[0].Comps {
		if c.WindSea && c.PeriodS != 6.0 {
			t.Errorf("minor wind sea period = %.1f, want capped 6.0", c.PeriodS)
		}
	}

	// Tiny residual (rem < windAddMinM) folds into the swell scale instead of
	// creating a noisy wind-sea row, still conserving total energy n.H.
	hours = []hourSwells{{Comps: []SwellComponent{{HeightM: 0.6, PeriodS: 10, DirDeg: 250}}}}
	calibrateNearshore(hours, []*nwpsPoint{{H: 1.0, S: 0.98, P: 10, D: 250}})
	if len(hours[0].Comps) != 1 || math.Abs(hours[0].Comps[0].HeightM-1.0) > 1e-9 {
		t.Errorf("small residual comps = %+v, want single 1.0 m swell", hours[0].Comps)
	}
}

func TestBuildSpotForecastUsesCalibratedSwellsWithoutDoubleCounting(t *testing.T) {
	start := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	p := swellPoint{
		H:   [3]float64{0.8, 0.6},
		P:   [3]float64{12.0, 8.0},
		D:   [3]float64{250, 270},
		Has: [3]bool{true, true},
	}
	// NWPS combined = 0.5 m pure swell (0.5x of global 1.0 m RSS):
	// Primary should be calibrated Swell 1 (0.4 m @ 12 s) and Secondary
	// should be calibrated Swell 2 (0.3 m @ 8 s), not NWPS combined + raw P1.
	n := &nwpsPoint{H: 0.5, S: 0.5, P: 11.5, D: 248}
	forecast, _ := buildSpotForecast(start, []spotSample{{hour: 0, p: p, nwps: n}})
	row := forecast.Forecast[0]
	if row.PrimaryWaveHeight != "0.4" || row.PrimaryPeriod != "12.0" || row.PrimaryDegrees != "250" {
		t.Errorf("primary = %s @ %ss %s, want calibrated swell 1 (0.4 @ 12.0s 250)",
			row.PrimaryWaveHeight, row.PrimaryPeriod, row.PrimaryDegrees)
	}
	if row.SecondaryWaveHeight != "0.3" || row.SecondaryPeriod != "8.0" || row.SecondaryDegrees != "270" {
		t.Errorf("secondary = %s @ %ss %s, want calibrated swell 2 (0.3 @ 8.0s 270)",
			row.SecondaryWaveHeight, row.SecondaryPeriod, row.SecondaryDegrees)
	}
	if row.TertiaryWaveHeight != "" {
		t.Errorf("tertiary = %q, want empty (no shifted global partition)", row.TertiaryWaveHeight)
	}
}

func TestLerpNwpsDoesNotInterpolateMissingSwellToZero(t *testing.T) {
	a := &nwpsPoint{H: 1.0, S: 0.9, P: 12, D: 250}
	b := &nwpsPoint{H: 1.2, S: 0, P: 12, D: 260}
	mid := lerpNwps(a, b, 0.5)
	if mid.S != 0 {
		t.Errorf("mid.S = %.2f, want 0 so missing swell falls back to H", mid.S)
	}
	if math.Abs(mid.H-1.1) > 1e-9 || mid.D != 255 {
		t.Errorf("mid = %+v, want H=1.1 D=255", mid)
	}
}
