package main

// Nearshore calibration of the classifier's wave trains. The global model's
// partitions carry each swell's period and direction, but near the coast
// its coarse grid misjudges how much energy arrives (sheltering, refraction
// and shoaling inside bays happen below its resolution). Where a spot lies
// inside an NWPS domain, the nearshore model's sea state is the better
// measure of size, so each hour's partitions are rescaled to match it:
// their shape stays the global model's, their energy becomes NWPS's.

import "math"

// nearshoreFadeHours is how far, in hours, an NWPS calibration reaches into
// hours that have none (backfilled hours before the run, and past the 144 h
// NWPS horizon), fading linearly back to the raw global trains. Without the
// fade, surf heights would step at the horizon.
const (
	nearshoreFadeHours = 24
	// windAddMinM is the minimum residual NWPS wind-wave height (m) worth
	// synthesizing as a separate WindSea train when the global grid has no
	// wind sea of its own. Smaller residuals are folded into the swell scale
	// so total NWPS energy is conserved without cluttering the breakdown.
	windAddMinM = 0.25
)

// nearshoreFactors is how one hour's trains are resized to NWPS: swell
// multiplies the swell partitions' heights, wind the wind sea's. When NWPS
// has both total and swell height and the global grid has a wind sea, swell
// partitions take NWPS swell energy and wind sea takes the remainder. When
// the global grid has no wind sea (windE == 0), a small residual folds into
// the swell scale while a substantial residual is returned in windAdd so
// total NWPS energy is never dropped on the floor.
func nearshoreFactors(comps []SwellComponent, n *nwpsPoint) (swell, wind float64, windAdd *SwellComponent, ok bool) {
	if n == nil || n.H <= 0 {
		return 1, 1, nil, false
	}
	swellE, windE := 0.0, 0.0
	for _, c := range comps {
		if c.WindSea {
			windE += c.HeightM * c.HeightM
		} else {
			swellE += c.HeightM * c.HeightM
		}
	}
	if swellE+windE == 0 {
		return 1, 1, nil, false
	}
	if n.S > 0 && swellE > 0 {
		s := math.Min(n.S, n.H)
		rem := math.Sqrt(math.Max(0, n.H*n.H-s*s))
		if windE > 0 {
			return s / math.Sqrt(swellE), rem / math.Sqrt(windE), nil, true
		}
		if rem >= windAddMinM {
			// When NWPS wind waves outweigh swell, NWPS's primary period
			// describes them directly; otherwise cap the period at typical
			// local wind chop so minor wind waves aren't broken as groundswell.
			period := 5.5
			if n.P > 0 {
				if rem > s {
					period = n.P
				} else {
					period = math.Min(n.P, 6.0)
				}
			}
			dir := n.D
			if n.P <= 0 && n.D == 0 {
				dir = comps[0].DirDeg
			}
			return s / math.Sqrt(swellE), 1, &SwellComponent{
				HeightM: rem, PeriodS: period, DirDeg: dir, WindSea: true,
			}, true
		}
	}
	k := n.H / math.Sqrt(swellE+windE)
	return k, k, nil, true
}

// calibrateNearshore rescales each hour's trains to the hour's NWPS sample
// (ns, parallel to hours; nil where there is none). Hours without one
// borrow the nearest calibrated hour's factors, faded toward 1 over
// nearshoreFadeHours. Hours are consecutive and hourly (buildSpotForecast).
func calibrateNearshore(hours []hourSwells, ns []*nwpsPoint) {
	type factors struct {
		swell, wind float64
		windAdd     *SwellComponent
		ok          bool
	}
	fs := make([]factors, len(hours))
	calibrated := false
	for i := range hours {
		if len(hours[i].Comps) == 0 && ns[i] != nil && ns[i].H > 0 && ns[i].P > 0 {
			hours[i].Comps = []SwellComponent{{HeightM: ns[i].H, PeriodS: ns[i].P, DirDeg: ns[i].D}}
			fs[i] = factors{swell: 1, wind: 1, ok: true}
			calibrated = true
			continue
		}
		s, w, add, ok := nearshoreFactors(hours[i].Comps, ns[i])
		fs[i] = factors{swell: s, wind: w, windAdd: add, ok: ok}
		calibrated = calibrated || ok
	}
	if !calibrated {
		return
	}
	for i := range hours {
		s, w, add := fs[i].swell, fs[i].wind, fs[i].windAdd
		if !fs[i].ok {
			s, w, add = 1, 1, nil
			for d := 1; d < nearshoreFadeHours; d++ {
				j := -1
				if i-d >= 0 && fs[i-d].ok {
					j = i - d
				} else if i+d < len(fs) && fs[i+d].ok {
					j = i + d
				}
				if j >= 0 {
					keep := 1 - float64(d)/nearshoreFadeHours
					s = 1 + (fs[j].swell-1)*keep
					w = 1 + (fs[j].wind-1)*keep
					if fs[j].windAdd != nil {
						hasWind := false
						for _, c := range hours[i].Comps {
							if c.WindSea {
								hasWind = true
								break
							}
						}
						if !hasWind {
							faded := *fs[j].windAdd
							faded.HeightM *= keep
							if faded.HeightM >= 0.05 {
								add = &faded
							}
						}
					}
					break
				}
			}
		}
		if s == 1 && w == 1 && add == nil {
			continue
		}
		comps := make([]SwellComponent, 0, len(hours[i].Comps)+1)
		for _, c := range hours[i].Comps {
			if c.WindSea {
				c.HeightM *= w
			} else {
				c.HeightM *= s
			}
			comps = append(comps, c)
		}
		if add != nil {
			comps = append(comps, *add)
		}
		hours[i].Comps = comps
	}
}
