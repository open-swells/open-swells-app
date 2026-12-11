package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestCamStoreLoadsRepoCamsAndMatchesSpots(t *testing.T) {
	spots, err := NewSpotStore(filepath.Join("..", "data", "spots.json"))
	if err != nil {
		t.Fatalf("NewSpotStore: %v", err)
	}
	cams, err := NewCamStore(filepath.Join("..", "data", "cams.json"))
	if err != nil {
		t.Fatalf("NewCamStore: %v", err)
	}
	if cams.Count() == 0 {
		t.Fatalf("expected non-empty cams.json")
	}
	for spotID, list := range cams.bySpot {
		if _, ok := spots.Get(spotID); !ok {
			t.Errorf("cams.json references unknown spot_id %q", spotID)
		}
		for _, c := range list {
			if c.EmbedURL == "" && c.StreamURL == "" {
				t.Errorf("cam %q for spot %q has no embed_url or stream_url", c.Label, spotID)
			}
		}
	}
}

func TestCamStoreMissingFileReturnsEmpty(t *testing.T) {
	cams, err := NewCamStore(filepath.Join(t.TempDir(), "does-not-exist.json"))
	if err != nil {
		t.Fatalf("expected nil error for missing cams file, got %v", err)
	}
	if cams.Count() != 0 || cams.HasCam("pipeline") {
		t.Fatalf("expected empty store, got count=%d", cams.Count())
	}
}

func TestNormalizeCamValidation(t *testing.T) {
	// Valid YouTube by video_id
	yt, ok := normalizeCam(SpotCam{
		SpotID:  "pipeline",
		Label:   "Pipeline Cam",
		Type:    "youtube",
		VideoID: "Fp7l8XASb9Y",
	})
	if !ok {
		t.Fatalf("expected valid youtube cam")
	}
	if !strings.HasPrefix(yt.EmbedURL, "https://www.youtube-nocookie.com/embed/Fp7l8XASb9Y") {
		t.Errorf("unexpected youtube embed url: %q", yt.EmbedURL)
	}
	if yt.ThumbnailURL != "https://i.ytimg.com/vi/Fp7l8XASb9Y/hqdefault.jpg" {
		t.Errorf("unexpected thumbnail url: %q", yt.ThumbnailURL)
	}

	// Valid YouTube by channel_id only
	ytCh, ok := normalizeCam(SpotCam{
		SpotID:    "pipeline",
		Label:     "Channel Live",
		Type:      "youtube",
		ChannelID: "UCJRuk-FJ6dzX0MOpnd0UDCg",
	})
	if !ok || !strings.Contains(ytCh.EmbedURL, "live_stream?channel=UCJRuk-FJ6dzX0MOpnd0UDCg") {
		t.Fatalf("expected valid channel-only youtube cam, got ok=%v url=%q", ok, ytCh.EmbedURL)
	}

	// Valid HLS
	hls, ok := normalizeCam(SpotCam{
		SpotID:    "pipeline",
		Label:     "Public HLS",
		Type:      "hls",
		StreamURL: "https://example.org/live/surf.m3u8",
	})
	if !ok || hls.Network != "hls" {
		t.Fatalf("expected valid hls cam, got ok=%v net=%q", ok, hls.Network)
	}

	// Valid NOAA/WebCOOS image snapshot
	img, ok := normalizeCam(SpotCam{
		SpotID:    "pipeline",
		Label:     "WebCOOS Cam",
		Type:      "image",
		StreamURL: "https://app.webcoos.org/cam/latest.jpg",
	})
	if !ok || img.ThumbnailURL != img.StreamURL {
		t.Fatalf("expected valid image cam, got ok=%v thumb=%q", ok, img.ThumbnailURL)
	}

	// Reject unsafe/invalid inputs
	badCases := []SpotCam{
		{SpotID: "pipeline", Label: "Bad YT ID", Type: "youtube", VideoID: "short"},
		{SpotID: "pipeline", Label: "HTTP HLS", Type: "hls", StreamURL: "http://example.org/stream.m3u8"},
		{SpotID: "pipeline", Label: "JS Iframe", Type: "iframe", EmbedURL: "javascript:alert(1)"},
		{SpotID: "pipeline", Label: "Unknown Type", Type: "rtsp", StreamURL: "https://example.org/a"},
		{SpotID: "", Label: "No Spot", Type: "hls", StreamURL: "https://example.org/a.m3u8"},
	}
	for _, bc := range badCases {
		if _, ok := normalizeCam(bc); ok {
			t.Errorf("expected rejection for %+v", bc)
		}
	}
}

