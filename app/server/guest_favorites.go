package main

import (
	"database/sql"
	"errors"
	"html/template"
	"log"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
)

// Signed-out visitors keep their favorites in localStorage. These handlers
// give them the same Favorites outlook as an account (from IDs they send),
// and fold their saved locations into the account when they sign in.

// maxGuestIDsParam bounds a comma-separated ID list before it is split.
const maxGuestIDsParam = 4 << 10

// guestFavoriteIDs keeps the known buoy and spot IDs, in order, without
// duplicates, and caps the total at maxFavoritesPerUser (buoys first, as the
// account summary does). Unknown IDs are dropped, so a stale or tampered
// list can only ask for work on real locations.
func guestFavoriteIDs(buoys, spots []string) ([]string, []string) {
	keep := func(ids []string, known func(string) bool, limit int) []string {
		out := []string{}
		seen := map[string]bool{}
		for _, id := range ids {
			id = strings.TrimSpace(id)
			if len(out) >= limit {
				break
			}
			if id == "" || len(id) > 128 || seen[id] || !known(id) {
				continue
			}
			seen[id] = true
			out = append(out, id)
		}
		return out
	}
	knownBuoy := func(id string) bool { return stationStore != nil && stationStore.Has(id) }
	knownSpot := func(id string) bool { _, ok := spotStore.Get(id); return ok }
	b := keep(buoys, knownBuoy, maxFavoritesPerUser)
	s := keep(spots, knownSpot, maxFavoritesPerUser-len(b))
	return b, s
}

// splitIDs splits a comma-separated query value.
func splitIDs(raw string) []string {
	if raw == "" {
		return nil
	}
	return strings.Split(raw, ",")
}

// guestSummaryHandler serves GET /forecast-summary/guest?buoys=..&spots=..:
// the Favorites outlook for IDs a signed-out visitor keeps on their device.
// It is public, so the caller adds the same per-IP and concurrency limits
// as the account summary.
func guestSummaryHandler(tmpl *template.Template, cache *Cache, forecastDir string) gin.HandlerFunc {
	return func(c *gin.Context) {
		rawBuoys, rawSpots := c.Query("buoys"), c.Query("spots")
		if len(rawBuoys) > maxGuestIDsParam || len(rawSpots) > maxGuestIDsParam {
			c.JSON(http.StatusRequestURITooLong, gin.H{"error": "Too many favorites"})
			return
		}
		buoys, spots := guestFavoriteIDs(splitIDs(rawBuoys), splitIDs(rawSpots))
		c.Header("Content-Type", "text/html; charset=utf-8")
		// The response depends only on the URL; let the service worker,
		// not shared caches, hold on to it.
		c.Header("Cache-Control", "private, no-cache")
		renderFavoritesSummary(c.Writer, tmpl, cache, buoys, spots, forecastDir, c.Query("model"), c.Query("detailed") == "1", viewerLocation(c.Query("tz")))
	}
}

// mergeUserFavorites adds guest favorites to an account, skipping ones it
// already has and stopping quietly at the per-user limit.
func mergeUserFavorites(db *sql.DB, uid string, buoys, spots []string) error {
	for _, id := range buoys {
		if err := insertUserBuoy(db, uid, id); err != nil {
			if errors.Is(err, errFavoriteLimit) {
				return nil
			}
			return err
		}
	}
	for _, id := range spots {
		if err := insertUserSpot(db, uid, id); err != nil {
			if errors.Is(err, errFavoriteLimit) {
				return nil
			}
			return err
		}
	}
	return nil
}

// mergeFavoritesHandler serves POST /api/favorites with a JSON body of
// {"buoys": [...], "spots": [...]}: the signed-out favorites to fold into
// the signed-in account. It responds with the account's merged lists.
func mergeFavoritesHandler(db *sql.DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
		var req struct {
			Buoys []string `json:"buoys"`
			Spots []string `json:"spots"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				c.JSON(http.StatusRequestEntityTooLarge, gin.H{"error": "Request body too large"})
				return
			}
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request"})
			return
		}
		uid := c.GetString("uid")
		buoyIDs, spotIDs := guestFavoriteIDs(req.Buoys, req.Spots)
		if err := mergeUserFavorites(db, uid, buoyIDs, spotIDs); err != nil {
			log.Printf("Failed to merge favorites: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to save favorites"})
			return
		}
		buoys, err := getBuoysForUser(db, uid)
		if err != nil {
			log.Printf("Failed to get user buoys: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to get user buoys"})
			return
		}
		spots, err := getSpotsForUser(db, uid)
		if err != nil {
			log.Printf("Failed to get user spots: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to get user spots"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"buoys": buoys, "spots": spots})
	}
}
