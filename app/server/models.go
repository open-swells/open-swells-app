package main

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/gin-gonic/gin"
)

const (
	defaultModelID = "noaa"
	sfnoModelID    = "sfno"
)

// ForecastModel describes one selectable wave forecast model in the web app.
// The default model ("noaa") lives directly in FORECAST_DIR; additional models
// live in FORECAST_DIR/models/<id>/ and share the exact same bundle, heatmap,
// spot_forecasts.json.gz, and metadata.json format.
type ForecastModel struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	ShortName     string `json:"shortName"`
	MetaLabel     string `json:"metaLabel"`
	HorizonLabel  string `json:"horizonLabel"`
	StaticPrefix  string `json:"staticPrefix"`
	Default       bool   `json:"default"`
	Available     bool   `json:"available"`
	ForecastStart string `json:"forecastStart,omitempty"`
	Updated       string `json:"updated,omitempty"`
}

var forecastModels = []ForecastModel{
	{
		ID:           defaultModelID,
		Name:         "NOAA GFS-Wave",
		ShortName:    "NOAA GFS-Wave",
		MetaLabel:    "GFS-WAVE MODEL FORECAST",
		HorizonLabel: "16 day forecast",
		StaticPrefix: "/static",
		Default:      true,
	},
	{
		ID:           sfnoModelID,
		Name:         "OpenSwells SFNO",
		ShortName:    "OpenSwells SFNO",
		MetaLabel:    "OPENSWELLS SFNO 0.5° MODEL FORECAST",
		HorizonLabel: "16 day forecast",
		StaticPrefix: "/static/models/sfno",
		Default:      false,
	},
}

// resolveModel returns the requested model, defaulting to NOAA GFS-Wave when
// raw is empty or unrecognized.
func resolveModel(raw string) ForecastModel {
	id := strings.ToLower(strings.TrimSpace(raw))
	for _, m := range forecastModels {
		if m.ID == id {
			return m
		}
	}
	return forecastModels[0]
}

// modelForecastDir returns the on-disk forecast directory for modelID.
func modelForecastDir(baseForecastDir, modelID string) string {
	m := resolveModel(modelID)
	if m.Default {
		return baseForecastDir
	}
	return filepath.Join(baseForecastDir, "models", m.ID)
}

// modelDirForStaticPath returns the forecast directory that owns a /static/*
// request path, so ?run= cache headers compare against that model's own run.
func modelDirForStaticPath(baseForecastDir, cleanPath string) string {
	const prefix = "/models/"
	if !strings.HasPrefix(cleanPath, prefix) {
		return baseForecastDir
	}
	rest := strings.TrimPrefix(cleanPath, prefix)
	id, _, ok := strings.Cut(rest, "/")
	if !ok || id == "" {
		return baseForecastDir
	}
	for _, m := range forecastModels {
		if !m.Default && m.ID == id {
			return filepath.Join(baseForecastDir, "models", m.ID)
		}
	}
	return baseForecastDir
}

// listForecastModels returns all registered models annotated with on-disk
// availability and current run timestamps.
func listForecastModels(baseForecastDir string) []ForecastModel {
	out := make([]ForecastModel, len(forecastModels))
	for i, m := range forecastModels {
		dir := modelForecastDir(baseForecastDir, m.ID)
		if _, err := os.Stat(filepath.Join(dir, "metadata.json")); err == nil {
			meta := currentHeatmapMeta(dir)
			m.Available = meta.ForecastStart != "" || meta.Timestamp != ""
			m.ForecastStart = meta.ForecastStart
			m.Updated = meta.Timestamp
		}
		out[i] = m
	}
	return out
}

// modelQuery returns "?model=<id>" for non-default models and "" for default.
func modelQuery(modelID string) string {
	m := resolveModel(modelID)
	if m.Default {
		return ""
	}
	return "?model=" + m.ID
}

// modelAmpQuery returns "&model=<id>" for non-default models and "" for default.
func modelAmpQuery(modelID string) string {
	m := resolveModel(modelID)
	if m.Default {
		return ""
	}
	return "&model=" + m.ID
}

func modelsHandler(baseForecastDir string) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("Cache-Control", "public, max-age=60")
		c.JSON(http.StatusOK, gin.H{
			"default": defaultModelID,
			"models":  listForecastModels(baseForecastDir),
		})
	}
}
