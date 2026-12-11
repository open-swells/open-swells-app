package main

import (
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"os"
	"regexp"
	"strings"
)

const defaultNearbyCamMiles = 3.0

var camStore *CamStore

// SpotCam describes a free, publicly embeddable live webcam or coastal camera
// mapped to a surf spot in spots.json.
type SpotCam struct {
	SpotID       string  `json:"spot_id"`
	Label        string  `json:"label"`
	Type         string  `json:"type"` // "youtube", "hls", "image", "iframe"
	VideoID      string  `json:"video_id,omitempty"`
	ChannelID    string  `json:"channel_id,omitempty"`
	StreamURL    string  `json:"stream_url,omitempty"`
	EmbedURL     string  `json:"embed_url,omitempty"`
	ThumbnailURL string  `json:"thumbnail_url,omitempty"`
	SourceURL    string  `json:"source_url,omitempty"`
	Credit       string  `json:"credit,omitempty"`
	Network      string  `json:"network,omitempty"` // e.g. "youtube", "webcoos", "hls", "noaa"
	Nearby       bool    `json:"nearby,omitempty"`
	DistanceMi   float64 `json:"distance_mi,omitempty"`
	FromSpotID   string  `json:"from_spot_id,omitempty"`
	FromSpotName string  `json:"from_spot_name,omitempty"`
}

var (
	ytVideoIDRe   = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)
	ytChannelIDRe = regexp.MustCompile(`^UC[A-Za-z0-9_-]{20,}$`)
)

// CamStore holds curated live cams keyed by spot ID. It is immutable after
// load and safe for concurrent reads.
type CamStore struct {
	bySpot map[string][]SpotCam
	total  int
}

func isSafeHTTPS(raw string) bool {
	if raw == "" {
		return false
	}
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.Host != ""
}

func normalizeCam(c SpotCam) (SpotCam, bool) {
	c.SpotID = strings.TrimSpace(c.SpotID)
	c.Label = strings.TrimSpace(c.Label)
	c.Type = strings.ToLower(strings.TrimSpace(c.Type))
	c.VideoID = strings.TrimSpace(c.VideoID)
	c.ChannelID = strings.TrimSpace(c.ChannelID)
	c.StreamURL = strings.TrimSpace(c.StreamURL)
	c.EmbedURL = strings.TrimSpace(c.EmbedURL)
	c.ThumbnailURL = strings.TrimSpace(c.ThumbnailURL)
	c.SourceURL = strings.TrimSpace(c.SourceURL)
	c.Credit = strings.TrimSpace(c.Credit)
	c.Network = strings.ToLower(strings.TrimSpace(c.Network))
	c.FromSpotID = strings.TrimSpace(c.FromSpotID)
	c.FromSpotName = strings.TrimSpace(c.FromSpotName)
	if c.DistanceMi < 0 {
		c.DistanceMi = 0
	}

	if c.SpotID == "" || c.Label == "" {
		return SpotCam{}, false
	}
	if c.SourceURL != "" && !isSafeHTTPS(c.SourceURL) {
		c.SourceURL = ""
	}
	if c.ThumbnailURL != "" && !isSafeHTTPS(c.ThumbnailURL) {
		c.ThumbnailURL = ""
	}

	switch c.Type {
	case "youtube":
		if c.VideoID != "" && !ytVideoIDRe.MatchString(c.VideoID) {
			return SpotCam{}, false
		}
		if c.ChannelID != "" && !ytChannelIDRe.MatchString(c.ChannelID) {
			c.ChannelID = ""
		}
		if c.VideoID == "" && c.ChannelID == "" {
			return SpotCam{}, false
		}
		if c.VideoID != "" {
			c.EmbedURL = "https://www.youtube-nocookie.com/embed/" + c.VideoID + "?autoplay=1&mute=1&controls=0&rel=0&modestbranding=1"
			if c.ThumbnailURL == "" {
				c.ThumbnailURL = "https://i.ytimg.com/vi/" + c.VideoID + "/hqdefault.jpg"
			}
			if c.SourceURL == "" {
				c.SourceURL = "https://www.youtube.com/watch?v=" + c.VideoID
			}
		} else {
			c.EmbedURL = "https://www.youtube-nocookie.com/embed/live_stream?channel=" + c.ChannelID + "&autoplay=1&mute=1&controls=0&rel=0&modestbranding=1"
			if c.SourceURL == "" {
				c.SourceURL = "https://www.youtube.com/channel/" + c.ChannelID + "/live"
			}
		}
		if c.Network == "" {
			c.Network = "youtube"
		}
		return c, true

	case "hls":
		if !isSafeHTTPS(c.StreamURL) {
			return SpotCam{}, false
		}
		if c.Network == "" {
			c.Network = "hls"
		}
		return c, true

	case "image":
		if !isSafeHTTPS(c.StreamURL) {
			return SpotCam{}, false
		}
		if c.ThumbnailURL == "" {
			c.ThumbnailURL = c.StreamURL
		}
		if c.Network == "" {
			c.Network = "webcoos"
		}
		return c, true

	case "iframe":
		if !isSafeHTTPS(c.EmbedURL) {
			return SpotCam{}, false
		}
		return c, true

	default:
		return SpotCam{}, false
	}
}

