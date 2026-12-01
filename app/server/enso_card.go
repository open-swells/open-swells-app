package main

import (
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"math"
	"strings"
)

// The share card's SST color bar: Coral Reef Watch's scale, -5 to +5°C,
// as a few stops blended between.
var sstLegendStops = []struct {
	at  float64 // 0..1 along the bar
	col color.RGBA
}{
	{0.00, color.RGBA{0x5a, 0x00, 0x60, 0xff}},
	{0.10, color.RGBA{0x30, 0x20, 0xa8, 0xff}},
	{0.20, color.RGBA{0x00, 0x10, 0xc0, 0xff}},
	{0.30, color.RGBA{0x00, 0x50, 0xff, 0xff}},
	{0.40, color.RGBA{0x00, 0xc8, 0xff, 0xff}},
	{0.48, color.RGBA{0xd9, 0xd9, 0xd9, 0xff}},
	{0.52, color.RGBA{0xd9, 0xd9, 0xd9, 0xff}},
	{0.55, color.RGBA{0xf5, 0xe6, 0x00, 0xff}},
	{0.65, color.RGBA{0xf5, 0xa8, 0x00, 0xff}},
	{0.75, color.RGBA{0xff, 0x6a, 0x00, 0xff}},
	{0.85, color.RGBA{0xe0, 0x10, 0x00, 0xff}},
	{1.00, color.RGBA{0x60, 0x00, 0x00, 0xff}},
}

func sstLegendColor(t float64) color.RGBA {
	for i := 1; i < len(sstLegendStops); i++ {
		a, b := sstLegendStops[i-1], sstLegendStops[i]
		if t <= b.at {
			f := (t - a.at) / (b.at - a.at)
			mix := func(x, y uint8) uint8 { return uint8(math.Round(float64(x) + f*(float64(y)-float64(x)))) }
			return color.RGBA{mix(a.col.R, b.col.R), mix(a.col.G, b.col.G), mix(a.col.B, b.col.B), 0xff}
		}
	}
	return sstLegendStops[len(sstLegendStops)-1].col
}

var (
	cardWarm = color.RGBA{0xeb, 0x62, 0x63, 0xff}
	cardCool = color.RGBA{0x33, 0x8c, 0xed, 0xff}
	cardGray = color.RGBA{0x4b, 0x4e, 0x56, 0xff}
)

// renderENSOCard is the El Niño page's link preview: the phase and this
// week's Niño 3.4 in the panel, over the SST anomaly map.
func renderENSOCard(d *ensoData) ([]byte, error) {
	if len(d.Weeks) == 0 || len(d.ONI) == 0 {
		return nil, fmt.Errorf("no data")
	}
	loadCardFonts()
	last := d.Weeks[len(d.Weeks)-1]
	n34 := last.Anom[nino34]
	oni := d.ONI[len(d.ONI)-1]

	img := image.NewRGBA(image.Rect(0, 0, cardW, cardH))
	if d.sstCard != nil {
		draw.Draw(img, img.Bounds(), d.sstCard, image.Point{}, draw.Src)
	} else {
		draw.Draw(img, img.Bounds(), image.NewUniform(cardWater), image.Point{}, draw.Src)
	}
	draw.Draw(img, image.Rect(0, 0, cardPanelW, cardH), image.NewUniform(color.NRGBA{0x0e, 0x0f, 0x12, 0xfa}), image.Point{}, draw.Over)
	draw.Draw(img, image.Rect(cardPanelW, 0, cardPanelW+1, cardH), image.NewUniform(cardLine), image.Point{}, draw.Src)
	panel := img.SubImage(image.Rect(0, 0, cardPanelW, cardH)).(*image.RGBA)

	textW := cardPanelW - 2*cardPad
	y := 84
	brand := cardFace(cardFonts.bold, 22)
	drawText(panel, brand, cardAccent, cardPad, y, "OPENSWELLS")
	drawText(panel, cardFace(cardFonts.medium, 22), cardText3, cardPad+measure(brand, "OPENSWELLS")+12, y, "EL NIÑO TRACKER")
	y += 34

	// The phase, its strength on the first line and the phase on the
	// second so "El Niño" never splits, after a dot in its color.
	var lines []string
	if s := ensoStrength(n34); s != "" {
		lines = []string{strings.ToUpper(s[:1]) + s[1:], ensoPhase(n34)}
	} else {
		lines = []string{ensoPhase(n34)}
	}
	dot := map[string]color.RGBA{"warm": cardWarm, "cool": cardCool}[ensoTone(n34, false)]
	if dot == (color.RGBA{}) {
		dot = cardGray
	}
	size := 58.0
	face := cardFace(cardFonts.bold, size)
	for ; size > 34 && widest(face, lines) > textW; size -= 4 {
		face = cardFace(cardFonts.bold, size)
	}
	firstBaseline := 0
	for i, line := range lines {
		y += int(size * 1.08)
		if i == 0 {
			firstBaseline = y
		}
		drawText(panel, face, cardText, cardPad, y, truncateText(face, line, textW))
	}
	fillCircle(panel, float64(cardPad)-24, float64(firstBaseline)-size*0.36, 8, dot)

	if status := d.Discussion.Status; status != "" {
		f := cardFace(cardFonts.regular, 24)
		y += 40
		drawText(panel, f, cardText2, cardPad, y, truncateText(f, "NOAA: "+status, textW))
	}
	y += 34
	draw.Draw(panel, image.Rect(cardPad, y, cardPanelW-cardPad, y+1), image.NewUniform(cardLine), image.Point{}, draw.Src)

	y += 44
	drawText(panel, cardFace(cardFonts.bold, 18), cardText3, cardPad, y, "NIÑO 3.4 THIS WEEK")
	y += 74
	big := cardFace(cardFonts.bold, 68)
	value := cardSigned(n34, 1) + "°C"
	drawText(panel, big, cardText, cardPad, y, value)
	drawText(panel, cardFace(cardFonts.medium, 22), cardText2, cardPad+measure(big, value)+14, y, "from average")

	line := cardFace(cardFonts.regular, 24)
	for _, l := range []string{
		fmt.Sprintf("ONI %s°C · %s", cardSigned(oni.Anom, 2), oni.Label()),
		"Week of " + last.Date.Format("Jan 2, 2006"),
	} {
		if y+40 > cardH-110 {
			break
		}
		y += 40
		drawText(panel, line, cardText2, cardPad, y, truncateText(line, strings.TrimSpace(l), textW))
	}

	// The SST color bar and its label on the bottom edge.
	by := cardH - 92
	for x := 0; x < textW; x++ {
		col := sstLegendColor(float64(x) / float64(textW-1))
		draw.Draw(panel, image.Rect(cardPad+x, by, cardPad+x+1, by+8), image.NewUniform(col), image.Point{}, draw.Src)
	}
	small := cardFace(cardFonts.medium, 15)
	drawText(panel, small, cardText3, cardPad, by+28, "-5°C")
	drawText(panel, small, cardText3, cardPad+textW/2-measure(small, "0")/2, by+28, "0")
	drawText(panel, small, cardText3, cardPad+textW-measure(small, "+5°C"), by+28, "+5°C")
	footer := cardFace(cardFonts.medium, 20)
	drawText(panel, footer, cardText3, cardPad, cardH-40, truncateText(footer, "Sea surface temperature anomaly", textW))
	return encodeJPEG(img)
}

// cardSigned is signed with an ASCII minus, which the card fonts have.
func cardSigned(v float64, digits int) string {
	return strings.Replace(signed(v, digits), "−", "-", 1)
}
