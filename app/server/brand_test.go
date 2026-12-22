package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestBrandAssets(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/assets/brand/*filepath", brandAssetHandler())
	get := func(target string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, target, nil))
		return w
	}

	for _, logo := range []string{"openswells", "openswells-mark", "openswells-mark-small", "openswells-research"} {
		for _, ink := range []string{"black", "white"} {
			target := "/assets/brand/" + logo + "-" + ink + ".svg"
			w := get(target)
			if w.Code != http.StatusOK {
				t.Errorf("%s status = %d", target, w.Code)
				continue
			}
			if got := w.Header().Get("Content-Type"); got != "image/svg+xml" {
				t.Errorf("%s Content-Type = %q", target, got)
			}
			if !strings.HasPrefix(w.Body.String(), "<svg") {
				t.Errorf("%s is not an SVG", target)
			}
		}
	}
	if w := get("/assets/brand/patterns/halftone.svg"); w.Code != http.StatusOK {
		t.Errorf("pattern status = %d", w.Code)
	}
	for _, target := range []string{"/assets/brand/", "/assets/brand/patterns", "/assets/brand/missing.svg", "/assets/brand/../assets.go", "/assets/brand/README.md"} {
		if w := get(target); w.Code != http.StatusNotFound {
			t.Errorf("%s status = %d, want 404", target, w.Code)
		}
	}
}