// NewCamStore loads curated live cams from a JSON file. A missing file returns
// an empty store without error so deployments without cams.json still boot.
func NewCamStore(path string) (*CamStore, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return &CamStore{bySpot: map[string][]SpotCam{}}, nil
		}
		return nil, err
	}
	var entries []SpotCam
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, fmt.Errorf("parsing %s: %w", path, err)
	}
	bySpot := make(map[string][]SpotCam)
	total := 0
	for _, entry := range entries {
		norm, ok := normalizeCam(entry)
		if !ok {
			continue
		}
		bySpot[norm.SpotID] = append(bySpot[norm.SpotID], norm)
		total++
	}
	return &CamStore{bySpot: bySpot, total: total}, nil
}

// ForSpot returns the live cams mapped directly to spotID (nil when none).
func (s *CamStore) ForSpot(spotID string) []SpotCam {
	if s == nil {
		return nil
	}
	cams := s.bySpot[spotID]
	if len(cams) == 0 {
		return nil
	}
	out := make([]SpotCam, len(cams))
	copy(out, cams)
	return out
}

func camDistanceMiles(lat1, lon1, lat2, lon2 float64) float64 {
	const earthRadiusMiles = 3958.7613
	rad := math.Pi / 180
	p1, p2 := lat1*rad, lat2*rad
	dp := (lat2 - lat1) * rad
	dl := (lon2 - lon1) * rad
	h := math.Sin(dp/2)*math.Sin(dp/2) + math.Cos(p1)*math.Cos(p2)*math.Sin(dl/2)*math.Sin(dl/2)
	return 2 * earthRadiusMiles * math.Asin(math.Sqrt(h))
}

// ForSpotWithNearby returns direct cams for spot if present; otherwise it falls
// back to the closest spot with a direct cam within maxMiles, marking the
// returned cams as Nearby with DistanceMi, FromSpotID, and FromSpotName.
func (s *CamStore) ForSpotWithNearby(spot Spot, spots *SpotStore, maxMiles float64) []SpotCam {
	if s == nil {
		return nil
	}
	if direct := s.ForSpot(spot.ID); len(direct) > 0 {
		return direct
	}
	if spots == nil || maxMiles <= 0 {
		return nil
	}

	var bestSpot Spot
	var bestCams []SpotCam
	bestDist := math.Inf(1)

	for camSpotID, list := range s.bySpot {
		if camSpotID == spot.ID || len(list) == 0 {
			continue
		}
		// Only propagate direct (non-nearby) cams to neighboring breaks.
		var directList []SpotCam
		for _, c := range list {
			if !c.Nearby {
				directList = append(directList, c)
			}
		}
		if len(directList) == 0 {
			continue
		}
		other, ok := spots.Get(camSpotID)
		if !ok {
			continue
		}
		d := camDistanceMiles(spot.Lat, spot.Lon, other.Lat, other.Lon)
		if d <= maxMiles && (d < bestDist || (d == bestDist && other.ID < bestSpot.ID)) {
			bestDist = d
			bestSpot = other
			bestCams = directList
		}
	}

	if len(bestCams) == 0 {
		return nil
	}
	roundedDist := math.Round(bestDist*10) / 10
	out := make([]SpotCam, len(bestCams))
	for i, c := range bestCams {
		c.SpotID = spot.ID
		c.Nearby = true
		c.DistanceMi = roundedDist
		c.FromSpotID = bestSpot.ID
		c.FromSpotName = bestSpot.Name
		out[i] = c
	}
	return out
}

// HasCam reports whether spotID has at least one live cam.
func (s *CamStore) HasCam(spotID string) bool {
	if s == nil {
		return false
	}
	return len(s.bySpot[spotID]) > 0
}

// Count returns the total number of loaded cam entries.
func (s *CamStore) Count() int {
	if s == nil {
		return 0
	}
	return s.total
}

// SpotCount returns the number of distinct spots with at least one cam.
func (s *CamStore) SpotCount() int {
	if s == nil {
		return 0
	}
	return len(s.bySpot)
}