func TestSpotCamsHandlerAndDetailIncludeCams(t *testing.T) {
	gin.SetMode(gin.TestMode)
	prevSpots := spotStore
	prevCams := camStore
	spotStore = &SpotStore{
		spots: []Spot{{ID: "pipeline", Name: "Pipeline", Region: "USA, Hawaii, Oahu", Lat: 21.668, Lon: -158.051}},
		byID:  map[string]Spot{"pipeline": {ID: "pipeline", Name: "Pipeline", Region: "USA, Hawaii, Oahu", Lat: 21.668, Lon: -158.051}},
	}
	norm, _ := normalizeCam(SpotCam{SpotID: "pipeline", Label: "Pipeline Cam", Type: "youtube", VideoID: "Fp7l8XASb9Y", Credit: "Explore.org"})
	camStore = &CamStore{
		bySpot: map[string][]SpotCam{"pipeline": {norm}},
		total:  1,
	}
	t.Cleanup(func() {
		spotStore = prevSpots
		camStore = prevCams
	})

	r := gin.New()
	r.GET("/api/spots/:slug/cams", spotCamsHandler())
	r.GET("/api/detail/spot/:slug", spotDetailHandler(t.TempDir(), NewSurfZoneStore(nil, nil), "https://openswells.com"))

	// /api/spots/:slug/cams
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/spots/pipeline/cams", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("cams endpoint status = %d, want 200", w.Code)
	}
	var camsPayload struct {
		SpotID string    `json:"spotId"`
		Cams   []SpotCam `json:"cams"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &camsPayload); err != nil {
		t.Fatalf("unmarshal cams payload: %v", err)
	}
	if camsPayload.SpotID != "pipeline" || len(camsPayload.Cams) != 1 {
		t.Fatalf("unexpected cams payload: %+v", camsPayload)
	}

	// /api/detail/spot/:slug
	w2 := httptest.NewRecorder()
	r.ServeHTTP(w2, httptest.NewRequest(http.MethodGet, "/api/detail/spot/pipeline", nil))
	if w2.Code != http.StatusOK {
		t.Fatalf("detail endpoint status = %d, want 200", w2.Code)
	}
	var detail SpotDetailResponse
	if err := json.Unmarshal(w2.Body.Bytes(), &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if !detail.HasCams || len(detail.Cams) != 1 || detail.Cams[0].VideoID != "Fp7l8XASb9Y" {
		t.Fatalf("expected cams in spot detail, got hasCams=%v cams=%+v", detail.HasCams, detail.Cams)
	}
}

func TestForSpotWithNearbyResolvesElPortoToManhattanBeach(t *testing.T) {
	spots, err := NewSpotStore(filepath.Join("..", "data", "spots.json"))
	if err != nil {
		t.Fatalf("NewSpotStore: %v", err)
	}
	cams, err := NewCamStore(filepath.Join("..", "data", "cams.json"))
	if err != nil {
		t.Fatalf("NewCamStore: %v", err)
	}

	elPorto, ok := spots.Get("el-porto")
	if !ok {
		t.Fatalf("expected el-porto in spots.json")
	}
	got := cams.ForSpotWithNearby(elPorto, spots, defaultNearbyCamMiles)
	if len(got) == 0 {
		t.Fatalf("expected nearby cam for el-porto")
	}
	if !got[0].Nearby {
		t.Errorf("expected Nearby=true for el-porto cam")
	}
	if got[0].FromSpotID != "manhattan-beach-pier" || got[0].FromSpotName != "Manhattan Beach Pier" {
		t.Errorf("unexpected source spot: id=%q name=%q", got[0].FromSpotID, got[0].FromSpotName)
	}
	if got[0].DistanceMi < 1.0 || got[0].DistanceMi > 2.5 {
		t.Errorf("unexpected distance for el-porto -> manhattan-beach-pier: %v mi", got[0].DistanceMi)
	}

	// Direct cam should not be marked nearby.
	mb, _ := spots.Get("manhattan-beach-pier")
	direct := cams.ForSpotWithNearby(mb, spots, defaultNearbyCamMiles)
	if len(direct) == 0 || direct[0].Nearby {
		t.Errorf("expected direct non-nearby cam for manhattan-beach-pier, got %+v", direct)
	}

	// Far away spot should not get a nearby cam.
	far := Spot{ID: "remote-atoll", Name: "Remote Atoll", Lat: 0, Lon: -150}
	if none := cams.ForSpotWithNearby(far, spots, defaultNearbyCamMiles); len(none) != 0 {
		t.Errorf("expected no nearby cam for remote spot, got %+v", none)
	}
}
