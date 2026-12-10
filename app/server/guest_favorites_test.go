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

func TestGuestSummaryRespectsCustomOrder(t *testing.T) {
	gin.SetMode(gin.TestMode)
	withGuestFixtures(t)
	tmpl := loadTemplates(filepath.Join("..", "web", "templates"))
	r := gin.New()
	r.GET("/forecast-summary/guest", guestSummaryHandler(tmpl, NewCache(time.Hour), t.TempDir()))

	resp := httptest.NewRecorder()
	url := "/forecast-summary/guest?spots=ocean-beach,steamer-lane&order=spot:steamer-lane,spot:ocean-beach&detailed=1"
	r.ServeHTTP(resp, httptest.NewRequest(http.MethodGet, url, nil))
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", resp.Code, resp.Body.String())
	}
	body := resp.Body.String()
	idxSteamer := strings.Index(body, `data-favorite-id="steamer-lane"`)
	idxOcean := strings.Index(body, `data-favorite-id="ocean-beach"`)
	if idxSteamer == -1 || idxOcean == -1 {
		t.Fatalf("missing data-favorite-id attributes in summary: steamer=%d ocean=%d", idxSteamer, idxOcean)
	}
	if idxSteamer >= idxOcean {
		t.Errorf("expected steamer-lane before ocean-beach, got indices %d and %d", idxSteamer, idxOcean)
	}

	resp = httptest.NewRecorder()
	r.ServeHTTP(resp, httptest.NewRequest(http.MethodGet, "/forecast-summary/guest?order="+strings.Repeat("a", maxGuestIDsParam*2+1), nil))
	if resp.Code != http.StatusRequestURITooLong {
		t.Errorf("oversized order status = %d, want %d", resp.Code, http.StatusRequestURITooLong)
	}
}

