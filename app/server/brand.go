package main

import (
	"io/fs"
	"log"
	"net/http"
	"path"
	"strings"

	"github.com/gin-gonic/gin"
	webstatic "github.com/open-swells/open-swells-app/web/static"
)

// brandAssetHandler serves the embedded black and white logo SVGs at
// /assets/brand/. File names carry no version, so they are cached for an hour.
func brandAssetHandler() gin.HandlerFunc {
	brandFS, err := webstatic.BrandSubFS()
	if err != nil {
		log.Fatalf("Failed to open embedded brand FS: %v", err)
	}
	return func(c *gin.Context) {
		name := strings.TrimPrefix(c.Param("filepath"), "/")
		if path.Ext(name) != ".svg" {
			c.Status(http.StatusNotFound)
			return
		}
		body, err := fs.ReadFile(brandFS, name)
		if err != nil {
			c.Status(http.StatusNotFound)
			return
		}
		c.Header("Cache-Control", "public, max-age=3600")
		c.Data(http.StatusOK, "image/svg+xml", body)
	}
}
