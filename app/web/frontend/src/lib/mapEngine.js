import { cachePending, FrameRequests, prefetchIndices } from "./mapPrefetch";
import { createForecastBundles } from "./forecastBundle";
import { initialMapView, mapSearch, parseMapUrl, storeView } from "./mapState";

export function createMapEngine(opts) {
  const maplibregl = window.maplibregl;
  const Units = window.Units;

  let userBuoys = opts.getUserBuoys ? opts.getUserBuoys() : [];
  let userSpots = opts.getUserSpots ? opts.getUserSpots() : [];
  let buoyData = [];
  let spotData = [];
  const popupMap = new Map();
  const favoriteMapMarkers = new Map();
  let mapActive = true;
  let modalPaused = false;
  let buoysPlotted = false;
  let spotsPlotted = false;

  function applyPauseState() {
    const shouldPause = !mapActive || modalPaused;
    if (typeof swellFlow !== "undefined" && swellFlow) {
      swellFlow.setPaused(shouldPause);
    }
    if (shouldPause && isPlaying) {
      stopPlayback();
    } else if (!isPlaying && !firstFrame) {
      prefetchFrames(currentIndex, 'idle');
    }
  }

  const forecastHours = [
      ...Array.from({ length: 121 }, (_, i) => i),
      ...Array.from({ length: 88 }, (_, i) => 123 + i * 3),
  ];

  // Open on a linked view (?lat=&lng=&z=), else where this viewer last
  // left the map, else Southern California. A linked hour (?t=) is applied
  // once the run's hours are known (fetchMetadata).
  const startView = initialMapView(window.location.search);
  let linkedTime = parseMapUrl(window.location.search).time;

  // Initialize MapLibre map
  const map = new maplibregl.Map({
      container: opts.container,
      center: [startView.lng, startView.lat], // Note: MapLibre uses [lng, lat] order
      style: 'https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json',
      zoom: startView.zoom
  });

  const playButton = document.getElementById('playButton');
  const timeSlider = document.getElementById('timeSlider');
  const timeDayLabel = document.getElementById('timeDay');
  const timeClockLabel = document.getElementById('timeClock');
  const timelinePlayhead = document.getElementById('timelinePlayhead');
  const timelineProgress = document.getElementById('timelineProgress');
  const timelineTicks = document.getElementById('timelineTicks');
  let lastForecastHour = forecastHours[forecastHours.length - 1];

  timeSlider.max = forecastHours.length - 1;
  timeSlider.value = 0;

  let currentIndex = 0;
  let isPlaying = false;
  let forecastStartTime;

  // Available wave forecast models (NOAA GFS-Wave is the default).
  const FORECAST_MODELS = (window.__OPENSWELLS_CONFIG__?.models || []).length ? window.__OPENSWELLS_CONFIG__.models : [
      { id: 'noaa', name: 'NOAA GFS-Wave', staticPrefix: '/static', default: true },
      { id: 'sfno', name: 'OpenSwells SFNO', staticPrefix: '/static/models/sfno', default: false },
  ];
  const modelById = id => FORECAST_MODELS.find(m => m.id === id) || FORECAST_MODELS[0];
  const initialModelId = new URLSearchParams(window.location.search).get('model') || window.__OPENSWELLS_CONFIG__?.selectedModel || 'noaa';
  let activeModel = modelById(initialModelId);
  const modelSelect = document.getElementById('modelSelect');
  const modelUnavailableBanner = document.getElementById('modelUnavailableBanner');
  const modelUnavailableText = document.getElementById('modelUnavailableText');
  if (modelSelect) modelSelect.value = activeModel.id;

  // Every run reuses the same filenames, so per-run files carry the
  // run as a query string (set by fetchMetadata). A new run is then
  // new URLs: browsers and CDNs can cache frames for the whole run
  // without ever mixing one run's frames into the next's timeline.
  let runQuery = '';
  let modelHasData = true;
  function runUrl(path) {
      return runQuery ? `${path}?${runQuery}` : path;
  }
  function modelCacheKey(label) {
      return `${activeModel.id}:${runUrl(label)}`;
  }

  // Each product is one bundle per run (see forecastbundle), named
  // in metadata.json's "bundles" (set by fetchMetadata).
  const forecastBundles = createForecastBundles();
  let bundleFiles = {};
  function openBundle(product) {
      const file = bundleFiles[product];
      return file ? forecastBundles.open(`${activeModel.staticPrefix}/${file}`) : null;
  }
  const SWELL_SYSTEM_VARS = ['h1', 'p1', 'd1', 'h2', 'p2', 'd2', 'h3', 'p3', 'd3'];

  function hourToHeatmapFilename(hour) {
      return runUrl(`${activeModel.staticPrefix}/heatmap_${String(hour).padStart(3, '0')}.webp`);
  }

  // Height bands in meters — must match FIXED_LEVELS and the
  // heatmap ramp in gfs_to_contours.py. Storm-scale ramp
  // (weather-map convention): calm blues through green/yellow into
  // red, near-black maroon, then purple for XXL swell (10 m+, the
  // big-wave days).
  const SWELL_BANDS = [
      { min: 0,   color: '#a5d5f0' },
      { min: 0.5, color: '#64a8e8' },
      { min: 1,   color: '#3178d2' },
      { min: 1.5, color: '#15a3a3' },
      { min: 2,   color: '#2fb54e' },
      { min: 2.5, color: '#a3c520' },
      { min: 3,   color: '#f2ce08' },
      { min: 4,   color: '#f59a0b' },
      { min: 5,   color: '#ea4b28' },
      { min: 6,   color: '#b31212' },
      { min: 8,   color: '#4a0a1e' },
      { min: 10,  color: '#9b3fd9' },
  ];

  const fillColorExpression = ['step', ['get', 'contour_mean'], SWELL_BANDS[0].color];
  for (const band of SWELL_BANDS.slice(1)) {
      fillColorExpression.push(band.min, band.color);
  }

  // Match HEATMAP_ANCHORS in gfs_to_contours.py: each band midpoint,
  // with the open-ended last band anchored at 12 m.
  const scaleMax = 12;
  const percent = meters => `${meters / scaleMax * 100}%`;
  const legendBands = document.getElementById('legendBands');
  function renderLegend() {
      const smooth = wantsHeatmap();
      const stops = SWELL_BANDS.map(({ min, color }, i) => {
          const next = SWELL_BANDS[i + 1];
          if (smooth) return `${color} ${percent(next ? (min + next.min) / 2 : scaleMax)}`;
          return `${color} ${percent(min)} ${percent(next?.min ?? scaleMax)}`;
      });
      legendBands.style.backgroundImage = `linear-gradient(to right, ${stops.join(', ')})`;
      legendBands.replaceChildren();
      for (const meters of [0, 3, 6, 9, scaleMax]) {
          const tick = document.createElement('span');
          tick.style.left = percent(meters);
          tick.textContent = String(Units.metric ? meters : Math.round(meters / 0.3048));
          if (meters === scaleMax) tick.textContent += '+';
          legendBands.appendChild(tick);
      }
  }
  window.addEventListener('units:change', () => {
      renderLegend();
      const readout = document.getElementById('legendReadout');
      if (readout) readout.textContent = '';
  });

  const EMPTY_FC = { type: 'FeatureCollection', features: [] };

  // Basemap (CARTO Voyager, Protomaps schema) source + colors the
  // land mask reuses.
  const BASEMAP_SOURCE = 'protomaps';
  const LAND_COLOR = '#26282e'; // Matches the share card land fill.
  const LAKE_COLOR = '#b0d0d6';

  // Terrarium DEM tiles with everything below sea level clamped to
  // 0 m. The hillshade sits above the swell heatmap (so land keeps
  // its relief over the land mask); without this, seafloor relief
  // would shade the ocean colors.
  maplibregl.addProtocol('land-dem', (params, callback) => {
      const controller = new AbortController();
      const url = 'https://' + params.url.slice('land-dem://'.length);
      fetch(url, { signal: controller.signal })
          .then(r => {
              if (!r.ok) throw new Error(`${r.status} for ${url}`);
              return r.blob();
          })
          .then(blob => createImageBitmap(blob, {
              premultiplyAlpha: 'none',
              colorSpaceConversion: 'none',
          }))
          .then(bitmap => {
              const canvas = document.createElement('canvas');
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              ctx.drawImage(bitmap, 0, 0);
              if (bitmap.close) bitmap.close();
              const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
              const px = image.data;
              // Terrarium: elevation = R*256 + G + B/256 - 32768, so
              // R < 128 is below sea level. 0 m is (128, 0, 0).
              for (let i = 0; i < px.length; i += 4) {
                  if (px[i] < 128) {
                      px[i] = 128;
                      px[i + 1] = 0;
                      px[i + 2] = 0;
                  }
              }
              return createImageBitmap(image);
          })
          .then(bitmap => callback(null, bitmap))
          .catch(err => {
              if (!controller.signal.aborted) callback(err);
          });
      return { cancel: () => controller.abort() };
  });

  // --- Swell flow ----------------------------------------------------
  // Animated particles drifting along the primary swell direction,
  // drawn by a MapLibre custom WebGL layer. Living inside the
  // layer stack (above the heatmap, below the land mask) keeps
  // them crisp at the coastline and under the place labels.
  //
  // Particles live in Mercator world coordinates (0..1), so a pan
  // or zoom never smears them. Each keeps a short history of
  // positions drawn as an even-width strip that fades toward the tail. Speed follows the
  // swell period (longer period, faster groups); brightness
  // follows height. A new hour's field blends in from the old one,
  // so playback shows the flow turning rather than jumping.
  function createSwellFlow(map) {
      const TRAIL = 10;             // history points per particle
      const TRAIL_STEP_MS = 120;    // time between history points
      const BLEND_MS = 450;         // field crossfade between hours
      const MAX_PARTICLES = 5000;
      const PX_PER_PARTICLE = 700;  // density: one per this many px²
      const TRAIL_WIDTH_PX = 2;     // constant along the trail
      const VERTS = (TRAIL + 1) * 2 + 2; // strip + degenerate joins
      const FLOATS = 3;             // x, y, alpha

      let field = null;
      let prevField = null;
      let blendStart = 0;
      let enabled = true;
      let paused = false;
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
      let particles = [];
      let gl = null, program = null, buffer = null, locs = null;
      let vertexData = new Float32Array(0);
      let lastFrame = 0;
      let lastZoom = null;

      // Grid -> sampling arrays. Directions become unit vectors
      // (where the swell is going) so interpolation never has to
      // care about the 359°/0° seam.
      function buildField(grid) {
          const nlat = grid.lat.length, nlon = grid.lon.length;
          const n = nlat * nlon;
          const u = new Float32Array(n), v = new Float32Array(n);
          const p = new Float32Array(n), h = new Float32Array(n);
          const ok = new Uint8Array(n);
          for (let c = 0; c < n; c++) {
              const d = grid.value('d1', c), per = grid.value('p1', c), hh = grid.value('h1', c);
              if (d === null || per === null || hh === null) continue;
              const to = (d + 180) * Math.PI / 180;
              u[c] = Math.sin(to);   // east
              v[c] = Math.cos(to);   // north
              p[c] = per;
              h[c] = hh;
              ok[c] = 1;
          }
          const lat0 = grid.lat[0], dlat = grid.lat[1] - grid.lat[0];
          const lon0 = grid.lon[0], dlon = grid.lon[1] - grid.lon[0];
          const global = Math.abs(nlon * dlon - 360) < dlon * 0.5;
          return { nlat, nlon, lat0, dlat, lon0, dlon, global, u, v, p, h, ok };
      }

      // Bilinear over whichever of the four corners have data, so
      // particles reach right up to the coast (the land mask hides
      // the bit that overshoots). Null with no data nearby.
      const out = { u: 0, v: 0, p: 0, h: 0 };
      function sampleOne(f, lng, lat, res) {
          const fi = (lat - f.lat0) / f.dlat;
          if (fi < 0 || fi > f.nlat - 1) return false;
          let x = ((lng - f.lon0) % 360 + 360) % 360;
          const fj = x / f.dlon;
          if (!f.global && fj > f.nlon - 1) return false;
          const i0 = Math.floor(fi), j0 = Math.floor(fj);
          const i1 = Math.min(i0 + 1, f.nlat - 1);
          const j1 = f.global ? (j0 + 1) % f.nlon : Math.min(j0 + 1, f.nlon - 1);
          const ti = fi - i0, tj = fj - j0;
          const j0m = j0 % f.nlon;
          const row0 = i0 * f.nlon, row1 = i1 * f.nlon;
          const c00 = row0 + j0m, w00 = (1 - ti) * (1 - tj);
          const c01 = row0 + j1, w01 = (1 - ti) * tj;
          const c10 = row1 + j0m, w10 = ti * (1 - tj);
          const c11 = row1 + j1, w11 = ti * tj;
          let wsum = 0, u = 0, v = 0, p = 0, h = 0;
          if (f.ok[c00] && w00 > 0) { wsum += w00; u += f.u[c00] * w00; v += f.v[c00] * w00; p += f.p[c00] * w00; h += f.h[c00] * w00; }
          if (f.ok[c01] && w01 > 0) { wsum += w01; u += f.u[c01] * w01; v += f.v[c01] * w01; p += f.p[c01] * w01; h += f.h[c01] * w01; }
          if (f.ok[c10] && w10 > 0) { wsum += w10; u += f.u[c10] * w10; v += f.v[c10] * w10; p += f.p[c10] * w10; h += f.h[c10] * w10; }
          if (f.ok[c11] && w11 > 0) { wsum += w11; u += f.u[c11] * w11; v += f.v[c11] * w11; p += f.p[c11] * w11; h += f.h[c11] * w11; }
          // Mostly-land neighbourhood: let the particle die.
          if (wsum < 0.25) return false;
          res.u = u / wsum; res.v = v / wsum; res.p = p / wsum; res.h = h / wsum;
          return true;
      }

      const tmpA = { u: 0, v: 0, p: 0, h: 0 }, tmpB = { u: 0, v: 0, p: 0, h: 0 };
      function sample(lng, lat, now) {
          if (!field || !sampleOne(field, lng, lat, tmpA)) return null;
          const t = prevField ? Math.min(1, (now - blendStart) / BLEND_MS) : 1;
          if (t < 1 && sampleOne(prevField, lng, lat, tmpB)) {
              out.u = tmpB.u + (tmpA.u - tmpB.u) * t;
              out.v = tmpB.v + (tmpA.v - tmpB.v) * t;
              out.p = tmpB.p + (tmpA.p - tmpB.p) * t;
              out.h = tmpB.h + (tmpA.h - tmpB.h) * t;
          } else {
              out.u = tmpA.u; out.v = tmpA.v; out.p = tmpA.p; out.h = tmpA.h;
          }
          if (t >= 1) prevField = null;
          const len = Math.hypot(out.u, out.v);
          if (len < 1e-3) return null; // opposing swells cancel: no flow
          out.u /= len; out.v /= len;
          return out;
      }

      function mercToLngLat(x, y) {
          const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;
          return [x * 360 - 180, lat];
      }

      // Visible Mercator box (axis-aligned; a superset when rotated).
      function viewBox() {
          const b = map.getBounds();
          const sw = maplibregl.MercatorCoordinate.fromLngLat(b.getSouthWest());
          const ne = maplibregl.MercatorCoordinate.fromLngLat(b.getNorthEast());
          return { x0: sw.x, x1: ne.x, y0: ne.y, y1: sw.y };
      }

      // Occupancy of a coarse screen grid (one cell per particle's
      // share of the view). New particles go to the emptiest of a
      // few random cells, so they fill gaps instead of piling up
      // where the flow converges.
      let occ = new Uint16Array(0), occCols = 0, occRows = 0;
      function occCell(x, y, box) {
          const c = Math.floor((x - box.x0) / (box.x1 - box.x0) * occCols);
          const r = Math.floor((y - box.y0) / (box.y1 - box.y0) * occRows);
          return c < 0 || r < 0 || c >= occCols || r >= occRows ? -1 : r * occCols + c;
      }
      function countOccupancy(box) {
          const canvas = map.getCanvas();
          const cell = Math.sqrt(PX_PER_PARTICLE);
          occCols = Math.max(1, Math.round(canvas.clientWidth / cell));
          occRows = Math.max(1, Math.round(canvas.clientHeight / cell));
          if (occ.length !== occCols * occRows) occ = new Uint16Array(occCols * occRows);
          else occ.fill(0);
          for (const pt of particles) {
              if (pt.dead) continue;
              const i = occCell(pt.x, pt.y, box);
              if (i >= 0) occ[i]++;
          }
      }

      function spawn(pt, box, now) {
          let best = null, bestCount = Infinity;
          for (let tries = 0; tries < 10 && bestCount > 0; tries++) {
              const cell = Math.floor(Math.random() * occCols * occRows);
              if (occ[cell] >= bestCount) continue;
              // jittered point inside the cell
              const x = box.x0 + ((cell % occCols) + Math.random()) / occCols * (box.x1 - box.x0);
              const y = box.y0 + (Math.floor(cell / occCols) + Math.random()) / occRows * (box.y1 - box.y0);
              const [lng, lat] = mercToLngLat(x, y);
              if (!sample(lng, lat, now)) continue;
              best = { x, y, cell };
              bestCount = occ[cell];
          }
          if (best) {
              const { x, y } = best;
              occ[best.cell]++;
              pt.x = x; pt.y = y;
              pt.hx.fill(x); pt.hy.fill(y);
              pt.head = 0;
              pt.age = 0;
              pt.life = 2500 + Math.random() * 3500;
              pt.lastStep = now;
              pt.alpha = 0;
              pt.dead = false;
              return;
          }
          pt.dead = true; // nothing to sample here (all land); retry next frame
          pt.hx.fill(0); pt.hy.fill(0);
      }

      function resizeParticles(box, now) {
          const canvas = map.getCanvas();
          const area = canvas.clientWidth * canvas.clientHeight;
          const want = Math.min(MAX_PARTICLES, Math.round(area / PX_PER_PARTICLE));
          while (particles.length < want) {
              const pt = { hx: new Float64Array(TRAIL), hy: new Float64Array(TRAIL) };
              spawn(pt, box, now);
              // Stagger lifetimes so they don't all respawn together.
              pt.age = Math.random() * pt.life * 0.8;
              particles.push(pt);
          }
          if (particles.length > want) particles.length = want;
      }

      function step(now, dt, box) {
          // px/s at the screen -> Mercator units per ms
          const worldSize = 512 * Math.pow(2, map.getZoom());
          for (const pt of particles) {
              if (pt.dead) { spawn(pt, box, now); continue; }
              pt.age += dt;
              // Thin out crowded cells (converging flow) gradually.
              const cell = occCell(pt.x, pt.y, box);
              if (cell >= 0 && occ[cell] > 2 && Math.random() < dt / 1000) {
                  occ[cell]--;
                  pt.age = pt.life;
              }
              const outside = pt.x < box.x0 || pt.x > box.x1 || pt.y < box.y0 || pt.y > box.y1;
              const [lng, lat] = mercToLngLat(pt.x, pt.y);
              const s = pt.age < pt.life && !outside ? sample(lng, lat, now) : null;
              if (!s) {
                  // Fade out in place, then respawn.
                  pt.alpha -= dt / 300;
                  if (pt.alpha <= 0) spawn(pt, box, now);
                  continue;
              }
              const pxPerSec = 8 + 1.4 * Math.min(s.p, 22);
              const dist = pxPerSec * dt / 1000 / worldSize;
              pt.x += s.u * dist;
              pt.y -= s.v * dist; // Mercator y grows southward
              pt.alpha = Math.min(Math.min(1, 0.6 + s.h / 5), pt.alpha + dt / 400);
              if (now - pt.lastStep >= TRAIL_STEP_MS) {
                  pt.head = (pt.head + 1) % TRAIL;
                  pt.hx[pt.head] = pt.x;
                  pt.hy[pt.head] = pt.y;
                  pt.lastStep = now;
              }
          }
      }

      // One triangle strip for everything; consecutive particles
      // are joined by degenerate triangles.
      const trailPx = new Float64Array(TRAIL + 1);
      const trailPy = new Float64Array(TRAIL + 1);
      function buildVertices() {
          const need = particles.length * VERTS * FLOATS;
          if (vertexData.length < need) vertexData = new Float32Array(need);
          const worldSize = 512 * Math.pow(2, map.getZoom());
          const halfW = TRAIL_WIDTH_PX / worldSize / 2;
          const px = trailPx, py = trailPy;
          let o = 0;
          for (const pt of particles) {
              // points ordered head (live position) -> tail
              px[0] = pt.x; py[0] = pt.y;
              for (let k = 0; k < TRAIL; k++) {
                  const idx = (pt.head - k + TRAIL) % TRAIL;
                  px[k + 1] = pt.hx[idx]; py[k + 1] = pt.hy[idx];
              }
              if (pt.dead || pt.alpha <= 0) continue;
              const a = pt.alpha;
              const lead = o; // degenerate join: first vertex twice
              o += FLOATS;
              for (let k = 0; k <= TRAIL; k++) {
                  const k0 = Math.max(0, k - 1), k1 = Math.min(TRAIL, k + 1);
                  const dx = px[k0] - px[k1], dy = py[k0] - py[k1];
                  const len = Math.hypot(dx, dy) || 1;
                  const t = k / TRAIL;
                  const nx = -dy / len * halfW, ny = dx / len * halfW;
                  const va = a * (1 - t);
                  vertexData[o++] = px[k] + nx; vertexData[o++] = py[k] + ny; vertexData[o++] = va;
                  vertexData[o++] = px[k] - nx; vertexData[o++] = py[k] - ny; vertexData[o++] = va;
              }
              vertexData.copyWithin(lead, lead + FLOATS, lead + 2 * FLOATS);
              vertexData.copyWithin(o, o - FLOATS, o); // ...and last twice
              o += FLOATS;
          }
          return o / FLOATS;
      }

      const layer = {
          id: 'swell-flow',
          type: 'custom',
          renderingMode: '2d',
          onAdd(m, context) {
              gl = context;
              const vs = `
                  uniform mat4 u_matrix;
                  attribute vec2 a_pos;
                  attribute float a_alpha;
                  varying float v_alpha;
                  void main() {
                      v_alpha = a_alpha;
                      gl_Position = u_matrix * vec4(a_pos, 0.0, 1.0);
                  }`;
              const fs = `
                  precision mediump float;
                  varying float v_alpha;
                  void main() {
                      gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0) * v_alpha * 0.55;
                  }`;
              const compile = (type, src) => {
                  const s = gl.createShader(type);
                  gl.shaderSource(s, src);
                  gl.compileShader(s);
                  return s;
              };
              program = gl.createProgram();
              gl.attachShader(program, compile(gl.VERTEX_SHADER, vs));
              gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fs));
              gl.linkProgram(program);
              locs = {
                  matrix: gl.getUniformLocation(program, 'u_matrix'),
                  pos: gl.getAttribLocation(program, 'a_pos'),
                  alpha: gl.getAttribLocation(program, 'a_alpha'),
              };
              buffer = gl.createBuffer();
              particles = [];
              lastFrame = 0;
          },
          onRemove() {
              if (gl) {
                  gl.deleteBuffer(buffer);
                  gl.deleteProgram(program);
              }
              gl = null;
          },
          render(context, matrix) {
              if (!enabled || paused || reduceMotion || !field || !program) return;
              const now = performance.now();
              // Clamp dt: a backgrounded tab shouldn't teleport particles.
              const dt = lastFrame ? Math.min(now - lastFrame, 50) : 16;
              lastFrame = now;
              const box = viewBox();
              const zoom = map.getZoom();
              if (lastZoom !== null && Math.abs(zoom - lastZoom) > 0.75) {
                  particles = []; // density was for another zoom
              }
              if (lastZoom === null || Math.abs(zoom - lastZoom) > 0.75) lastZoom = zoom;
              countOccupancy(box);
              resizeParticles(box, now);
              step(now, dt, box);
              const count = buildVertices();

              gl.useProgram(program);
              gl.uniformMatrix4fv(locs.matrix, false, matrix);
              gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
              gl.bufferData(gl.ARRAY_BUFFER, vertexData.subarray(0, count * FLOATS), gl.STREAM_DRAW);
              gl.enableVertexAttribArray(locs.pos);
              gl.vertexAttribPointer(locs.pos, 2, gl.FLOAT, false, FLOATS * 4, 0);
              gl.enableVertexAttribArray(locs.alpha);
              gl.vertexAttribPointer(locs.alpha, 1, gl.FLOAT, false, FLOATS * 4, 8);
              gl.enable(gl.BLEND);
              gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // premultiplied
              gl.disable(gl.STENCIL_TEST);
              // Opaque layers above this one (the land mask) were
              // drawn earlier, in MapLibre's opaque pass; they hide
              // what's beneath them through the depth buffer. Test
              // against it at this layer's own depth (read-only),
              // as built-in layers do, or particles show over land.
              const depthMode = map.painter?.depthModeForSublayer?.(0, false);
              if (depthMode) {
                  gl.enable(gl.DEPTH_TEST);
                  gl.depthFunc(depthMode.func);
                  gl.depthMask(false);
                  gl.depthRange(depthMode.range[0], depthMode.range[1]);
              } else {
                  gl.disable(gl.DEPTH_TEST);
              }
              gl.drawArrays(gl.TRIANGLE_STRIP, 0, count);
              map.triggerRepaint(); // keep animating
          },
      };

      const fieldCache = new WeakMap();
      return {
          layer,
          setGrid(grid) {
              if (!grid) { field = null; prevField = null; return; }
              let next = fieldCache.get(grid);
              if (!next) {
                  next = buildField(grid);
                  fieldCache.set(grid, next);
              }
              if (next === field) return;
              prevField = field;
              blendStart = performance.now();
              field = next;
              if (!paused && !reduceMotion) map.triggerRepaint();
          },
          setEnabled(on) {
              enabled = on;
              lastFrame = 0;
              if (map.getLayer(layer.id)) {
                  map.setLayoutProperty(layer.id, 'visibility', on ? 'visible' : 'none');
              }
              if (on && !paused && !reduceMotion) map.triggerRepaint();
          },
          setPaused(p) {
              if (paused === p) return;
              paused = p;
              lastFrame = 0;
              if (!paused && enabled && !reduceMotion && field) map.triggerRepaint();
          },
          get enabled() { return enabled; },
      };
  }

  const swellFlow = createSwellFlow(map);

  function addSwellLayers() {
      for (const layer of ['hillshade', 'land-mask', 'lake-mask', 'contour-fills', 'swell-flow']) {
          if (map.getLayer(layer)) map.removeLayer(layer);
      }
      for (const source of ['terrain-dem', 'contours']) {
          if (map.getSource(source)) map.removeSource(source);
      }

      // Terrain relief over the land mask (free AWS open data).
      // Tiles go through the land-dem:// protocol, which flattens
      // the seafloor so the relief never shades the swell colors.
      map.addSource('terrain-dem', {
          type: 'raster-dem',
          tiles: ['land-dem://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
          encoding: 'terrarium',
          tileSize: 256,
          maxzoom: 12,
          attribution: 'Terrain tiles: Mapzen / AWS Open Data'
      });
      map.addLayer({
          id: 'hillshade',
          type: 'hillshade',
          source: 'terrain-dem',
          paint: {
              'hillshade-exaggeration': 0.35,
              'hillshade-shadow-color': 'rgba(0, 0, 0, 0.35)',
              'hillshade-highlight-color': 'rgba(255, 255, 255, 0.25)'
          }
      });

      map.addSource('contours', { type: 'geojson', data: EMPTY_FC });

      map.addLayer({
          id: 'contour-fills',
          type: 'fill',
          source: 'contours',
          paint: {
              'fill-color': fillColorExpression,
              'fill-opacity': 0.75,
              'fill-outline-color': 'rgba(0, 0, 0, 0.12)'
          }
      });

      // Land mask: the basemap's own landmass polygons, drawn over
      // the swell rasters. The heatmap is a coarse model grid
      // (~25 km cells) whose land cells never line up with the
      // real coast; masking with vector land gives a crisp
      // coastline at every zoom. Lakes sit inside "earth", so
      // they're punched back out in the water color.
      if (map.getSource(BASEMAP_SOURCE)) {
          map.addLayer({
              id: 'land-mask',
              type: 'fill',
              source: BASEMAP_SOURCE,
              'source-layer': 'earth',
              paint: { 'fill-color': LAND_COLOR, 'fill-antialias': true },
          });
          map.addLayer({
              id: 'lake-mask',
              type: 'fill',
              source: BASEMAP_SOURCE,
              'source-layer': 'water',
              filter: ['all',
                  ['==', ['geometry-type'], 'Polygon'],
                  ['!=', ['get', 'kind'], 'ocean'],
              ],
              paint: { 'fill-color': LAKE_COLOR },
          });
      }

      // Drawn between the swell colors and the land mask, so the
      // mask trims particles to the real coastline.
      map.addLayer(swellFlow.layer);
      const arrowsToggle = document.getElementById('arrowsToggle');
      if (arrowsToggle && !arrowsToggle.checked) swellFlow.setEnabled(false);
  }

  // --- Heatmap rendering -------------------------------------------
  // The pipeline pre-renders each hour's height field as a Mercator
  // image (heatmap_XXX.webp); metadata.json carries the corner
  // bounds.
  // Two image sources ping-pong with an opacity transition so frame
  // changes crossfade instead of popping. The contour polygons stay
  // as a fallback when a run has no heatmaps.
  const HEATMAP_OPACITY = 0.85;
  const HEATMAP_FADE_MS = 550;
  // Frame-to-frame crossfade; shorter than a playback step so one
  // finishes before the next starts.
  const HEATMAP_CROSSFADE_MS = 240;
  // Longest wait for a new frame's image before fading anyway.
  const HEATMAP_LOAD_WAIT_MS = 600;
  const TRANSPARENT_PX =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  let heatmapBounds = null; // set from metadata.json
  let heatmapReady = false;
  let swellLayersReady = false;
  // The a/b layer showing the current frame, and the hidden one a
  // newer frame is loading into (null once its fade-in starts).
  let activeHeatLayer = 'b';
  let pendingHeatLayer = null;
  let firstHeatmapFrameShown = false;
  // The running crossfade: { next, raf }.
  let heatCrossfade = null;
  let heatmapTransitionToken = 0;
  // The viewer's layer choices (legend panel) persist across visits.
  const SHADING_KEY = 'openswells.map.shading';
  const FLOW_KEY = 'openswells.map.flow';
  function storedChoice(key) {
      try { return localStorage.getItem(key); } catch (_) { return null; }
  }
  function storeChoice(key, value) {
      try { localStorage.setItem(key, value); } catch (_) { /* session-only */ }
  }
  let swellRenderMode = storedChoice(SHADING_KEY) === 'contours' ? 'contours' : 'heatmap';

  // SFNO has no height bands, so it is always drawn smooth. The
  // stored choice is kept for when the viewer switches back.
  function hasBands() {
      return activeModel.id !== 'sfno';
  }
  function shadingMode() {
      return hasBands() ? swellRenderMode : 'heatmap';
  }

  function wantsHeatmap() {
      return shadingMode() === 'heatmap' && heatmapReady;
  }

  // A global frame's bounds are its first and last columns'
  // longitudes; it covers 360 degrees, so the image is drawn one
  // column wider to meet itself at the antimeridian.
  function isGlobalHeatmap(bounds) {
      return bounds && (bounds.east - bounds.west) > 300;
  }

  // Older runs publish global frames in 0..360, which the browser
  // rolls to -180..180 (rollHeatmapBlob). The pipeline now does the
  // roll itself, publishing west = -180.
  function isGlobalZeroTo360(bounds) {
      return isGlobalHeatmap(bounds) && bounds.west >= 0 && bounds.east > 180;
  }

  function displayHeatmapBounds(bounds) {
      if (!isGlobalHeatmap(bounds)) {
          return bounds;
      }
      const west = isGlobalZeroTo360(bounds) ? -180 : bounds.west;
      return {
          west,
          east: west + 360,
          north: bounds.north,
          south: bounds.south,
      };
  }

  async function rollHeatmapBlob(blob) {
      if (!isGlobalZeroTo360(heatmapBounds)) {
          return URL.createObjectURL(blob);
      }

      try {
          const bitmap = await createImageBitmap(blob);
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d');
          const halfWidth = Math.floor(bitmap.width / 2);
          const rightWidth = bitmap.width - halfWidth;

          // Source images are 0..360 longitude. Roll 180..360 to the left
          // so the image aligns with the map's -180..180 initial world.
          ctx.drawImage(bitmap, halfWidth, 0, rightWidth, bitmap.height, 0, 0, rightWidth, bitmap.height);
          ctx.drawImage(bitmap, 0, 0, halfWidth, bitmap.height, rightWidth, 0, halfWidth, bitmap.height);

          if (bitmap.close) bitmap.close();
          const shiftedBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
          return URL.createObjectURL(shiftedBlob || blob);
      } catch (error) {
          console.warn('Unable to normalize heatmap longitude; using original PNG.', error);
          return URL.createObjectURL(blob);
      }
  }

  function hideHeatmapLayers() {
      heatmapTransitionToken++;
      firstHeatmapFrameShown = false;
      pendingHeatLayer = null;
      if (heatCrossfade) cancelAnimationFrame(heatCrossfade.raf);
      heatCrossfade = null;
      for (const layer of ['heatmap-a', 'heatmap-b']) {
          if (map.getLayer(layer)) {
              // Fading out is the one heatmap opacity change left
              // to MapLibre's transitions (see setHeatmapWeights).
              setHeatmapFadeTransition(layer, HEATMAP_FADE_MS);
              map.setPaintProperty(layer, 'raster-opacity', 0);
          }
      }
      for (const layer of nwpsLayers) {
          if (map.getLayer(layer.id)) {
              map.setPaintProperty(layer.id, 'raster-opacity', 0);
          }
      }
  }

  // --- NWPS nearshore overlays ---------------------------------
  // Regional high-res wave frames (nwps_<wfo>_<grid>_<HHH>.png),
  // valid-time-aligned with the global heatmap hours and drawn on
  // top of it. Hours a domain doesn't cover just fade the overlay
  // out and the global field shows through.
  let nwpsLayers = []; // [{id, prefix, bounds, hours: Set}]

  // NWPS bounds are regional 0..360 (never global), so unlike the
  // heatmap no image rolling is needed — only a coordinate shift.
  function normalizeNwpsBounds(b) {
      const wrap = lon => (lon > 180 ? lon - 360 : lon);
      return { west: wrap(b.west), east: wrap(b.east), north: b.north, south: b.south };
  }

  function nwpsFrameUrl(layer, hour) {
      return runUrl(`${layer.prefix}${String(hour).padStart(3, '0')}.png`);
  }

  // Same LRU-of-object-URLs pattern as loadImageFrame, minus the
  // longitude roll (rollHeatmapBlob keys off the *global* bounds
  // and would wrongly split these regional PNGs).
  const nwpsImageCache = new Map(); // url -> Promise<objectURL|null>
  function loadNwpsFrame(url, signal) {
      return loadFrameBlob(url, signal, nwpsImageCache,
          FRAME_CACHE_MAX * Math.max(1, nwpsLayers.length), blob => URL.createObjectURL(blob));
  }

  function maybeAddNwpsLayers() {
      // Needs the style loaded, like maybeAddHeatmapLayers.
      if (!nwpsLayers.length || !map.getLayer('contour-fills')) return;
      for (const layer of nwpsLayers) {
          if (map.getSource(layer.id)) continue;
          const b = layer.bounds;
          map.addSource(layer.id, {
              type: 'image',
              url: TRANSPARENT_PX,
              coordinates: [
                  [b.west, b.north],
                  [b.east, b.north],
                  [b.east, b.south],
                  [b.west, b.south],
              ],
          });
          // Above heatmap-a/b, below contours/arrows/labels. The
          // metadata orders CG1 before CG2, so finer grids added
          // later naturally land on top.
          map.addLayer({
              id: layer.id,
              type: 'raster',
              source: layer.id,
              paint: {
                  'raster-opacity': 0,
                  'raster-opacity-transition': { duration: HEATMAP_FADE_MS },
                  'raster-resampling': 'linear',
                  'raster-fade-duration': 0,
              },
          }, 'contour-fills');
      }
  }

  // Single-buffered (no a/b ping-pong): the regional PNGs are tiny
  // and sit on the crossfading global heatmap, so a hard swap is
  // barely perceptible.
  async function updateNwpsFrames(hours, token, wantHeatmap) {
      for (const layer of nwpsLayers) {
          if (!map.getSource(layer.id)) continue;
          if (wantHeatmap && layer.hours.has(hours)) {
              const url = await loadNwpsFrame(nwpsFrameUrl(layer, hours), requests.signal(hours));
              if (token !== updateToken) return;
              if (url) {
                  map.getSource(layer.id).updateImage({ url });
                  // Full opacity: the PNG's own alpha channel does
                  // the transparency and edge fading; 0.85 here
                  // would re-dim it against the global layer.
                  map.setPaintProperty(layer.id, 'raster-opacity', 1.0);
                  continue;
              }
          }
          map.setPaintProperty(layer.id, 'raster-opacity', 0);
      }
  }

  function maybeAddHeatmapLayers() {
      // Needs both the style (contour-fills exists) and the bounds.
      if (!heatmapBounds || !map.getLayer('contour-fills')) {
          return;
      }
      const bounds = displayHeatmapBounds(heatmapBounds);
      const coords = [
          [bounds.west, bounds.north],
          [bounds.east, bounds.north],
          [bounds.east, bounds.south],
          [bounds.west, bounds.south],
      ];
      if (heatmapReady) {
          for (const key of ['a', 'b']) {
              const src = map.getSource(`heatmap-${key}`);
              if (src && typeof src.setCoordinates === 'function') src.setCoordinates(coords);
          }
          return;
      }
      for (const key of ['a', 'b']) {
          map.addSource(`heatmap-${key}`, {
              type: 'image',
              url: TRANSPARENT_PX,
              coordinates: coords,
          });
          map.addLayer({
              id: `heatmap-${key}`,
              type: 'raster',
              source: `heatmap-${key}`,
              paint: {
                  'raster-opacity': 0,
                  'raster-opacity-transition': { duration: 0 },
                  'raster-resampling': 'linear',
                  'raster-fade-duration': 0,
              },
          }, 'contour-fills'); // below the (empty) contour fallback
      }
      heatmapReady = true;
      renderLegend();
      if (wantsHeatmap()) {
          const contourSource = map.getSource('contours');
          if (contourSource) contourSource.setData(EMPTY_FC);
      }
      updateMap(currentIndex);
  }

  // Keep compressed blobs for playback and reverse scrubbing.
  const FRAME_CACHE_MAX = 48;
  const imageCache = new Map();

  function loadImageFrame(url, signal) {
      return loadFrameBlob(url, signal, imageCache, FRAME_CACHE_MAX, rollHeatmapBlob);
  }

  function loadFrameBlob(url, signal, cache, max, makeUrl) {
      if (cache.has(url)) {
          const cached = cache.get(url);
          cache.delete(url);
          cache.set(url, cached);
          return cached;
      }
      const promise = fetch(url, { signal })
          .then(r => {
              if (!r.ok) throw new Error(`${r.status} for ${url}`);
              return r.blob();
          })
          .then(makeUrl)
          .then(objectUrl => {
              if (!signal?.aborted) return objectUrl;
              URL.revokeObjectURL(objectUrl);
              return null;
          })
          .catch(() => null);
      cachePending(cache, url, promise, signal);
      if (cache.size > max) {
          const oldest = cache.keys().next().value;
          cache.get(oldest).then(u => u && URL.revokeObjectURL(u));
          cache.delete(oldest);
      }
      return promise;
  }

  // Playback decodes the next frame ahead into an ImageBitmap, and a
  // step copies it into the hidden layer's existing GPU texture.
  // Left to updateImage, MapLibre decodes the frame only once it's
  // asked to show it, then builds a new 17 MB texture on the main
  // thread mid-crossfade (and drops the old one without freeing
  // it), so each step waited on a decode and then hitched.
  // Decoded frames are ~17 MB each, so only DECODE_AHEAD are held,
  // and only while playing.
  const DECODE_AHEAD = 1;
  const decodedFrames = new Map(); // frame url -> Promise<ImageBitmap|null>

  function decodeFrame(frameUrl, signal) {
      let promise = decodedFrames.get(frameUrl);
      if (!promise) {
          promise = loadImageFrame(frameUrl, signal)
              .then(objectUrl => (objectUrl ? fetch(objectUrl).then(r => r.blob()) : null))
              .then(blob => (blob && typeof createImageBitmap === 'function' ? createImageBitmap(blob) : null))
              .catch(() => null);
          decodedFrames.set(frameUrl, promise);
      }
      return promise;
  }

  // Hands the frame's bitmap to the caller, who must close it.
  function takeDecodedFrame(frameUrl) {
      const promise = decodeFrame(frameUrl);
      decodedFrames.delete(frameUrl);
      return promise;
  }

  function trimDecodedFrames(keep = new Set()) {
      for (const [frameUrl, promise] of decodedFrames) {
          if (keep.has(frameUrl)) continue;
          decodedFrames.delete(frameUrl);
          promise.then(bitmap => bitmap && bitmap.close());
      }
  }

  function decodeAhead(index) {
      if (!isPlaying || !wantsHeatmap()) {
          trimDecodedFrames();
          return;
      }
      const keep = new Set();
      for (let d = 1; d <= Math.min(DECODE_AHEAD, forecastHours.length - 1); d++) {
          const hour = forecastHours[(index + d) % forecastHours.length];
          const url = hourToHeatmapFilename(hour);
          keep.add(url);
          decodeFrame(url, requests.signal(hour));
      }
      trimDecodedFrames(keep);
  }

  // Copies bitmap into the source's texture in place. Relies on
  // MapLibre 3.3.1 internals (ImageSource.texture, Texture.update),
  // so anything unexpected falls back to updateImage. Only once the
  // layer holds a full-size texture (its first frame still goes
  // through updateImage) and has no load of its own in flight,
  // which would overwrite this frame when it landed. Always closes
  // the bitmap: the texture keeps its own copy.
  function uploadHeatmapBitmap(source, bitmap) {
      if (!bitmap) return false;
      try {
          const texture = source.texture;
          if (!texture || !texture.size || typeof texture.update !== 'function' || !source.loaded()
              || texture.size[0] !== bitmap.width || texture.size[1] !== bitmap.height) {
              return false;
          }
          texture.update(bitmap);
          map.triggerRepaint();
          return true;
      } catch (err) {
          return false;
      } finally {
          bitmap.close();
      }
  }

  const heatmapFadeTransition = { 'heatmap-a': 0, 'heatmap-b': 0 };
  function setHeatmapFadeTransition(layer, ms) {
      if (heatmapFadeTransition[layer] === ms) return;
      heatmapFadeTransition[layer] = ms;
      map.setPaintProperty(layer, 'raster-opacity-transition', { duration: ms });
  }

  // Shows frame a at weightA and frame b at 1 - weightA. Fading two
  // layers both at HEATMAP_OPACITY overlaps them: midway the pair
  // covers 1 - 0.15 * 0.15 = 98% of the basemap, not 85%, so the
  // ocean flashed brighter at every step. heatmap-b draws above
  // heatmap-a, so b's opacity is its own share and a's is scaled up
  // to make up for what b covers: together they show
  // weightA * a + (1 - weightA) * b at exactly HEATMAP_OPACITY.
  // Driven per frame (transitions off) to keep that exact.
  function setHeatmapWeights(weightA) {
      const top = HEATMAP_OPACITY * (1 - weightA);
      const bottom = HEATMAP_OPACITY * weightA / (1 - top);
      for (const layer of ['heatmap-a', 'heatmap-b']) setHeatmapFadeTransition(layer, 0);
      map.setPaintProperty('heatmap-b', 'raster-opacity', top);
      map.setPaintProperty('heatmap-a', 'raster-opacity', bottom);
  }

  function setHeatmapShown(layer, weight) {
      setHeatmapWeights(layer === 'a' ? weight : 1 - weight);
  }

  // Snaps a running crossfade to its end, so its outgoing layer is
  // hidden before it's reused for a newer frame.
  function finishHeatCrossfade() {
      if (!heatCrossfade) return;
      cancelAnimationFrame(heatCrossfade.raf);
      setHeatmapShown(heatCrossfade.next, 1);
      heatCrossfade = null;
  }

  function startHeatCrossfade(next) {
      finishHeatCrossfade();
      const startedAt = performance.now();
      const step = () => {
          const t = Math.min(1, (performance.now() - startedAt) / HEATMAP_CROSSFADE_MS);
          setHeatmapShown(next, t * t * (3 - 2 * t)); // smoothstep
          if (t < 1) {
              heatCrossfade.raf = requestAnimationFrame(step);
          } else {
              heatCrossfade = null;
          }
      };
      heatCrossfade = { next, raf: requestAnimationFrame(step) };
  }

  function showHeatmapFrame(url, bitmap = null) {
      const token = ++heatmapTransitionToken;
      finishHeatCrossfade();
      // If the last frame never got to fade in, the other layer is
      // still the one on screen: load into the same hidden layer
      // again. Flipping would swap the image on the visible layer,
      // which shows as a hard jump (and skips a frame).
      const next = pendingHeatLayer || (activeHeatLayer === 'a' ? 'b' : 'a');
      const source = map.getSource(`heatmap-${next}`);

      const uploaded = uploadHeatmapBitmap(source, bitmap);
      if (!uploaded) source.updateImage({ url });

      if (!firstHeatmapFrameShown) {
          setHeatmapShown(next, 1);
          activeHeatLayer = next;
          pendingHeatLayer = null;
          firstHeatmapFrameShown = true;
          return Promise.resolve();
      }

      pendingHeatLayer = next;
      // The image source keeps drawing its old texture until the
      // new image has loaded, so wait for that (MapLibre fetches the
      // object URL and decodes it with createImageBitmap) before
      // crossfading.
      return new Promise(resolve => {
          const startedAt = performance.now();
          const fadeIn = () => {
              if (token !== heatmapTransitionToken) return resolve();
              if (!uploaded && !source.loaded() && performance.now() - startedAt < HEATMAP_LOAD_WAIT_MS) {
                  requestAnimationFrame(fadeIn);
                  return;
              }
              // One more frame so the texture is uploaded and drawn
              // (at opacity 0) before it starts to show.
              requestAnimationFrame(() => {
                  if (token !== heatmapTransitionToken) return resolve();
                  startHeatCrossfade(next);
                  activeHeatLayer = next;
                  pendingHeatLayer = null;
                  resolve();
              });
          };
          requestAnimationFrame(fadeIn);
      });
  }

  // Flat, darker gray land: recolor the basemap background and
  // hide the land-use/land-cover fills that tint it.
  function applyLandColor() {
      for (const layer of map.getStyle().layers) {
          if (layer.type === 'background') {
              map.setPaintProperty(layer.id, 'background-color', LAND_COLOR);
          } else if (layer.type === 'fill' && /landcover|landuse|park|aeroway|wood|grass/.test(layer.id)) {
              map.setLayoutProperty(layer.id, 'visibility', 'none');
          }
      }
  }

  function initializeSwellMap() {
      applyLandColor();
      addSwellLayers();
      swellLayersReady = true;
      const firstSymbolId = map.getStyle().layers.find(l => l.type === 'symbol')?.id;

      // Slot the swell stack right above the basemap's water fills,
      // so roads draw over the land mask:
      // water -> heatmap/NWPS -> contours -> swell flow ->
      // land/lake mask -> hillshade -> rivers, boundaries, roads -> labels.
      const styleLayers = map.getStyle().layers;
      let lastWaterIdx = -1;
      styleLayers.forEach((layer, i) => {
          if (layer.type === 'fill' && layer['source-layer'] === 'water') lastWaterIdx = i;
      });
      const swellStack = ['contour-fills', 'swell-flow', 'land-mask', 'lake-mask', 'hillshade']
          .filter(id => map.getLayer(id));
      const stackIds = new Set(swellStack);
      // No basemap water layer (unexpected style): slot the stack
      // just under the labels.
      const anchorId = lastWaterIdx < 0 ? firstSymbolId : styleLayers
          .slice(lastWaterIdx + 1)
          .find(layer => !stackIds.has(layer.id))?.id;
      for (const id of swellStack) map.moveLayer(id, anchorId);
      // Basemap lines styled beneath the water fills (rivers,
      // boundaries) would otherwise vanish under the land mask.
      for (const layer of styleLayers.slice(0, lastWaterIdx)) {
          if (layer.type === 'line') map.moveLayer(layer.id, anchorId);
      }
      maybeAddHeatmapLayers(); // if metadata arrived before the style
      maybeAddNwpsLayers();
      updateMap(currentIndex);
  }

  // Hover readout in the legend. In heatmap mode the value comes
  // from the nearest arrow grid point (exact height); in contour
  // fallback mode it comes from the hovered polygon's band.
  const legendReadout = document.getElementById('legendReadout');

  // Nearest swell grid point within sqrt(maxDist2) degrees.
  function nearestSwellPoint({ lng, lat }, maxDist2 = 4) {
      let best = null;
      let bestDist = maxDist2;
      for (const f of currentArrows.features) {
          const [flng, flat] = f.geometry.coordinates;
          const dlng = Math.abs(flng - lng) % 360;
          const wrapped = Math.min(dlng, 360 - dlng);
          const dist = wrapped * wrapped + (flat - lat) * (flat - lat);
          if (dist < bestDist) {
              bestDist = dist;
              best = f;
          }
      }
      return best;
  }

  map.on('mousemove', (e) => {
      if (!legendReadout || !wantsHeatmap()) return;
      const best = nearestSwellPoint(e.lngLat); // ~2 deg search radius
      legendReadout.textContent = best ? Units.heightM(best.properties.h) : '';
  });

  map.on('mousemove', 'contour-fills', (e) => {
      if (!legendReadout || wantsHeatmap()) return;
      if (!e.features || !e.features.length) return;
      const p = e.features[0].properties;
      const band = v => Units.heightM(v, { digits: Units.metric ? 1 : 0 });
      legendReadout.textContent = p.contour_max >= 20
          ? `≥ ${band(p.contour_min)}`
          : `${band(p.contour_min).replace(/ \S+$/, '')} – ${band(p.contour_max)}`;
  });
  map.on('mouseleave', 'contour-fills', () => {
      if (legendReadout && !wantsHeatmap()) legendReadout.textContent = '';
  });

  // The swell systems at the grid point nearest the cursor, as
  // [{h, p, d}], or null when there is none.
  async function swellSystemsAt(hour, lngLat) {
      const bundle = await openBundle('swell');
      if (!bundle) return null;
      const grid = await cachedFrame(`${bundle.url}#${hour}`,
          () => forecastBundles.grid(bundle, hour, SWELL_SYSTEM_VARS), null);
      if (!grid) return null;
      const cell = forecastBundles.nearestCell(grid,
          c => [1, 2, 3].some(k => grid.value(`h${k}`, c) !== null), lngLat);
      if (cell < 0) return null;
      return [1, 2, 3]
          .filter(k => grid.value(`h${k}`, cell) !== null)
          .map(k => ({ h: grid.value(`h${k}`, cell), p: grid.value(`p${k}`, cell), d: grid.value(`d${k}`, cell) }));
  }

  // Resting the cursor on the water shows the full swell reading
  // there; the individual swell systems stream in once that hour
  // of the swell bundle is cached. A short dwell keeps the popup
  // from chasing the cursor across the map.
  const SWELL_POPUP_DWELL_MS = 350;
  const arrowPopup = new maplibregl.Popup({
      closeButton: false,
      closeOnClick: false,
      offset: 14,
      maxWidth: 'none',
      className: 'swell-tip-popup',
  });
  let swellPopupTimer = null;
  function hideSwellPopup() {
      clearTimeout(swellPopupTimer);
      swellPopupTimer = null;
      arrowPopup.remove();
  }

  const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  // "WNW 290°": where the swell comes from.
  function bearingLabel(deg) {
      const d = ((Math.round(deg) % 360) + 360) % 360;
      return `${COMPASS[Math.round(d / 22.5) % 16]} ${d}&deg;`;
  }
  // The report's direction arrow (see .rp-arrow): points the way
  // the swell is travelling.
  function swellArrow(deg, tone) {
      return `<svg class="rp-arrow ${tone}" viewBox="0 0 16 16" aria-hidden="true" style="transform: rotate(${Math.round(deg)}deg);"><path d="M7 2 H9 V9 H12 L8 14 L4 9 H7 Z"/></svg>`;
  }
  const SYSTEM_TONES = ['primary', 'secondary', 'tertiary'];

  // Same shape as the charts' hover readout: the time, the headline
  // height, a key/value block, then the swell systems as rows.
  function swellTipHTML(p, systems) {
      let html =
          `<div class="readout-time">${timeDayLabel.textContent} &middot; ${timeClockLabel.textContent}</div>` +
          `<div class="readout-head">${swellArrow(p.d, 'primary')}<span class="readout-surf">${Units.heightM(p.h)}</span></div>` +
          `<div class="readout-sub"><span class="k">Period</span><span class="v">${Math.round(p.p)} s</span>` +
          `<span class="k">From</span><span class="v">${bearingLabel(p.d)}</span></div>`;
      if (systems && systems.length > 1) {
          html += `<div class="swell-tip-systems"><div class="rp-cap">Swell systems</div>` +
              systems.map((s, i) =>
                  `<div class="swell-tip-row">${swellArrow(s.d, SYSTEM_TONES[i] || 'tertiary')}` +
                  `<span>${Units.heightM(s.h)}</span><span>${Math.round(s.p)} s</span>` +
                  `<span class="dir">${bearingLabel(s.d)}</span></div>`).join('') +
              `</div>`;
      }
      return html;
  }

  function showSwellPopup(lngLat) {
      const best = nearestSwellPoint(lngLat, 1.5);
      if (!best) return;
      const p = best.properties;
      arrowPopup.setLngLat(lngLat).setHTML(swellTipHTML(p, null)).addTo(map);

      swellSystemsAt(forecastHours[currentIndex], lngLat).catch(() => null).then(systems => {
          if (!arrowPopup.isOpen() || !systems) return;
          if (systems.length > 1) arrowPopup.setHTML(swellTipHTML(p, systems));
      });
  }
  map.on('mousemove', (e) => {
      hideSwellPopup();
      // Not while dragging, nor over markers, popups or the
      // clickable spot layers.
      if (e.originalEvent.buttons) return;
      if (e.originalEvent.target !== map.getCanvas()) return;
      const interactive = ['spot-clusters', 'spot-points'].filter(id => map.getLayer(id));
      if (interactive.length && map.queryRenderedFeatures(e.point, { layers: interactive }).length) return;
      const lngLat = e.lngLat;
      swellPopupTimer = setTimeout(() => showSwellPopup(lngLat), SWELL_POPUP_DWELL_MS);
  });
  map.getCanvas().addEventListener('mouseleave', hideSwellPopup);
  map.on('movestart', hideSwellPopup);

  // --- Legend panel: layer choices ------------------------------
  const arrowsToggle = document.getElementById('arrowsToggle');
  if (storedChoice(FLOW_KEY) === 'off') {
      arrowsToggle.checked = false;
      swellFlow.setEnabled(false);
  }
  arrowsToggle.addEventListener('change', (e) => {
      swellFlow.setEnabled(e.target.checked);
      storeChoice(FLOW_KEY, e.target.checked ? 'on' : 'off');
  });

  const shadingButtons = document.querySelectorAll('[data-shading]');
  function syncShadingButtons() {
      renderLegend();
      shadingButtons.forEach(btn => {
          btn.setAttribute('aria-checked', String(btn.dataset.shading === shadingMode()));
          if (btn.dataset.shading !== 'contours') return;
          btn.disabled = !hasBands();
          btn.title = hasBands()
              ? 'Stepped height bands, one per legend color'
              : 'Height bands are not available for OpenSwells SFNO';
      });
  }
  syncShadingButtons();
  shadingButtons.forEach(btn => btn.addEventListener('click', () => {
      if (btn.dataset.shading === shadingMode()) return;
      swellRenderMode = btn.dataset.shading;
      storeChoice(SHADING_KEY, swellRenderMode);
      syncShadingButtons();
      legendReadout.textContent = '';
      updateMap(currentIndex);
  }));

  // Below lg the panel folds behind the Layers button.
  const mapLegend = document.getElementById('mapLegend');
  const legendToggle = document.getElementById('legendToggle');
  function setLegendOpen(open) {
      mapLegend.classList.toggle('is-open', open);
      legendToggle.setAttribute('aria-expanded', String(open));
  }
  legendToggle.addEventListener('click', () => setLegendOpen(!mapLegend.classList.contains('is-open')));
  map.on('click', () => setLegendOpen(false));
  map.on('dragstart', () => setLegendOpen(false));

  // Whether this run published tides.json (metadata's tide_stations).
  let tideStationsAvailable = false;
  let metadataToken = 0;

  function hideAllNwpsLayers() {
      for (const layer of nwpsLayers) {
          if (map.getLayer(layer.id)) {
              map.setPaintProperty(layer.id, 'raster-opacity', 0);
          }
      }
  }

  // Fetch metadata for the active forecast model and initialize time display.
  async function fetchMetadata(preserveHour = null) {
      const token = ++metadataToken;
      const model = activeModel;
      try {
          const response = await fetch(`${model.staticPrefix}/metadata.json`);
          if (!response.ok) {
              throw new Error(`HTTP ${response.status} fetching ${model.staticPrefix}/metadata.json`);
          }
          const metadata = await response.json();
          if (token !== metadataToken) return;
          modelHasData = true;
          if (modelUnavailableBanner) modelUnavailableBanner.hidden = true;
          if (model.id === 'noaa') {
              tideStationsAvailable = metadata.tide_stations === true;
          }
          const timestamp = new Date(metadata.timestamp);

          const [datePart, timePart] = metadata.forecast_start.split('_');
          const year = datePart.substring(0, 4);
          const month = datePart.substring(4, 6);
          const day = datePart.substring(6, 8);
          const hour = timePart.substring(0, 2);

          forecastStartTime = new Date(Date.UTC(year, month - 1, day, hour));
          runQuery = `run=${encodeURIComponent(metadata.forecast_start)}`;
          bundleFiles = metadata.bundles || {};

          // The hours this run actually published: a failed hour
          // has no frame, so the timeline skips it rather than
          // showing a gap (or, before, another run's leftover).
          if (Array.isArray(metadata.hours) && metadata.hours.length) {
              forecastHours.splice(0, forecastHours.length, ...metadata.hours);
              lastForecastHour = forecastHours[forecastHours.length - 1];
              timeSlider.max = forecastHours.length - 1;
              if (preserveHour !== null) {
                  let bestIdx = 0;
                  let bestDiff = Infinity;
                  for (let i = 0; i < forecastHours.length; i++) {
                      const diff = Math.abs(forecastHours[i] - preserveHour);
                      if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
                  }
                  currentIndex = bestIdx;
              } else {
                  currentIndex = Math.min(currentIndex, forecastHours.length - 1);
              }
              timeSlider.value = currentIndex;
          }

          // A linked hour (?t=) opens there, if this run has it.
          let appliedLinkedTime = false;
          if (preserveHour === null && linkedTime) {
              const linkedHour = (linkedTime.getTime() - forecastStartTime.getTime()) / 3600e3;
              linkedTime = null;
              if (linkedHour >= 0 && linkedHour <= lastForecastHour) {
                  let bestIdx = 0;
                  for (let i = 1; i < forecastHours.length; i++) {
                      if (Math.abs(forecastHours[i] - linkedHour) < Math.abs(forecastHours[bestIdx] - linkedHour)) bestIdx = i;
                  }
                  currentIndex = bestIdx;
                  timeSlider.value = bestIdx;
                  appliedLinkedTime = true;
              }
          }

          // Open on the present rather than the start of the run,
          // which is several hours old by the time it publishes.
          if (preserveHour === null && !appliedLinkedTime && currentIndex === 0) {
              const nowIndex = currentTimeIndex();
              if (nowIndex > 0) {
                  currentIndex = nowIndex;
                  timeSlider.value = nowIndex;
              }
          }

          if (metadata.heatmap_bounds) {
              heatmapBounds = metadata.heatmap_bounds;
              maybeAddHeatmapLayers();
          }

          hideAllNwpsLayers();
          if (Array.isArray(metadata.nwps_layers) && metadata.nwps_layers.length) {
              // One layer per grid tier; frames merge every office's
              // domain (l.domains lists the contributing WFOs/cycles).
              nwpsLayers = metadata.nwps_layers.map(l => ({
                  id: `nwps-${l.grid}`,
                  prefix: `${model.staticPrefix}/nwps_${l.grid}_`,
                  bounds: normalizeNwpsBounds(l.bounds),
                  hours: new Set(l.hours),
              }));
              maybeAddNwpsLayers();
          } else {
              nwpsLayers = [];
          }

          document.getElementById('metadataTimestamp').textContent = Number.isNaN(timestamp.getTime()) ? '' :
              new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(timestamp);
          buildTimelineTicks(); // labels need forecastStartTime
          updateTimeDisplay(forecastHours[currentIndex]);
      } catch (error) {
          if (token !== metadataToken) return;
          console.error('Error fetching metadata:', error);
          modelHasData = false;
          bundleFiles = {};
          hideAllNwpsLayers();
          nwpsLayers = [];
          hideHeatmapLayers();
          swellFlow.setGrid(null);
          currentArrows = EMPTY_FC;
          const contourSource = map.getSource('contours');
          if (contourSource) contourSource.setData(EMPTY_FC);
          document.getElementById('metadataTimestamp').textContent = '';
          if (modelUnavailableBanner && modelUnavailableText) {
              modelUnavailableText.textContent = model.id === 'sfno'
                  ? 'OpenSwells SFNO forecast data is not published on this server yet.'
                  : 'Forecast metadata is currently unavailable.';
              modelUnavailableBanner.hidden = false;
          }
      } finally {
          if (token === metadataToken) metadataLoaded = true;
      }
  }

  // Hours from the start of the run to the present, and the
  // published hour nearest to it (-1 before metadata loads or once
  // the run no longer covers the present).
  function hoursSinceRunStart() {
      return forecastStartTime ? (Date.now() - forecastStartTime.getTime()) / 3600e3 : NaN;
  }
  function currentTimeIndex() {
      const elapsed = hoursSinceRunStart();
      if (!(elapsed >= 0) || elapsed > lastForecastHour) return -1;
      let best = 0;
      for (let i = 1; i < forecastHours.length; i++) {
          if (Math.abs(forecastHours[i] - elapsed) < Math.abs(forecastHours[best] - elapsed)) best = i;
      }
      return best;
  }
  let metadataLoaded = false;
  let metadataReady = fetchMetadata();

  function selectForecastModel(nextId) {
      const next = modelById(nextId);
      if (modelSelect && modelSelect.value !== next.id) modelSelect.value = next.id;
      if (next.id === activeModel.id) return;
      const prevHour = forecastHours[currentIndex] || 0;
      activeModel = next;
      viewTouched = true;
      syncShadingButtons();

      const url = new URL(window.location.href);
      if (next.id !== 'noaa') url.searchParams.set('model', next.id);
      else url.searchParams.delete('model');
      history.replaceState(null, '', url.toString());

      metadataLoaded = false;
      stopPlayback();
      resetPrefetch();
      trimDecodedFrames();
      hideHeatmapLayers();
      hideAllNwpsLayers();
      legendReadout.textContent = '';

      metadataReady = fetchMetadata(prevHour);
      metadataReady.then(() => {
          if (modelHasData) updateMap(currentIndex);
      });
  }

  if (modelSelect) {
      modelSelect.addEventListener('change', () => selectForecastModel(modelSelect.value));
  }
  const switchToNoaaBtn = document.getElementById('switchToNoaaBtn');
  if (switchToNoaaBtn) {
      switchToNoaaBtn.addEventListener('click', () => selectForecastModel('noaa'));
  }

  const dayFormatter = new Intl.DateTimeFormat(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
  });
  const clockFormatter = new Intl.DateTimeFormat(undefined, {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
  });
  const tickFormatter = new Intl.DateTimeFormat(undefined, {
      weekday: 'short',
      day: 'numeric',
  });

  function updateTimeDisplay(hours) {
      const pct = (hours / lastForecastHour) * 100;
      timelinePlayhead.style.left = `${pct}%`;
      timelineProgress.style.width = `${pct}%`;

      if (!forecastStartTime) {
          return;
      }

      const currentTime = new Date(
          forecastStartTime.getTime() + hours * 60 * 60 * 1000
      );
      timeDayLabel.textContent = dayFormatter.format(currentTime);
      timeClockLabel.textContent = clockFormatter.format(currentTime);
      timeSlider.setAttribute('aria-valuetext',
          `${timeDayLabel.textContent} ${timeClockLabel.textContent}`);
  }

  // One tick per forecast day; a label on every other tick keeps
  // the track readable at narrow widths.
  function buildTimelineTicks() {
      timelineTicks.innerHTML = '';
      for (let hour = 24; hour < lastForecastHour; hour += 24) {
          const pct = (hour / lastForecastHour) * 100;
          const tick = document.createElement('div');
          tick.className = 'timeline-tick';
          tick.style.left = `${pct}%`;
          timelineTicks.appendChild(tick);

          if (forecastStartTime && (hour / 24) % 2 === 0) {
              const label = document.createElement('div');
              label.className = 'timeline-tick-label';
              label.style.left = `${pct}%`;
              label.textContent = tickFormatter.format(new Date(
                  forecastStartTime.getTime() + hour * 60 * 60 * 1000
              ));
              timelineTicks.appendChild(label);
          }
      }
      const elapsed = hoursSinceRunStart();
      if (elapsed > 0 && elapsed < lastForecastHour) {
          const tick = document.createElement('div');
          tick.className = 'timeline-tick timeline-tick-current';
          tick.style.left = `${(elapsed / lastForecastHour) * 100}%`;
          timelineTicks.appendChild(tick);
      }
  }
  buildTimelineTicks();

  // Parsed contour geometry can take several MiB per hour. Keep it
  // separate from hover grids, with a smaller cap on touch devices.
  const contourCache = new Map();
  const contourLimit = window.matchMedia('(pointer: coarse)').matches ? 4 : 8;
  const frameCache = new Map();

  // An absent frame (null) or a failure resolves to fallback, so a
  // missing hour clears the layer instead of breaking playback. A
  // failure's fallback is kept only for FAILED_FRAME_RETRY_MS, then
  // the frame is tried again, without playback and prefetch retrying
  // it on every tick.
  const FAILED_FRAME_RETRY_MS = 15000;
  // Hover readouts should not evict the arrow prefetch window.
  const arrowGridCache = new Map();
  function cachedFrame(key, load, fallback = EMPTY_FC, cache = frameCache, max = FRAME_CACHE_MAX, signal) {
      if (cache.has(key)) {
          const cached = cache.get(key);
          cache.delete(key);
          cache.set(key, cached); // refresh LRU position
          return cached;
      }
      const promise = Promise.resolve()
          .then(load)
          .then(frame => frame || fallback, () => {
              if (signal?.aborted) return fallback;
              setTimeout(() => {
                  if (cache.get(key) === promise) cache.delete(key);
              }, FAILED_FRAME_RETRY_MS);
              return fallback;
          });
      cachePending(cache, key, promise, signal);
      if (cache.size > max) {
          cache.delete(cache.keys().next().value);
      }
      return promise;
  }

  // Swell arrows: partition 1 of the swell bundle. The compact
  // int16 grid is what's prefetched and cached; point features are
  // built from it on demand (a few ms) and only the last few kept.
  const arrowFeatureCache = new Map();
  function loadArrowGrid(hour, signal) {
      return cachedFrame(modelCacheKey(`arrowgrid#${hour}`), async () => {
          const bundle = await openBundle('swell');
          return bundle ? forecastBundles.grid(bundle, hour, ['h1', 'p1', 'd1'], signal) : null;
      }, null, arrowGridCache, FRAME_CACHE_MAX, signal);
  }

  function loadArrows(hour, signal) {
      return cachedFrame(modelCacheKey(`arrows#${hour}`), async () => {
          const grid = await loadArrowGrid(hour, signal);
          if (!grid) return null;
          return forecastBundles.gridFeatures(grid, { h1: 'h', p1: 'p', d1: 'd' });
      }, EMPTY_FC, arrowFeatureCache, 8, signal);
  }

  function loadContours(hour, signal) {
      return cachedFrame(modelCacheKey(`contours#${hour}`), async () => {
          const bundle = await openBundle('contours');
          return bundle ? forecastBundles.documentAt(bundle, hour, signal) : null;
      }, EMPTY_FC, contourCache, contourLimit, signal);
  }

  const requests = new FrameRequests();
  const PREFETCH_CONCURRENCY = 4;
  let prefetchQueue = [];
  let prefetchActive = 0;
  let idleTimer;
  let firstFrame = true;
  let destroyed = false;

  function resetPrefetch() {
      updateToken++;
      clearTimeout(idleTimer);
      prefetchQueue = [];
      requests.retain([]);
      firstFrame = true;
  }

  function prefetchHour(hour, withHeatmap) {
      const signal = requests.signal(hour);
      const loads = [loadArrowGrid(hour, signal)];
      if (withHeatmap) {
          loads.push(loadImageFrame(hourToHeatmapFilename(hour), signal));
          for (const layer of nwpsLayers) {
              if (layer.hours.has(hour)) loads.push(loadNwpsFrame(nwpsFrameUrl(layer, hour), signal));
          }
      } else {
          loads.push(loadContours(hour, signal));
      }
      return Promise.all(loads);
  }

  function planPrefetch(index, activity) {
      clearTimeout(idleTimer);
      prefetchQueue = [];
      const withHeatmap = wantsHeatmap();
      const indices = mapActive && !modalPaused
          ? prefetchIndices(index, forecastHours.length, activity,
              navigator.connection?.saveData, withHeatmap, contourLimit)
          : [];
      const hours = indices.map(i => forecastHours[i]);
      requests.retain([forecastHours[index], ...hours]);
      return hours.map(hour => ({ hour, withHeatmap }));
  }

  function prefetchFrames(index, activity) {
      if (destroyed || !metadataLoaded || !modelHasData) return;
      prefetchQueue = planPrefetch(index, activity);
      pumpPrefetch();
      if (activity === 'initial' || activity === 'scrub') {
          idleTimer = setTimeout(() => prefetchFrames(index, 'idle'), 1500);
      }
  }

  function pumpPrefetch() {
      while (prefetchActive < PREFETCH_CONCURRENCY && prefetchQueue.length) {
          const { hour, withHeatmap } = prefetchQueue.shift();
          prefetchActive++;
          prefetchHour(hour, withHeatmap).catch(() => null).then(() => {
              prefetchActive--;
              pumpPrefetch();
          });
      }
  }

  let currentArrows = EMPTY_FC; // drives the hover readout
  let updateToken = 0;
  async function updateMap(index, scrub = false) {
      // Frame URLs carry the run (runUrl), so wait until it's known.
      // A frame-0 request made before then follows the timeline to
      // wherever fetchMetadata opened it (the present).
      const early = !metadataLoaded;
      await metadataReady;
      if (destroyed || !modelHasData) return;
      if (early && index === 0) index = currentIndex;
      index = Math.min(index, forecastHours.length - 1);
      currentIndex = index;
      const hours = forecastHours[index];
      updateTimeDisplay(hours);
      if (!isPlaying) scheduleUrlSync();

      const token = ++updateToken;
      const activity = () => {
          if (isPlaying) return 'play';
          if (scrub) return 'scrub';
          return firstFrame ? 'initial' : 'idle';
      };
      // Stop obsolete work immediately. Start new speculative requests
      // only once the current frame has loaded.
      planPrefetch(index, activity());
      const signal = requests.signal(hours);
      const wantHeatmap = wantsHeatmap();
      let heatShown = null;
      const heatFrame = hourToHeatmapFilename(hours);
      let [heatUrl, heatBitmap, arrows, arrowGrid] = await Promise.all([
          wantHeatmap ? loadImageFrame(heatFrame, signal) : null,
          // Already decoded during playback; decoded here otherwise.
          wantHeatmap ? takeDecodedFrame(heatFrame) : null,
          loadArrows(hours, signal),
          loadArrowGrid(hours, signal),
      ]);
      // Contours are the fallback when an hour has no heatmap.
      let contours = null;
      if (token === updateToken && (!wantHeatmap || !heatUrl)) {
          contours = await loadContours(hours, signal);
      }
      if (token !== updateToken || !swellLayersReady || !heatUrl) {
          if (heatBitmap) heatBitmap.close();
          heatBitmap = null;
      }
      if (token !== updateToken) return; // superseded by a newer frame

      currentArrows = arrows;
      // Don't gate this on map.isStyleLoaded(): it reports false
      // whenever the style has pending work (tiles still streaming
      // in on first load), which silently dropped the first frame.
      // setData/updateImage on our own sources are safe regardless.
      if (swellLayersReady) {
          swellFlow.setGrid(arrowGrid);
          const contourSource = map.getSource('contours');
          if (contourSource) contourSource.setData(contours || EMPTY_FC);
          if (wantHeatmap && heatUrl) {
              heatShown = showHeatmapFrame(heatUrl, heatBitmap);
          } else if (wantHeatmap) {
              // missing frame: hide the stale image, contours took over
              hideHeatmapLayers();
          } else {
              hideHeatmapLayers();
          }
          // Nearshore overlays follow the global frame. Runs after
          // hideHeatmapLayers so a covered hour can still show its
          // regional frame over the contour fallback.
          await updateNwpsFrames(hours, token, wantHeatmap);
          if (token !== updateToken) return;
      }
      prefetchFrames(index, activity());
      firstFrame = false;
      decodeAhead(index);
      await heatShown;
  }

  function stepForward() {
      const nextIndex = (currentIndex + 1) % forecastHours.length;
      timeSlider.value = nextIndex;
      return updateMap(nextIndex);
  }

  // Playback holds each frame for PLAYBACK_MS_PER_HOUR per forecast
  // hour until the next frame, so the swell moves at one steady speed
  // when the run switches from hourly to 3-hourly (or 6-hourly) steps.
  // It never steps before the previous frame has started to show: a
  // fixed interval kept replacing frames that were still loading, so
  // playback stuttered whenever a frame took longer to decode.
  const PLAYBACK_MS_PER_HOUR = 300;
  function playbackStepMs(index) {
      const here = forecastHours[index];
      const next = forecastHours[index + 1];
      // The wrap back to the first frame counts as a single hour.
      const gap = next === undefined || next <= here ? 1 : next - here;
      return PLAYBACK_MS_PER_HOUR * gap;
  }
  let playbackToken = 0;
  async function runPlayback() {
      const token = ++playbackToken;
      let lastStep = performance.now();
      while (isPlaying && token === playbackToken) {
          const wait = playbackStepMs(currentIndex) - (performance.now() - lastStep);
          if (wait > 0) await new Promise(r => window.setTimeout(r, wait));
          if (!isPlaying || token !== playbackToken) return;
          lastStep = performance.now();
          await stepForward();
      }
  }

  function stopPlayback() {
      if (!isPlaying) return;
      playbackToken++;
      isPlaying = false;
      prefetchFrames(currentIndex, 'idle');
      trimDecodedFrames();
      syncPlayButton();
      viewTouched = true;
      scheduleUrlSync();
  }

  // --- Linkable view ------------------------------------------------------
  // The address bar follows the view (?lat=&lng=&z=), the hour when it is
  // off "now" (?t=) and the model, so a reload or a copied URL opens the
  // same map; the last view is also remembered for the next visit.
  function viewTime() {
      if (!forecastStartTime) return linkedTime;
      if (currentIndex === currentTimeIndex()) return null;
      const hours = forecastHours[currentIndex];
      return Number.isFinite(hours) ? new Date(forecastStartTime.getTime() + hours * 3600e3) : null;
  }
  function currentView() {
      const c = map.getCenter();
      return { lat: c.lat, lng: c.lng, zoom: map.getZoom() };
  }
  let urlSyncTimer = 0;
  let viewTouched = parseMapUrl(window.location.search).view !== null;
  function syncUrl() {
      urlSyncTimer = 0;
      // Only while the map is the page (not under Favorites), and only
      // once the view or hour has moved from what the page opened on.
      if (!mapActive || window.location.pathname !== '/map' || !viewTouched) return;
      const search = mapSearch(window.location.search, currentView(), viewTime(), activeModel.id);
      if (search !== window.location.search) {
          history.replaceState(history.state, '', window.location.pathname + search + window.location.hash);
      }
  }
  function scheduleUrlSync() {
      clearTimeout(urlSyncTimer);
      urlSyncTimer = setTimeout(syncUrl, 250);
  }
  map.on('moveend', () => {
      const view = currentView();
      // MapLibre also reports the opening view as a move; that isn't one.
      const moved = Math.abs(view.lat - startView.lat) > 1e-6 || Math.abs(view.lng - startView.lng) > 1e-6 || Math.abs(view.zoom - startView.zoom) > 1e-3;
      if (!moved && !viewTouched) return;
      viewTouched = true;
      storeView(view);
      scheduleUrlSync();
  });
  function shareUrl() {
      const params = new URLSearchParams(window.location.search);
      // The shared link is the view itself, not the spot it may have
      // opened on (which would fly the recipient back to it).
      params.delete('spot');
      params.delete('buoy');
      return `${window.location.origin}/map${mapSearch(`?${params}`, currentView(), viewTime(), activeModel.id)}`;
  }

  function syncPlayButton() {
      playButton.innerHTML = isPlaying ? PAUSE_ICON : PLAY_ICON;
      playButton.title = isPlaying ? 'Pause forecast (Space)' : 'Play forecast (Space)';
      playButton.setAttribute('aria-label', isPlaying ? 'Pause forecast' : 'Play forecast');
  }

  const PLAY_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  const PAUSE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M6 4h4v16H6V4zm8 0h4v16h-4V4z"/></svg>';

  playButton.addEventListener('click', () => {
      if (destroyed || !metadataLoaded || !modelHasData) return;
      if (isPlaying) return stopPlayback();
      isPlaying = true;
      syncPlayButton();
      prefetchFrames(currentIndex, 'play');
      decodeAhead(currentIndex);
      runPlayback();
  });

  // Space plays and pauses from anywhere that isn't a control of
  // its own (a focused button or field keeps its Space).
  document.addEventListener('keydown', (event) => {
      if (event.key !== ' ' || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      const el = document.activeElement;
      if (el && el !== timeSlider && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'IFRAME'].includes(el.tagName))) return;
      if (document.getElementById('forecastModal').classList.contains('is-open')) return;
      event.preventDefault();
      playButton.click();
  });

  // The time readout jumps back to the present.
  document.getElementById('timeNow').addEventListener('click', () => {
      const index = currentTimeIndex();
      if (index < 0) return;
      stopPlayback();
      timeSlider.value = index;
      updateMap(index);
  });

  // Keyboard (arrow keys step one published hour).
  timeSlider.addEventListener('input', (event) => {
      const index = parseInt(event.target.value, 10);
      viewTouched = true;
      stopPlayback();
      updateMap(index, true);
  });

  // Timeline scrubbing. The playhead is placed by forecast hour,
  // and hours are hourly to 120 then 3-hourly, so the cursor's x is
  // mapped to an hour and then to the nearest published one — the
  // playhead stays under the pointer across the whole track.
  const timelineTrack = document.getElementById('timelineTrack');
  let scrubPointerId = null;
  let scrubClientX = 0;
  let scrubFrame = 0;

  function indexAtClientX(clientX) {
      const rect = timelineTrack.getBoundingClientRect();
      const fraction = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
      const target = fraction * lastForecastHour;
      // forecastHours is sorted: binary search the first >= target.
      let lo = 0;
      let hi = forecastHours.length - 1;
      while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (forecastHours[mid] < target) lo = mid + 1;
          else hi = mid;
      }
      if (lo > 0 && target - forecastHours[lo - 1] < forecastHours[lo] - target) lo--;
      return lo;
  }

  function scrubTo(clientX) {
      const index = indexAtClientX(clientX);
      if (index === currentIndex && Number(timeSlider.value) === index) return;
      viewTouched = true;
      timeSlider.value = index;
      currentIndex = index;
      updateTimeDisplay(forecastHours[index]); // move the playhead now
      updateMap(index, true);
  }

  timelineTrack.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault(); // no text selection or native drag
      stopPlayback();
      scrubPointerId = event.pointerId;
      timelineTrack.setPointerCapture(event.pointerId);
      timeSlider.focus({ preventScroll: true });
      scrubTo(event.clientX);
  });
  timelineTrack.addEventListener('pointermove', (event) => {
      if (event.pointerId !== scrubPointerId) return;
      // One update per animation frame, at the latest position.
      scrubClientX = event.clientX;
      if (!scrubFrame) {
          scrubFrame = requestAnimationFrame(() => {
              scrubFrame = 0;
              if (scrubPointerId !== null) scrubTo(scrubClientX);
          });
      }
  });
  const endScrub = (event) => {
      if (event.pointerId !== scrubPointerId) return;
      scrubPointerId = null;
      if (scrubFrame) {
          cancelAnimationFrame(scrubFrame);
          scrubFrame = 0;
      }
      if (event.type === 'pointerup') scrubTo(event.clientX);
  };
  timelineTrack.addEventListener('pointerup', endScrub);
  timelineTrack.addEventListener('pointercancel', endScrub);

  if (map.isStyleLoaded()) {
      initializeSwellMap();
  } else {
      map.once('load', initializeSwellMap);
  }

  function tideDate(t) {
      return new Date(t.replace(' ', 'T') + 'Z');
  }

  function tidePopupHTML(st) {
      const now = Date.now();
      const preds = (st.predictions || []).map(e => ({ t: tideDate(e.t).getTime(), v: parseFloat(e.v) }));
      const obs = (st.observations || []).map(e => ({ t: tideDate(e.t).getTime(), v: parseFloat(e.v) }));

      let html = `<div class="w-[250px]">
          <div class="text-[13px] font-medium text-white leading-snug mb-1 pr-4">${st.name || 'Tide station'}</div>
          <div class="mono text-[10px] text-[#a6aab2] mb-2">TIDE ${st.id} &middot; MLLW</div>`;

      if (preds.length < 2) {
          return html + '<div class="text-xs text-[#a6aab2]">No predictions available.</div></div>';
      }

      // current level + trend from the two predictions around now
      let i = preds.findIndex(p => p.t > now);
      if (i < 1) i = 1;
      const before = preds[i - 1], after = preds[Math.min(i, preds.length - 1)];
      const frac = after.t > before.t ? (now - before.t) / (after.t - before.t) : 0;
      const level = before.v + (after.v - before.v) * Math.max(0, Math.min(1, frac));
      const rising = after.v >= before.v;

      // next local extremum after now
      let extremum = null;
      for (let k = Math.max(i, 1); k < preds.length - 1; k++) {
          const isMax = preds[k].v >= preds[k - 1].v && preds[k].v >= preds[k + 1].v;
          const isMin = preds[k].v <= preds[k - 1].v && preds[k].v <= preds[k + 1].v;
          if (preds[k].t > now && (isMax || isMin)) {
              extremum = { ...preds[k], kind: isMax ? 'High' : 'Low' };
              break;
          }
      }
      const fmtTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
      html += `<div class="text-xs text-white font-semibold">${Units.heightM(level)} &middot; ${rising ? 'rising' : 'falling'}</div>`;
      if (extremum) {
          html += `<div class="text-[11px] text-[#b7bac1] mt-0.5">${extremum.kind} ${Units.heightM(extremum.v)} at ${fmtTime.format(new Date(extremum.t))}</div>`;
      }

      // sparkline: last 24h observed (gray) + next 48h predicted (teal)
      const t0 = now - 24 * 3600e3, t1 = now + 48 * 3600e3;
      const window_ = { obs: obs.filter(p => p.t >= t0 && p.t <= now), preds: preds.filter(p => p.t >= t0 && p.t <= t1) };
      const all = window_.obs.concat(window_.preds);
      if (all.length > 1) {
          const W = 250, H = 56, PAD = 4;
          const vMin = Math.min(...all.map(p => p.v)), vMax = Math.max(...all.map(p => p.v));
          const xOf = t => ((t - t0) / (t1 - t0)) * W;
          const yOf = v => vMax === vMin ? H / 2 : PAD + (1 - (v - vMin) / (vMax - vMin)) * (H - 2 * PAD);
          const line = pts => pts.map((p, j) => `${j ? 'L' : 'M'}${xOf(p.t).toFixed(1)} ${yOf(p.v).toFixed(1)}`).join(' ');
          const nowX = xOf(now).toFixed(1);
          html += `<svg width="${W}" height="${H}" class="mt-2" style="display:block;">
              <line x1="${nowX}" y1="0" x2="${nowX}" y2="${H}" stroke="#1e3a8a" stroke-dasharray="3,3"/>
              ${window_.obs.length > 1 ? `<path d="${line(window_.obs.filter((_, j) => j % 5 === 0))}" fill="none" stroke="#a6aab2" stroke-width="1"/>` : ''}
              <path d="${line(window_.preds)}" fill="none" stroke="#15a3a3" stroke-width="1.5"/>
              <circle cx="${nowX}" cy="${yOf(level).toFixed(1)}" r="2.5" fill="#fff"/>
          </svg>
          <div class="mono text-[9px] text-[#8b9099] mt-1">-24H &middot; NOW &middot; +48H</div>`;
      }
      return html + '</div>';
  }

  async function loadTideStations() {
      try {
          await metadataReady;
          // Skip the fetch (an expected 404) when the run has no
          // station file.
          if (!tideStationsAvailable) return;
          const response = await fetch(runUrl('/static/tides.json'));
          if (!response.ok) return;
          const payload = await response.json();
          for (const st of payload.stations || []) {
              if (typeof st.lat !== 'number' || typeof st.lon !== 'number') continue;
              const el = document.createElement('div');
              el.className = 'tide-marker';
              el.title = `${st.name || st.id} tide station`;
              const dot = document.createElement('div');
              dot.className = 'tide-marker-dot';
              el.appendChild(dot);

              const popup = new maplibregl.Popup({ offset: 12, maxWidth: '300px' });
              // Build the popup lazily so "now" is fresh on open
              popup.on('open', () => popup.setHTML(tidePopupHTML(st)));
              new maplibregl.Marker({ element: el })
                  .setLngLat([st.lon, st.lat])
                  .setPopup(popup)
                  .addTo(map);
          }
      } catch (error) {
          console.warn('Tide stations unavailable:', error);
      }
  }

  // --- Surf zones: NWS beach forecasts (/api/beaches) -----------
  // A green marker at each zone's centroid. Clicking opens the
  // parsed SRF report in a popup and outlines that one zone; the
  // outline clears when the popup closes, so only the selected
  // zone is ever drawn.
  const RIP_COLORS = { low: '#6fcf97', moderate: '#e2b86b', high: '#e06c75' };
  const ripColor = risk => RIP_COLORS[(risk || '').toLowerCase().split(' ')[0]] || '#a6aab2';

  function ensureSurfOutlineLayer() {
      if (map.getSource('surf-zone-outline')) return;
      map.addSource('surf-zone-outline', { type: 'geojson', data: EMPTY_FC });
      map.addLayer({
          id: 'surf-zone-outline-line',
          type: 'line',
          source: 'surf-zone-outline',
          paint: { 'line-color': '#6fcf97', 'line-width': 2, 'line-opacity': 0.9 }
      });
  }
  function showSurfOutline(geometry) {
      ensureSurfOutlineLayer();
      map.getSource('surf-zone-outline').setData({ type: 'Feature', geometry, properties: {} });
  }
  function clearSurfOutline() {
      const src = map.getSource('surf-zone-outline');
      if (src) src.setData(EMPTY_FC);
  }

  function surfPopupHTML(zone, detail) {
      const escAttr = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
      // name goes through a data attribute so quotes in zone names
      // can't break out of the inline handler
      const actions = `
          <div class="buoy-popup-actions" style="margin-top: 10px;">
              <button class="toolbar-button" data-zone="${zone.zoneId}" data-name="${escAttr(zone.zoneName)}"
                  onclick="openBeach(this.dataset.zone, this.dataset.name)">Full forecast</button>
          </div>`;
      let html = `
      <div class="buoy-popup">
          <div class="buoy-popup-name">${zone.zoneName}</div>
          <div class="buoy-popup-meta"><span class="search-badge search-badge-beach">Beach</span><span class="buoy-popup-id">${zone.zoneId} &middot; NWS ${zone.office}</span></div>`;
      if (!detail) {
          return html + '<div class="surf-popup-loading">Loading forecast&hellip;</div>' + actions + '</div>';
      }
      for (const h of detail.headlines || []) {
          html += `<div class="surf-popup-headline">${h}</div>`;
      }
      detail.periods.slice(0, 3).forEach((p, i) => {
          html += `<div class="surf-popup-period">
              <div class="surf-popup-period-name">${p.name}</div>`;
          if (p.ripRisk) html += `<div class="surf-popup-row"><span class="k">Rip current</span><span class="v" style="color: ${ripColor(p.ripRisk)};">${p.ripRisk}</span></div>`;
          if (p.surfHeight) html += `<div class="surf-popup-row"><span class="k">Surf</span><span class="v">${p.surfHeight}</span></div>`;
          if (p.waterTemp) html += `<div class="surf-popup-row"><span class="k">Water</span><span class="v">${p.waterTemp}</span></div>`;
          if (p.winds) html += `<div class="surf-popup-row"><span class="k">Wind</span><span class="v">${p.winds}</span></div>`;
          if (p.remarks && !/^none\.?$/i.test(p.remarks)) {
              html += `<div class="surf-popup-remarks">${p.remarks}</div>`;
          }
          // tides get long; show them for the first period only
          if (i === 0 && p.tides && p.tides.length) {
              html += `<div class="surf-popup-tides">${p.tides.slice(0, 4).join('<br>')}</div>`;
          }
          html += '</div>';
      });
      return html + actions + '</div>';
  }

  const surfZoneDetails = new Map();
  async function surfZoneDetail(zoneId) {
      if (surfZoneDetails.has(zoneId)) return surfZoneDetails.get(zoneId);
      try {
          const response = await fetch(`/api/beach/${encodeURIComponent(zoneId)}`);
          if (!response.ok) return null;
          const detail = await response.json();
          surfZoneDetails.set(zoneId, detail);
          return detail;
      } catch (error) {
          console.warn('Surf zone detail unavailable:', error);
          return null;
      }
  }

  async function loadSurfZones() {
      try {
          const response = await fetch('/api/beaches');
          if (!response.ok) return;
          const zones = await response.json();
          for (const z of zones) {
              if (typeof z.lat !== 'number' || typeof z.lon !== 'number') continue;
              const el = document.createElement('div');
              el.className = 'surf-marker';
              el.title = `${z.zoneName} beach forecast`;
              const dot = document.createElement('div');
              dot.className = 'surf-marker-dot';
              el.appendChild(dot);

              const popup = new maplibregl.Popup({ offset: 12, maxWidth: '300px' });
              popup.on('open', async () => {
                  popup.setHTML(surfPopupHTML(z, null));
                  const detail = await surfZoneDetail(z.zoneId);
                  if (!popup.isOpen()) return;
                  if (detail) {
                      popup.setHTML(surfPopupHTML(z, detail));
                      if (detail.geometry) showSurfOutline(detail.geometry);
                  }
              });
              popup.on('close', clearSurfOutline);
              new maplibregl.Marker({ element: el })
                  .setLngLat([z.lon, z.lat])
                  .setPopup(popup)
                  .addTo(map);
          }
      } catch (error) {
          console.warn('Surf zones unavailable:', error);
      }
  }

  // --- Surf spots: ~6k named breaks (/api/spots) ----------------
  // Too many for DOM markers, so they render as a clustered WebGL
  // circle layer. Clicking a spot opens a popup whose button loads
  // the model forecast page in the shared modal iframe.
  const SPOT_COLOR = '#f4a967';

  function spotPopupHTML(p) {
      const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
      return `
      <div class="buoy-popup">
          <div class="buoy-popup-name">${esc(p.name)}</div>
          <div class="buoy-popup-meta"><span class="search-badge search-badge-beach">Beach</span><span class="buoy-popup-id">${esc(p.region || 'SURF SPOT')}</span></div>
          <div class="buoy-popup-actions">
              <button class="toolbar-button" data-spot="${esc(p.id)}" data-name="${esc(p.name)}"
                  onclick="openSpot(this.dataset.spot, this.dataset.name)">View forecast</button>
              <button class="favorite-btn" data-spot-id="${esc(p.id)}"
                  onclick="toggleSpotFavorite(this.dataset.spotId)" aria-label="Add to favorites" aria-pressed="false" title="Add to favorites"></button>
          </div>
      </div>`;
  }

  function addSpotLayers(fc) {
      if (map.getSource('surf-spots')) return;
      map.addSource('surf-spots', {
          type: 'geojson', data: fc,
          cluster: true, clusterMaxZoom: 8, clusterRadius: 42
      });
      map.addLayer({
          id: 'spot-clusters', type: 'circle', source: 'surf-spots',
          filter: ['has', 'point_count'],
          paint: {
              'circle-color': SPOT_COLOR,
              'circle-opacity': 0.8,
              'circle-radius': ['step', ['get', 'point_count'], 9, 25, 13, 100, 17],
              'circle-stroke-width': 1.5,
              'circle-stroke-color': 'rgba(255, 255, 255, 0.9)'
          }
      });
      map.addLayer({
          id: 'spot-points', type: 'circle', source: 'surf-spots',
          filter: ['!', ['has', 'point_count']],
          paint: {
              'circle-color': SPOT_COLOR,
              'circle-radius': 5,
              'circle-stroke-width': 1.5,
              'circle-stroke-color': 'rgba(255, 255, 255, 0.95)'
          }
      });
      // Cluster counts reuse a font the basemap style already
      // loads, since only its own glyphs are guaranteed to exist.
      const symbolLayer = map.getStyle().layers.find(
          l => l.type === 'symbol' && l.layout && l.layout['text-font']);
      if (symbolLayer) {
          map.addLayer({
              id: 'spot-cluster-count', type: 'symbol', source: 'surf-spots',
              filter: ['has', 'point_count'],
              layout: {
                  'text-field': ['get', 'point_count_abbreviated'],
                  'text-font': symbolLayer.layout['text-font'],
                  'text-size': 10,
                  'text-allow-overlap': true
              },
              paint: { 'text-color': '#1b1c1f' }
          });
      }

      map.on('click', 'spot-clusters', (e) => {
          const f = map.queryRenderedFeatures(e.point, { layers: ['spot-clusters'] })[0];
          if (!f) return;
          map.easeTo({ center: f.geometry.coordinates, zoom: map.getZoom() + 2 });
      });
      map.on('click', 'spot-points', (e) => {
          const f = e.features && e.features[0];
          if (!f) return;
          new maplibregl.Popup({ offset: 10, maxWidth: '280px' })
              .setLngLat(f.geometry.coordinates.slice())
              .setHTML(spotPopupHTML(f.properties))
              .addTo(map);
      });
      for (const layer of ['spot-clusters', 'spot-points']) {
          map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
          map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
      }
  }


  function updateFavoriteButton(button) {
    const isFavorite = button.dataset.spotId
      ? userSpots.includes(button.dataset.spotId)
      : userBuoys.includes(button.dataset.stationId);
    button.textContent = "";
    button.setAttribute("aria-pressed", String(isFavorite));
    button.title = isFavorite ? "Remove from favorites" : "Add to favorites";
    button.setAttribute("aria-label", button.title);
    button.classList.toggle("is-favorite", isFavorite);
  }

  const favObserver = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
      mutation.addedNodes.forEach((node) => {
        if (node.nodeType === 1) {
          const favButtons = node.getElementsByClassName("favorite-btn");
          Array.from(favButtons).forEach(updateFavoriteButton);
        }
      });
    });
  });
  favObserver.observe(document.body, { childList: true, subtree: true });

  function createPopupContent(buoy) {
    const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
    return `
      <div class="buoy-popup">
        <div class="buoy-popup-name">${esc(buoy.name)}</div>
        <div class="buoy-popup-meta"><span class="search-badge search-badge-buoy">Buoy</span><span class="buoy-popup-id">${esc(buoy.stationId)}</span></div>
        <div class="buoy-popup-actions">
          <button onclick="openForecast('${esc(buoy.stationId)}')" class="toolbar-button">View forecast</button>
          <button id="fav-${esc(buoy.stationId)}" onclick="toggleFavorite('${esc(buoy.stationId)}')" data-station-id="${esc(buoy.stationId)}" class="favorite-btn" aria-label="Add to favorites" aria-pressed="false" title="Add to favorites"></button>
        </div>
      </div>`;
  }

  function buoyMatch(buoy) {
    return {
      type: "buoy",
      id: buoy.stationId,
      name: buoy.name,
      sub: buoy.stationId,
      lat: buoy.latitude,
      lon: buoy.longitude,
      buoy,
    };
  }

  function spotMatch(spot) {
    return {
      type: "spot",
      id: spot.id,
      name: spot.name,
      sub: spot.region || "",
      lat: spot.lat,
      lon: spot.lon,
      region: spot.region || "",
    };
  }

  function plotBuoys() {
    if (buoysPlotted || !buoyData.length) return;
    buoysPlotted = true;
    buoyData.forEach((buoy) => {
      const el = document.createElement("div");
      el.className = "buoy-marker";
      el.id = `buoymarker-${buoy.stationId}`;
      el.title = buoy.name;
      const dot = document.createElement("div");
      dot.className = "buoy-marker-dot";
      el.appendChild(dot);

      const popup = new maplibregl.Popup({ offset: 14, maxWidth: "280px" }).setHTML(createPopupContent(buoy));
      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([buoy.longitude, buoy.latitude])
        .setPopup(popup)
        .addTo(map);
      popupMap.set(buoy.stationId, marker);
      el._marker = marker;
    });
    refreshFavoriteMapMarkers();

    const requestedBuoyID = new URLSearchParams(window.location.search).get("buoy");
    const requestedBuoy = requestedBuoyID && buoyData.find((b) => b.stationId === requestedBuoyID);
    if (requestedBuoy) {
      const show = () => focusMatch(buoyMatch(requestedBuoy));
      if (map.isStyleLoaded()) show();
      else map.once("load", show);
    }
  }

  function plotSpots() {
    if (spotsPlotted || !spotData.length) return;
    spotsPlotted = true;
    refreshFavoriteMapMarkers();
    const fc = {
      type: "FeatureCollection",
      features: spotData
        .filter((s) => typeof s.lat === "number" && typeof s.lon === "number")
        .map((s) => ({
          type: "Feature",
          geometry: { type: "Point", coordinates: [s.lon, s.lat] },
          properties: { id: s.id, name: s.name, region: s.region || "" },
        })),
    };
    if (map.isStyleLoaded()) addSpotLayers(fc);
    else map.once("load", () => addSpotLayers(fc));

    const requestedSpotID = new URLSearchParams(window.location.search).get("spot");
    if (requestedSpotID) {
      const requestedSpot = spotData.find((s) => s.id === requestedSpotID);
      if (requestedSpot && typeof requestedSpot.lat === "number" && typeof requestedSpot.lon === "number") {
        map.flyTo({ center: [requestedSpot.lon, requestedSpot.lat], zoom: 11 });
        new maplibregl.Popup({ offset: 10, maxWidth: "280px" })
          .setLngLat([requestedSpot.lon, requestedSpot.lat])
          .setHTML(spotPopupHTML(requestedSpot))
          .addTo(map);
      }
    }
  }

  function favoriteMarkerElement(match) {
    const el = document.createElement("div");
    el.className = `favorite-map-marker favorite-star-${match.type === "buoy" ? "buoy" : "beach"}`;
    el.title = `Favorite: ${match.name}`;
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    el.setAttribute("aria-label", `Open favorite ${match.name}`);
    el.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2.8 2.85 5.78 6.38.93-4.62 4.5 1.09 6.36L12 17.4l-5.7 3 1.09-6.37-4.62-4.5 6.38-.93L12 2.8Z" fill="currentColor" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    const open = (event) => {
      event.stopPropagation();
      focusMatch(match);
    };
    el.addEventListener("click", open);
    el.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open(event);
      }
    });
    return el;
  }

  function refreshFavoriteMapMarkers() {
    favoriteMapMarkers.forEach((marker) => marker.remove());
    favoriteMapMarkers.clear();
    document.querySelectorAll(".buoy-marker.has-favorite-overlay").forEach((m) => m.classList.remove("has-favorite-overlay"));

    const favoriteMatches = [
      ...userBuoys.map((id) => buoyData.find((b) => b.stationId === id)).filter(Boolean).map(buoyMatch),
      ...userSpots.map((id) => spotData.find((s) => s.id === id)).filter(Boolean).map(spotMatch),
    ];

    favoriteMatches.forEach((match) => {
      if (!Number.isFinite(match.lon) || !Number.isFinite(match.lat)) return;
      if (match.type === "buoy") {
        document.getElementById(`buoymarker-${match.id}`)?.classList.add("has-favorite-overlay");
      }
      const marker = new maplibregl.Marker({ element: favoriteMarkerElement(match) })
        .setLngLat([match.lon, match.lat])
        .addTo(map);
      favoriteMapMarkers.set(`${match.type}:${match.id}`, marker);
    });

    document.querySelectorAll(".favorite-btn").forEach(updateFavoriteButton);
  }

  function focusMatch(match) {
    if (match.type === "buoy") {
      const marker = popupMap.get(match.id);
      if (marker) {
        if (marker.getPopup() && !marker.getPopup().isOpen()) marker.togglePopup();
        map.easeTo({ center: [match.lon, match.lat], zoom: 4, offset: [0, -100], duration: 0 });
      } else if (Number.isFinite(match.lon) && Number.isFinite(match.lat)) {
        map.easeTo({ center: [match.lon, match.lat], zoom: 4, offset: [0, -100], duration: 0 });
      }
      return;
    }

    const spot = spotData.find((s) => s.id === match.id);
    const name = match.name || spot?.name || match.id;
    const region = match.region || spot?.region || "";
    map.easeTo({ center: [match.lon, match.lat], zoom: 9.5, offset: [0, -100], duration: 0 });
    new maplibregl.Popup({ offset: 10, maxWidth: "280px" })
      .setLngLat([match.lon, match.lat])
      .setHTML(spotPopupHTML({ id: match.id, name, region }))
      .addTo(map);
  }


  loadTideStations();
  loadSurfZones();

  return {
    setActive(active) {
      mapActive = active;
      applyPauseState();
      if (active) {
        requestAnimationFrame(() => map.resize());
      }
    },
    setPausedForModal(paused) {
      modalPaused = paused;
      applyPauseState();
    },
    syncFavorites(nextBuoys, nextSpots) {
      userBuoys = nextBuoys || [];
      userSpots = nextSpots || [];
      refreshFavoriteMapMarkers();
    },
    setCatalog(nextBuoys, nextSpots) {
      if (nextBuoys && nextBuoys.length) {
        buoyData = nextBuoys;
        plotBuoys();
      }
      if (nextSpots && nextSpots.length) {
        spotData = nextSpots;
        plotSpots();
      }
      refreshFavoriteMapMarkers();
    },
    focusMatch,
    shareUrl,
    destroy() {
      favObserver.disconnect();
      destroyed = true;
      stopPlayback();
      clearTimeout(urlSyncTimer);
      resetPrefetch();
      for (const cache of [imageCache, nwpsImageCache]) {
        for (const promise of cache.values()) promise.then(url => url && URL.revokeObjectURL(url));
        cache.clear();
      }
      map.remove();
    },
  };
}