func TestReorderFavoritesHandlerAndAppend(t *testing.T) {
	gin.SetMode(gin.TestMode)
	withGuestFixtures(t)
	db := openDatabase(filepath.Join(t.TempDir(), "favorites.db"))
	t.Cleanup(func() { db.Close() })

	if err := insertUserBuoy(db, "user-1", "46026"); err != nil {
		t.Fatal(err)
	}
	if err := insertUserBuoy(db, "user-1", "46221"); err != nil {
		t.Fatal(err)
	}
	if err := insertUserSpot(db, "user-1", "ocean-beach"); err != nil {
		t.Fatal(err)
	}
	if err := insertUserSpot(db, "user-1", "steamer-lane"); err != nil {
		t.Fatal(err)
	}

	r := gin.New()
	r.PUT("/api/favorites/order", func(c *gin.Context) { c.Set("uid", "user-1") }, reorderFavoritesHandler(db))

	// Interleave spots and buoys, include duplicates and unowned/invalid entries,
	// and omit one owned buoy (46026) to verify partial payloads preserve omitted items.
	body := `{"order":["spot:steamer-lane","buoy:99999","buoy:46221","spot:steamer-lane","bad","spot:ocean-beach"]}`
	resp := httptest.NewRecorder()
	r.ServeHTTP(resp, httptest.NewRequest(http.MethodPut, "/api/favorites/order", strings.NewReader(body)))
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", resp.Code, resp.Body.String())
	}

	var got struct {
		Buoys []string `json:"buoys"`
		Spots []string `json:"spots"`
		Order []string `json:"order"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	wantOrder := []string{"spot:steamer-lane", "buoy:46221", "spot:ocean-beach", "buoy:46026"}
	if !reflect.DeepEqual(got.Order, wantOrder) {
		t.Errorf("order = %v, want %v", got.Order, wantOrder)
	}
	if want := []string{"46221", "46026"}; !reflect.DeepEqual(got.Buoys, want) {
		t.Errorf("buoys = %v, want %v", got.Buoys, want)
	}
	if want := []string{"steamer-lane", "ocean-beach"}; !reflect.DeepEqual(got.Spots, want) {
		t.Errorf("spots = %v, want %v", got.Spots, want)
	}

	// Reject empty/null order payloads so they cannot flip a default account into custom order.
	resp = httptest.NewRecorder()
	r.ServeHTTP(resp, httptest.NewRequest(http.MethodPut, "/api/favorites/order", strings.NewReader(`{"order":[]}`)))
	if resp.Code != http.StatusBadRequest {
		t.Errorf("empty order status = %d, want 400", resp.Code)
	}

	// Adding a new favorite after custom ordering appends at the end.
	if err := insertUserSpot(db, "user-1", "new-spot"); err != nil {
		t.Fatal(err)
	}
	_, _, afterAdd, err := getFavoritesForUser(db, "user-1")
	if err != nil {
		t.Fatal(err)
	}
	wantAfterAdd := append(append([]string{}, wantOrder...), "spot:new-spot")
	if !reflect.DeepEqual(afterAdd, wantAfterAdd) {
		t.Errorf("order after add = %v, want %v", afterAdd, wantAfterAdd)
	}
}

func TestMergeFavoritesOrderingEdgeCases(t *testing.T) {
	gin.SetMode(gin.TestMode)
	withGuestFixtures(t)

	newServer := func(t *testing.T, uid string) (*gin.Engine, *httptest.ResponseRecorder, func(string) []string, func() []string) {
		t.Helper()
		db := openDatabase(filepath.Join(t.TempDir(), "favorites.db"))
		t.Cleanup(func() { db.Close() })
		r := gin.New()
		r.POST("/api/favorites", func(c *gin.Context) { c.Set("uid", uid) }, mergeFavoritesHandler(db))
		r.PUT("/api/favorites/order", func(c *gin.Context) { c.Set("uid", uid) }, reorderFavoritesHandler(db))
		post := func(body string) []string {
			w := httptest.NewRecorder()
			r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/favorites", strings.NewReader(body)))
			if w.Code != http.StatusOK {
				t.Fatalf("POST /api/favorites status = %d: %s", w.Code, w.Body.String())
			}
			var resp struct {
				Order []string `json:"order"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			return resp.Order
		}
		getOrder := func() []string {
			_, _, order, err := getFavoritesForUser(db, uid)
			if err != nil {
				t.Fatal(err)
			}
			return order
		}
		return r, httptest.NewRecorder(), post, getOrder
	}

	t.Run("empty account adopts guest custom order", func(t *testing.T) {
		_, _, post, _ := newServer(t, "u1")
		got := post(`{"buoys":["46026","46221"],"spots":["ocean-beach","steamer-lane"],"order":["spot:steamer-lane","buoy:46221","spot:ocean-beach","buoy:46026"],"customOrder":true}`)
		want := []string{"spot:steamer-lane", "buoy:46221", "spot:ocean-beach", "buoy:46026"}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("got %v, want %v", got, want)
		}
	})

	t.Run("account without custom order adopts guest custom order and preserves account-only items", func(t *testing.T) {
		db := openDatabase(filepath.Join(t.TempDir(), "favorites.db"))
		t.Cleanup(func() { db.Close() })
		// Existing account has default order (position IS NULL): buoy 46026, spot ocean-beach
		if err := insertUserBuoy(db, "u2", "46026"); err != nil {
			t.Fatal(err)
		}
		if err := insertUserSpot(db, "u2", "ocean-beach"); err != nil {
			t.Fatal(err)
		}
		r := gin.New()
		r.POST("/api/favorites", func(c *gin.Context) { c.Set("uid", "u2") }, mergeFavoritesHandler(db))

		// Guest explicitly reordered steamer-lane above 46026
		body := `{"buoys":["46026"],"spots":["steamer-lane"],"order":["spot:steamer-lane","buoy:46026"],"customOrder":true}`
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/favorites", strings.NewReader(body)))
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		var resp struct {
			Order []string `json:"order"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		want := []string{"spot:steamer-lane", "buoy:46026", "spot:ocean-beach"}
		if !reflect.DeepEqual(resp.Order, want) {
			t.Errorf("got %v, want %v", resp.Order, want)
		}
	})

	t.Run("account with custom order is not clobbered by conflicting guest custom order", func(t *testing.T) {
		db := openDatabase(filepath.Join(t.TempDir(), "favorites.db"))
		t.Cleanup(func() { db.Close() })
		if err := insertUserBuoy(db, "u3", "46026"); err != nil {
			t.Fatal(err)
		}
		if err := insertUserSpot(db, "u3", "ocean-beach"); err != nil {
			t.Fatal(err)
		}
		// Account explicitly sets ocean-beach before 46026
		if _, _, _, err := reorderUserFavorites(db, "u3", []string{"spot:ocean-beach", "buoy:46026"}); err != nil {
			t.Fatal(err)
		}

		r := gin.New()
		r.POST("/api/favorites", func(c *gin.Context) { c.Set("uid", "u3") }, mergeFavoritesHandler(db))

		// Guest has conflicting order (46026 before ocean-beach) plus two new items in custom order
		body := `{"buoys":["46026","46221"],"spots":["ocean-beach","steamer-lane"],"order":["buoy:46026","spot:steamer-lane","spot:ocean-beach","buoy:46221"],"customOrder":true}`
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/favorites", strings.NewReader(body)))
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		var resp struct {
			Order []string `json:"order"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		// Account order wins for existing items; new guest items appended in guest custom order
		want := []string{"spot:ocean-beach", "buoy:46026", "spot:steamer-lane", "buoy:46221"}
		if !reflect.DeepEqual(resp.Order, want) {
			t.Errorf("got %v, want %v", resp.Order, want)
		}
	})

	t.Run("account with custom order is not clobbered by non-custom guest favorites", func(t *testing.T) {
		db := openDatabase(filepath.Join(t.TempDir(), "favorites.db"))
		t.Cleanup(func() { db.Close() })
		if err := insertUserBuoy(db, "u4", "46026"); err != nil {
			t.Fatal(err)
		}
		if err := insertUserSpot(db, "u4", "ocean-beach"); err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := reorderUserFavorites(db, "u4", []string{"spot:ocean-beach", "buoy:46026"}); err != nil {
			t.Fatal(err)
		}

		r := gin.New()
		r.POST("/api/favorites", func(c *gin.Context) { c.Set("uid", "u4") }, mergeFavoritesHandler(db))

		body := `{"buoys":["46026","46221"],"spots":["steamer-lane"],"customOrder":false}`
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/favorites", strings.NewReader(body)))
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		var resp struct {
			Order []string `json:"order"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		want := []string{"spot:ocean-beach", "buoy:46026", "buoy:46221", "spot:steamer-lane"}
		if !reflect.DeepEqual(resp.Order, want) {
			t.Errorf("got %v, want %v", resp.Order, want)
		}
	})

	t.Run("limit cap during merge prioritizes guest custom order", func(t *testing.T) {
		db := openDatabase(filepath.Join(t.TempDir(), "favorites.db"))
		t.Cleanup(func() { db.Close() })
		for i := 0; i < maxFavoritesPerUser-1; i++ {
			if err := insertUserBuoy(db, "u5", fmt.Sprintf("B%03d", i)); err != nil {
				t.Fatal(err)
			}
		}
		// Only 1 slot remains; guest puts spot:steamer-lane ahead of buoy:46221.
		items := []favoriteKey{
			{Kind: "spot", ID: "steamer-lane"},
			{Kind: "buoy", ID: "46221"},
		}
		overflow, err := mergeUserFavoritesOrdered(db, "u5", items, true)
		if err != nil {
			t.Fatal(err)
		}
		if want := []favoriteKey{{Kind: "buoy", ID: "46221"}}; !reflect.DeepEqual(overflow, want) {
			t.Errorf("overflow = %v, want %v", overflow, want)
		}
		_, spots, order, err := getFavoritesForUser(db, "u5")
		if err != nil {
			t.Fatal(err)
		}
		if len(order) != maxFavoritesPerUser {
			t.Fatalf("len(order) = %d, want %d", len(order), maxFavoritesPerUser)
		}
		if !reflect.DeepEqual(spots, []string{"steamer-lane"}) {
			t.Errorf("spots = %v, want [steamer-lane] (highest priority guest item)", spots)
		}
		if order[0] != "spot:steamer-lane" {
			t.Errorf("order[0] = %q, want spot:steamer-lane", order[0])
		}
	})
}
