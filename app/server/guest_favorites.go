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
// fold their saved locations (and custom order) into the account when they
// sign in, and let signed-in users persist a custom order.

// maxGuestIDsParam bounds a comma-separated ID list before it is split.
const maxGuestIDsParam = 4 << 10

// favoriteKey uniquely identifies a saved buoy or surf spot in a unified order.
type favoriteKey struct {
	Kind string // "buoy" or "spot"
	ID   string
}

func (k favoriteKey) String() string {
	return k.Kind + ":" + k.ID
}

func parseFavoriteKey(raw string) (favoriteKey, bool) {
	raw = strings.TrimSpace(raw)
	kind, id, ok := strings.Cut(raw, ":")
	if !ok || id == "" || len(id) > 128 {
		return favoriteKey{}, false
	}
	if kind != "buoy" && kind != "spot" {
		return favoriteKey{}, false
	}
	return favoriteKey{Kind: kind, ID: id}, true
}

// guestFavoriteIDs keeps the known buoy and spot IDs, in order, without
// duplicates, and caps the total at maxFavoritesPerUser (buoys first, as the
// account summary does). Unknown IDs are dropped, so a stale or tampered
// list can only ask for work on real locations.
func guestFavoriteIDs(buoys, spots []string) ([]string, []string) {
	b, s, _ := guestFavoriteItems(buoys, spots, nil)
	return b, s
}

// guestFavoriteItems validates buoy and spot IDs against the server's stores,
// builds a deduplicated unified order respecting the optional order slice,
// and caps the total at maxFavoritesPerUser. When order is provided, the cap
// prioritizes items in that order so a user's top-ranked locations survive.
func guestFavoriteItems(buoys, spots, order []string) ([]string, []string, []favoriteKey) {
	knownBuoy := func(id string) bool { return stationStore != nil && stationStore.Has(id) }
	knownSpot := func(id string) bool { _, ok := spotStore.Get(id); return ok }

	cleanKnown := func(ids []string, known func(string) bool) ([]string, map[string]bool) {
		out := []string{}
		seen := map[string]bool{}
		for _, id := range ids {
			id = strings.TrimSpace(id)
			if id == "" || len(id) > 128 || seen[id] || !known(id) {
				continue
			}
			seen[id] = true
			out = append(out, id)
		}
		return out, seen
	}

	cleanBuoys, buoySet := cleanKnown(buoys, knownBuoy)
	cleanSpots, spotSet := cleanKnown(spots, knownSpot)

	ordered := make([]favoriteKey, 0, min(len(cleanBuoys)+len(cleanSpots), maxFavoritesPerUser))
	seen := make(map[favoriteKey]bool)

	add := func(k favoriteKey) {
		if len(ordered) >= maxFavoritesPerUser || seen[k] {
			return
		}
		seen[k] = true
		ordered = append(ordered, k)
	}

	for _, raw := range order {
		k, ok := parseFavoriteKey(raw)
		if !ok {
			continue
		}
		if k.Kind == "buoy" && buoySet[k.ID] {
			add(k)
		} else if k.Kind == "spot" && spotSet[k.ID] {
			add(k)
		}
	}
	for _, id := range cleanBuoys {
		add(favoriteKey{Kind: "buoy", ID: id})
	}
	for _, id := range cleanSpots {
		add(favoriteKey{Kind: "spot", ID: id})
	}

	outBuoys := []string{}
	outSpots := []string{}
	for _, k := range ordered {
		if k.Kind == "buoy" {
			outBuoys = append(outBuoys, k.ID)
		} else {
			outSpots = append(outSpots, k.ID)
		}
	}
	return outBuoys, outSpots, ordered
}

// splitIDs splits a comma-separated query value.
func splitIDs(raw string) []string {
	if raw == "" {
		return nil
	}
	return strings.Split(raw, ",")
}

type userFavoriteRow struct {
	Key         favoriteKey
	HasPosition bool
	Position    int64
}

type favoriteQuerier interface {
	Query(query string, args ...any) (*sql.Rows, error)
}

