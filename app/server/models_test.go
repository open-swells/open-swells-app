package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestResolveModelDefaultsToNOAA(t *testing.T) {
	for _, raw := range []string{"", "noaa", "NOAA", "unknown", "foo"} {
		m := resolveModel(raw)
		if m.ID != defaultModelID || !m.Default {
			t.Errorf("resolveModel(%q) = %+v, want default noaa", raw, m)
		}
	}
	sfno := resolveModel("SFNO")
	if sfno.ID != sfnoModelID || sfno.Default || sfno.StaticPrefix != "/static/models/sfno" {
		t.Errorf("resolveModel(SFNO) = %+v, want sfno", sfno)
	}
}

func TestModelDirAndHistoryPaths(t *testing.T) {
	base := "/var/lib/open-swells/forecast"
	if got := modelForecastDir(base, "noaa"); got != base {
		t.Errorf("noaa dir = %q, want %q", got, base)
	}
	sfnoDir := modelForecastDir(base, "sfno")
	if want := filepath.Join(base, "models", "sfno"); sfnoDir != want {
		t.Errorf("sfno dir = %q, want %q", sfnoDir, want)
	}
	if got := modelDirForStaticPath(base, "/models/sfno/heatmap_000.webp"); got != sfnoDir {
		t.Errorf("static path dir = %q, want %q", got, sfnoDir)
	}
	if got := modelDirForStaticPath(base, "/heatmap_000.webp"); got != base {
		t.Errorf("noaa static path dir = %q, want %q", got, base)
	}
	// History for alternate models must sit beside forecast/, never inside it.
	if got, want := spotHistoryPath(base), "/var/lib/open-swells/spot_forecast_history.json.gz"; got != want {
		t.Errorf("noaa history = %q, want %q", got, want)
	}
	if got, want := spotHistoryPath(sfnoDir), "/var/lib/open-swells/spot_forecast_history_sfno.json.gz"; got != want {
		t.Errorf("sfno history = %q, want %q", got, want)
	}
}

