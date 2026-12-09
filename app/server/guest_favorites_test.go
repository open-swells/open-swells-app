package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

// withGuestFixtures swaps in small station and spot stores for a test.
func withGuestFixtures(t *testing.T) {
	t.Helper()
	prevStations, prevSpots := stationStore, spotStore
	stationStore = &StationStore{byID: map[string]stationRecord{
		"46026": {BuoyLocation: BuoyLocation{StationID: "46026", Name: "San Francisco"}},
		"46221": {BuoyLocation: BuoyLocation{StationID: "46221", Name: "Santa Monica Bay"}},
	}}
	spots := []Spot{
		{ID: "ocean-beach", Name: "Ocean Beach", Region: "San Francisco, California", Lat: 37.76, Lon: -122.51},
		{ID: "steamer-lane", Name: "Steamer Lane", Region: "Santa Cruz, California", Lat: 36.95, Lon: -122.03},
	}
	byID := map[string]Spot{}
	for _, s := range spots {
		byID[s.ID] = s
	}
	spotStore = &SpotStore{spots: spots, byID: byID}
	t.Cleanup(func() { stationStore, spotStore = prevStations, prevSpots })
}

func TestGuestFavoriteIDsFiltersAndCaps(t *testing.T) {
	withGuestFixtures(t)

	buoys, spots := guestFavoriteIDs(
		[]string{"46026", " 46221", "46026", "nope", ""},
		[]string{"steamer-lane", "unknown-spot", "ocean-beach", "steamer-lane"},
	)
	if want := []string{"46026", "46221"}; !reflect.DeepEqual(buoys, want) {
		t.Errorf("buoys = %v, want %v", buoys, want)
	}
	if want := []string{"steamer-lane", "ocean-beach"}; !reflect.DeepEqual(spots, want) {
		t.Errorf("spots = %v, want %v", spots, want)
	}

	// Buoys count against the shared limit before spots.
	many := make([]string, 0, maxFavoritesPerUser+5)
	byID := map[string]stationRecord{}
	for i := 0; i < maxFavoritesPerUser+5; i++ {
		id := fmt.Sprintf("B%03d", i)
		many = append(many, id)
		byID[id] = stationRecord{BuoyLocation: BuoyLocation{StationID: id}}
	}
	stationStore = &StationStore{byID: byID}
	buoys, spots = guestFavoriteIDs(many, []string{"ocean-beach"})
	if len(buoys) != maxFavoritesPerUser || len(spots) != 0 {
		t.Errorf("capped lists = %d buoys, %d spots; want %d, 0", len(buoys), len(spots), maxFavoritesPerUser)
	}
}

func TestGuestSummaryRendersSpotsWithoutAuth(t *testing.T) {
	gin.SetMode(gin.TestMode)
	withGuestFixtures(t)
	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))
	r := gin.New()
	r.GET("/forecast-summary/guest", guestSummaryHandler(tmpl, NewCache(time.Hour), t.TempDir()))

	resp := httptest.NewRecorder()
	r.ServeHTTP(resp, httptest.NewRequest(http.MethodGet, "/forecast-summary/guest?spots=steamer-lane,not-a-spot&detailed=1", nil))
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
	}
	body := resp.Body.String()
	if !strings.Contains(body, "Steamer Lane") {
		t.Error("summary is missing the saved spot")
	}
	if strings.Contains(body, "not-a-spot") {
		t.Error("summary rendered an unknown spot ID")
	}
	if got := resp.Header().Get("Cache-Control"); !strings.Contains(got, "private") {
		t.Errorf("Cache-Control = %q, want private", got)
	}

	resp = httptest.NewRecorder()
	r.ServeHTTP(resp, httptest.NewRequest(http.MethodGet, "/forecast-summary/guest", nil))
	if resp.Code != http.StatusOK || !strings.Contains(resp.Body.String(), "No favorites yet") {
		t.Errorf("empty guest summary = %d %q", resp.Code, resp.Body.String())
	}

	resp = httptest.NewRecorder()
	r.ServeHTTP(resp, httptest.NewRequest(http.MethodGet, "/forecast-summary/guest?spots="+strings.Repeat("a", maxGuestIDsParam+1), nil))
	if resp.Code != http.StatusRequestURITooLong {
		t.Errorf("oversized list status = %d, want %d", resp.Code, http.StatusRequestURITooLong)
	}
}

func TestMergeFavoritesHandler(t *testing.T) {
	gin.SetMode(gin.TestMode)
	withGuestFixtures(t)
	db := openDatabase(filepath.Join(t.TempDir(), "favorites.db"))
	t.Cleanup(func() { db.Close() })
	if err := insertUserSpot(db, "user-1", "ocean-beach"); err != nil {
		t.Fatal(err)
	}

	r := gin.New()
	r.POST("/api/favorites", func(c *gin.Context) { c.Set("uid", "user-1") }, mergeFavoritesHandler(db))

	body := `{"buoys":["46221","bogus"],"spots":["ocean-beach","steamer-lane"]}`
	resp := httptest.NewRecorder()
	r.ServeHTTP(resp, httptest.NewRequest(http.MethodPost, "/api/favorites", strings.NewReader(body)))
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", resp.Code, resp.Body.String())
	}
	var got struct{ Buoys, Spots []string }
	if err := json.Unmarshal(resp.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if want := []string{"46221"}; !reflect.DeepEqual(got.Buoys, want) {
		t.Errorf("buoys = %v, want %v", got.Buoys, want)
	}
	if len(got.Spots) != 2 || got.Spots[0] != "ocean-beach" {
		t.Errorf("spots = %v, want the existing spot kept first plus steamer-lane", got.Spots)
	}

	resp = httptest.NewRecorder()
	r.ServeHTTP(resp, httptest.NewRequest(http.MethodPost, "/api/favorites", strings.NewReader("not json")))
	if resp.Code != http.StatusBadRequest {
		t.Errorf("bad body status = %d, want 400", resp.Code)
	}
}

func TestMergeUserFavoritesStopsAtLimit(t *testing.T) {
	db := openDatabase(filepath.Join(t.TempDir(), "favorites.db"))
	t.Cleanup(func() { db.Close() })
	ids := make([]string, maxFavoritesPerUser+3)
	for i := range ids {
		ids[i] = fmt.Sprintf("S%03d", i)
	}
	if err := mergeUserFavorites(db, "user-1", nil, ids); err != nil {
		t.Fatalf("merge past the limit returned %v, want nil", err)
	}
	spots, err := getSpotsForUser(db, "user-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(spots) != maxFavoritesPerUser {
		t.Errorf("saved %d spots, want %d", len(spots), maxFavoritesPerUser)
	}
}