func queryOrderedFavoriteRows(q favoriteQuerier, uid string) ([]userFavoriteRow, error) {
	rows, err := q.Query(`
		SELECT kind, id, position, created_at FROM (
			SELECT 'buoy' AS kind, station_id AS id, position, created_at
			FROM user_buoys WHERE uid = ?
			UNION ALL
			SELECT 'spot' AS kind, spot_id AS id, position, created_at
			FROM user_spots WHERE uid = ?
		)
		ORDER BY
			CASE WHEN position IS NULL THEN 1 ELSE 0 END,
			position ASC,
			CASE WHEN kind = 'buoy' THEN 0 ELSE 1 END,
			created_at ASC,
			id ASC`, uid, uid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []userFavoriteRow
	for rows.Next() {
		var kind, id, createdAt string
		var pos sql.NullInt64
		if err := rows.Scan(&kind, &id, &pos, &createdAt); err != nil {
			return nil, err
		}
		out = append(out, userFavoriteRow{
			Key:         favoriteKey{Kind: kind, ID: id},
			HasPosition: pos.Valid,
			Position:    pos.Int64,
		})
	}
	return out, rows.Err()
}

func getFavoriteKeysForUser(db *sql.DB, uid string) ([]string, []string, []favoriteKey, error) {
	rows, err := queryOrderedFavoriteRows(db, uid)
	if err != nil {
		return nil, nil, nil, err
	}
	buoys := []string{}
	spots := []string{}
	order := make([]favoriteKey, 0, len(rows))
	for _, r := range rows {
		order = append(order, r.Key)
		if r.Key.Kind == "buoy" {
			buoys = append(buoys, r.Key.ID)
		} else {
			spots = append(spots, r.Key.ID)
		}
	}
	return buoys, spots, order, nil
}

func getFavoritesForUser(db *sql.DB, uid string) ([]string, []string, []string, error) {
	buoys, spots, keys, err := getFavoriteKeysForUser(db, uid)
	if err != nil {
		return nil, nil, nil, err
	}
	order := make([]string, len(keys))
	for i, k := range keys {
		order[i] = k.String()
	}
	return buoys, spots, order, nil
}

func updateFavoritePosition(tx *sql.Tx, uid string, k favoriteKey, pos int64) error {
	if k.Kind == "buoy" {
		_, err := tx.Exec(`UPDATE user_buoys SET position = ? WHERE uid = ? AND station_id = ?`, pos, uid, k.ID)
		return err
	}
	_, err := tx.Exec(`UPDATE user_spots SET position = ? WHERE uid = ? AND spot_id = ?`, pos, uid, k.ID)
	return err
}

// reorderUserFavorites updates the persisted display order for a signed-in
// user's saved buoys and beaches. Unknown or unowned IDs are ignored, and any
// owned favorites omitted from requestedOrder (for example, added concurrently
// in another tab) are kept at the end in their previous order.
func reorderUserFavorites(db *sql.DB, uid string, requestedOrder []string) ([]string, []string, []string, error) {
	favoriteMu.Lock()
	defer favoriteMu.Unlock()

	tx, err := db.Begin()
	if err != nil {
		return nil, nil, nil, err
	}
	defer tx.Rollback()

	existing, err := queryOrderedFavoriteRows(tx, uid)
	if err != nil {
		return nil, nil, nil, err
	}
	owned := make(map[favoriteKey]bool, len(existing))
	for _, r := range existing {
		owned[r.Key] = true
	}

	finalOrder := make([]favoriteKey, 0, len(existing))
	seen := make(map[favoriteKey]bool, len(existing))
	matched := 0
	for _, raw := range requestedOrder {
		k, ok := parseFavoriteKey(raw)
		if !ok || !owned[k] || seen[k] {
			continue
		}
		seen[k] = true
		matched++
		finalOrder = append(finalOrder, k)
	}
	for _, r := range existing {
		if !seen[r.Key] {
			seen[r.Key] = true
			finalOrder = append(finalOrder, r.Key)
		}
	}

	// Only persist positions when at least one valid owned key was supplied,
	// so an invalid or empty payload never flips a default-ordered account
	// into custom-ordered state.
	if matched > 0 {
		for i, k := range finalOrder {
			if err := updateFavoritePosition(tx, uid, k, int64(i)); err != nil {
				return nil, nil, nil, err
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, nil, nil, err
	}

	buoys := []string{}
	spots := []string{}
	order := make([]string, len(finalOrder))
	for i, k := range finalOrder {
		order[i] = k.String()
		if k.Kind == "buoy" {
			buoys = append(buoys, k.ID)
		} else {
			spots = append(spots, k.ID)
		}
	}
	return buoys, spots, order, nil
}

// guestSummaryHandler serves GET /forecast-summary/guest?buoys=..&spots=..&order=..:
// the Favorites outlook for IDs a signed-out visitor keeps on their device.
// It is public, so the caller adds the same per-IP and concurrency limits
// as the account summary.
func guestSummaryHandler(tmpl *template.Template, cache *Cache, forecastDir string) gin.HandlerFunc {
	return func(c *gin.Context) {
		rawBuoys, rawSpots, rawOrder := c.Query("buoys"), c.Query("spots"), c.Query("order")
		if len(rawBuoys) > maxGuestIDsParam || len(rawSpots) > maxGuestIDsParam || len(rawOrder) > maxGuestIDsParam*2 {
			c.JSON(http.StatusRequestURITooLong, gin.H{"error": "Too many favorites"})
			return
		}
		buoys, spots, ordered := guestFavoriteItems(splitIDs(rawBuoys), splitIDs(rawSpots), splitIDs(rawOrder))
		c.Header("Content-Type", "text/html; charset=utf-8")
		// The response depends only on the URL; let the service worker,
		// not shared caches, hold on to it.
		c.Header("Cache-Control", "private, no-cache")
		renderFavoritesSummaryOrdered(c.Writer, tmpl, cache, buoys, spots, ordered, forecastDir, c.Query("model"), c.Query("detailed") == "1", viewerLocation(c.Query("tz")))
	}
}

// mergeUserFavorites adds guest favorites to an account, skipping ones it
// already has and stopping quietly at the per-user limit.
func mergeUserFavorites(db *sql.DB, uid string, buoys, spots []string) error {
	items := make([]favoriteKey, 0, len(buoys)+len(spots))
	for _, id := range buoys {
		items = append(items, favoriteKey{Kind: "buoy", ID: id})
	}
	for _, id := range spots {
		items = append(items, favoriteKey{Kind: "spot", ID: id})
	}
	_, err := mergeUserFavoritesOrdered(db, uid, items, false)
	return err
}

// mergeUserFavoritesOrdered folds guest favorites and their optional custom
// ordering into an account in a single transaction, returning any valid guest
// items that could not be inserted because the account hit maxFavoritesPerUser:
//   - Existing account custom order always wins for items already in the
//     account (never clobbering synced order across devices); new guest items
//     are appended after them in guest order.
//   - If the account has no custom order yet (empty or all positions NULL)
//     and the guest explicitly reordered their list (customOrder == true),
//     the guest's custom order is applied to all matching items, with any
//     account-only items preserved after them in their existing order.
//   - When hitting maxFavoritesPerUser, new items are inserted in guest order
//     so the user's highest-ranked favorites are kept.
func mergeUserFavoritesOrdered(db *sql.DB, uid string, items []favoriteKey, customOrder bool) ([]favoriteKey, error) {
	if len(items) == 0 {
		return nil, nil
	}

	favoriteMu.Lock()
	defer favoriteMu.Unlock()

	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	existing, err := queryOrderedFavoriteRows(tx, uid)
	if err != nil {
		return nil, err
	}

	existingSet := make(map[favoriteKey]bool, len(existing))
	hasAccountCustomOrder := false
	var maxPos int64 = -1
	for _, r := range existing {
		existingSet[r.Key] = true
		if r.HasPosition {
			hasAccountCustomOrder = true
			if r.Position > maxPos {
				maxPos = r.Position
			}
		}
	}

	added := []favoriteKey{}
	overflow := []favoriteKey{}
	for _, item := range items {
		if existingSet[item] {
			continue
		}
		if len(existing)+len(added) >= maxFavoritesPerUser {
			overflow = append(overflow, item)
			continue
		}
		existingSet[item] = true
		added = append(added, item)
	}

	if len(added) > 0 {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO users (uid) VALUES (?)`, uid); err != nil {
			return nil, err
		}
		for _, a := range added {
			if a.Kind == "buoy" {
				if _, err := tx.Exec(`INSERT OR IGNORE INTO user_buoys (uid, station_id) VALUES (?, ?)`, uid, a.ID); err != nil {
					return nil, err
				}
			} else {
				if _, err := tx.Exec(`INSERT OR IGNORE INTO user_spots (uid, spot_id) VALUES (?, ?)`, uid, a.ID); err != nil {
					return nil, err
				}
			}
		}
	}

	switch {
	case !hasAccountCustomOrder && customOrder:
		finalOrder := make([]favoriteKey, 0, len(existing)+len(added))
		placed := make(map[favoriteKey]bool, len(existing)+len(added))
		for _, item := range items {
			if existingSet[item] && !placed[item] {
				placed[item] = true
				finalOrder = append(finalOrder, item)
			}
		}
		for _, r := range existing {
			if !placed[r.Key] {
				placed[r.Key] = true
				finalOrder = append(finalOrder, r.Key)
			}
		}
		for i, k := range finalOrder {
			if err := updateFavoritePosition(tx, uid, k, int64(i)); err != nil {
				return nil, err
			}
		}
	case hasAccountCustomOrder:
		for _, a := range added {
			maxPos++
			if err := updateFavoritePosition(tx, uid, a, maxPos); err != nil {
				return nil, err
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return overflow, nil
}

// mergeFavoritesHandler serves POST /api/favorites with a JSON body of
// {"buoys": [...], "spots": [...], "order": [...], "customOrder": bool}:
// the signed-out favorites to fold into the signed-in account. It responds
// with the account's merged lists, unified order, and any overflow keys
// skipped at maxFavoritesPerUser.
func mergeFavoritesHandler(db *sql.DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
		var req struct {
			Buoys       []string `json:"buoys"`
			Spots       []string `json:"spots"`
			Order       []string `json:"order"`
			CustomOrder bool     `json:"customOrder"`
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
		_, _, ordered := guestFavoriteItems(req.Buoys, req.Spots, req.Order)
		overflowKeys, err := mergeUserFavoritesOrdered(db, uid, ordered, req.CustomOrder)
		if err != nil {
			log.Printf("Failed to merge favorites: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to save favorites"})
			return
		}
		buoys, spots, order, err := getFavoritesForUser(db, uid)
		if err != nil {
			log.Printf("Failed to get user favorites: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to get user favorites"})
			return
		}
		overflow := make([]string, len(overflowKeys))
		for i, k := range overflowKeys {
			overflow[i] = k.String()
		}
		c.JSON(http.StatusOK, gin.H{"buoys": buoys, "spots": spots, "order": order, "overflow": overflow})
	}
}

// reorderFavoritesHandler serves PUT /api/favorites/order with a JSON body of
// {"order": ["spot:ocean-beach", "buoy:46026", ...]}.
func reorderFavoritesHandler(db *sql.DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
		var req struct {
			Order []string `json:"order"`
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
		if len(req.Order) == 0 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Order must not be empty"})
			return
		}
		uid := c.GetString("uid")
		buoys, spots, order, err := reorderUserFavorites(db, uid, req.Order)
		if err != nil {
			log.Printf("Failed to reorder favorites: %v", err)
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Failed to reorder favorites"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"buoys": buoys, "spots": spots, "order": order})
	}
}