func TestListForecastModelsAndEndpoint(t *testing.T) {
	gin.SetMode(gin.TestMode)
	base := t.TempDir()
	noaaMeta := `{"forecast_start":"20261207_06Z","timestamp":"2026-12-07T07:00:00Z"}`
	if err := os.WriteFile(filepath.Join(base, "metadata.json"), []byte(noaaMeta), 0o600); err != nil {
		t.Fatal(err)
	}

	models := listForecastModels(base)
	if len(models) != 2 {
		t.Fatalf("len(models) = %d, want 2", len(models))
	}
	if !models[0].Default || !models[0].Available || models[0].ForecastStart != "20261207_06Z" {
		t.Errorf("noaa model = %+v", models[0])
	}
	if models[1].ID != sfnoModelID || models[1].Available {
		t.Errorf("sfno should be unavailable before metadata exists: %+v", models[1])
	}

	sfnoDir := modelForecastDir(base, sfnoModelID)
	if err := os.MkdirAll(sfnoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sfnoMeta := `{"model":"sfno","forecast_start":"20261207_12Z","timestamp":"2026-12-07T12:15:00Z"}`
	if err := os.WriteFile(filepath.Join(sfnoDir, "metadata.json"), []byte(sfnoMeta), 0o600); err != nil {
		t.Fatal(err)
	}

	router := gin.New()
	router.GET("/api/models", modelsHandler(base))
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/models", nil)
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/models status = %d", rec.Code)
	}
	var resp struct {
		Default string          `json:"default"`
		Models  []ForecastModel `json:"models"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Default != defaultModelID || len(resp.Models) != 2 || !resp.Models[1].Available || resp.Models[1].ForecastStart != "20261207_12Z" {
		t.Fatalf("unexpected /api/models payload: %+v", resp)
	}
}

func TestSpotPageDataSwitchesBetweenNOAAAndSFNO(t *testing.T) {
	root := t.TempDir()
	forecastDir := filepath.Join(root, "forecast")
	sfnoDir := filepath.Join(forecastDir, "models", "sfno")
	if err := os.MkdirAll(sfnoDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// NOAA run has h1=1.0m, SFNO run has h1=2.4m (6-hourly cadence)
	writeSpotForecastRun(t, forecastDir, "20261207_00Z", "20261207_00Z", []int{0, 3, 6}, map[string]any{
		"trestles": map[string]any{
			"cell": []float64{33.3, -117.6}, "km": 10.0,
			"hs": []any{1.2, 1.2, 1.2}, "h1": []any{1.0, 1.0, 1.0},
			"p1": []any{12.0, 12.0, 12.0}, "d1": []any{260, 260, 260},
			"ws": []any{3.0, 3.0, 3.0}, "wd": []any{270, 270, 270},
		},
	})
	writeSpotForecastRun(t, sfnoDir, "20261207_00Z", "20261207_00Z", []int{0, 6, 12}, map[string]any{
		"trestles": map[string]any{
			"cell": []float64{33.5, -118.0}, "km": 35.0,
			"hs": []any{2.5, 2.5, 2.5}, "h1": []any{2.4, 2.4, 2.4},
			"p1": []any{15.0, 15.0, 15.0}, "d1": []any{210, 210, 210},
			"ws": []any{4.5, 4.5, 4.5}, "wd": []any{300, 300, 300},
		},
	})

	spot := Spot{ID: "trestles", Name: "Trestles", Lat: 33.38, Lon: -117.59, Region: "USA, California"}
	oldStore := spotStore
	spotStore = &SpotStore{byID: map[string]Spot{"trestles": spot}, spots: []Spot{spot}}
	t.Cleanup(func() { spotStore = oldStore })

	noaaPage := spotPageDataForModel(forecastDir, nil, "https://openswells.com", spot, "")
	if noaaPage.Model.ID != defaultModelID || !noaaPage.HasForecast {
		t.Fatalf("noaaPage = %+v", noaaPage.Model)
	}
	if noaaPage.ForecastData.Forecast[0].PrimaryWaveHeight != "1.0" {
		t.Errorf("noaa primary height = %q, want 1.0", noaaPage.ForecastData.Forecast[0].PrimaryWaveHeight)
	}

	sfnoPage := spotPageDataForModel(forecastDir, nil, "https://openswells.com", spot, "sfno")
	if sfnoPage.Model.ID != sfnoModelID || !sfnoPage.HasForecast {
		t.Fatalf("sfnoPage model=%+v hasForecast=%v", sfnoPage.Model, sfnoPage.HasForecast)
	}
	if sfnoPage.ForecastData.Forecast[0].PrimaryWaveHeight != "2.4" {
		t.Errorf("sfno primary height = %q, want 2.4", sfnoPage.ForecastData.Forecast[0].PrimaryWaveHeight)
	}
	if sfnoPage.Model.HorizonLabel != "16 day forecast" {
		t.Errorf("sfno horizon label = %q, want 16 day forecast", sfnoPage.Model.HorizonLabel)
	}
	if sfnoPage.ModelQuery != "?model=sfno" {
		t.Errorf("sfno modelQuery = %q, want ?model=sfno", sfnoPage.ModelQuery)
	}
}

func TestTemplatesRenderModelDropdownAndResearchPage(t *testing.T) {
	tmpl := loadTemplates("../web/templates")
	models := listForecastModels(t.TempDir())

	// 1. Map shell passes NOAA GFS-Wave & SFNO models and defaults to NOAA selected.
	var mapBuf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&mapBuf, "app_shell.html", AppShellPageData{
		SEO:           SEOPage{Title: "Map"},
		InitialView:   "map",
		Models:        models,
		SelectedModel: resolveModel(""),
	}); err != nil {
		t.Fatalf("app_shell.html render failed: %v", err)
	}
	for _, want := range []string{
		`selectedModel: "noaa"`,
		`"id":"noaa"`,
		`"name":"NOAA GFS-Wave"`,
		`"id":"sfno"`,
		`"name":"OpenSwells SFNO"`,
	} {
		if !bytes.Contains(mapBuf.Bytes(), []byte(want)) {
			t.Errorf("app_shell.html missing %q", want)
		}
	}

	// 2. Spot page includes model dropdown and defaults to NOAA.
	var spotBuf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&spotBuf, "spot.html", SpotPageData{
		TimeZone:    "UTC",
		SEO:         SEOPage{Title: "Trestles"},
		SpotName:    "Trestles",
		PageHeading: "Trestles Surf Forecast",
		SwellReport: SwellReport{StationId: "trestles"},
		Model:       resolveModel(""),
		Models:      models,
	}); err != nil {
		t.Fatalf("spot.html render failed: %v", err)
	}
	if !bytes.Contains(spotBuf.Bytes(), []byte(`id="spotModelSelect"`)) {
		t.Errorf("spot.html missing model dropdown")
	}

	// 3. Landing page links to /research prominently.
	var landingBuf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&landingBuf, "landing.html", LandingPageData{
		SEO:       SEOPage{Title: "OpenSwells"},
		SpotCount: 5800,
		BuoyCount: 180,
	}); err != nil {
		t.Fatalf("landing.html render failed: %v", err)
	}
	if !bytes.Contains(landingBuf.Bytes(), []byte(`href="/research"`)) {
		t.Errorf("landing.html missing link to /research")
	}

	// 4. Research page renders benchmark results and charts.
	var researchBuf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&researchBuf, "research.html", ResearchPageData{
		SEO:       SEOPage{Title: "OpenSwells Research"},
		SpotCount: 5800,
		BuoyCount: 180,
		Models:    models,
	}); err != nil {
		t.Fatalf("research.html render failed: %v", err)
	}
	for _, want := range []string{
		`OpenSwells SFNO`,
		`SFNO v3`,
		`SFNO v2`,
		`id="panel-v3"`,
		`id="panel-v2"`,
		`href="#panel-v3"`,
		`href="#panel-v2"`,
		`0.352 m`,
		`0.274 m`,
		`0.193 m`,
		`0.459 m`,
		`2.95 s`,
		`href="/map?model=sfno"`,
		`id="buoyChart"`,
		`id="era5Chart"`,
		`id="references"`,
		`https://arxiv.org/abs/2202.11214`,
		`https://arxiv.org/abs/2306.03838`,
		`https://github.com/NVIDIA/torch-harmonics`,
		`https://github.com/google-research/arco-era5`,
		`https://doi.org/10.1002/qj.3803`,
	} {
		if !bytes.Contains(researchBuf.Bytes(), []byte(want)) {
			t.Errorf("research.html missing %q", want)
		}
	}
}
