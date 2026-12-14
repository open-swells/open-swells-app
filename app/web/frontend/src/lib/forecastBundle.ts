// Reader for the pipeline's forecast bundles (pipeline/bundle.py): one file
// per map product per run, fetched an hour at a time with HTTP Range
// requests. Layout: "OSB1", uint32 LE header length, JSON header, then
// gzip chunks back to back, hour-major, in header.vars order.

export interface BundleVar {
  name: string;
  scale: number;
}

export interface BundleHeader {
  hours: number[];
  vars: BundleVar[];
  chunks: number[];
  lat: number[];
  lon: number[];
  nodata: number;
}

export interface OpenedBundle {
  url: string;
  header: BundleHeader;
  offsets: number[];
  hourAt: Map<number, number>;
  varAt: Map<string, number>;
}

export interface BundleGrid {
  lat: number[];
  lon: number[];
  cells: number;
  value(name: string, cell: number): number | null;
}

export function createForecastBundles(fetchImpl: typeof fetch = fetch) {
  const HEADER_PROBE_BYTES = 32768;

  async function fetchRange(url: string, start: number, end: number, signal?: AbortSignal): Promise<ArrayBuffer> {
    const response = await fetchImpl(url, { signal, headers: { Range: `bytes=${start}-${end}` } });
    if (response.status !== 206 && response.status !== 200) {
      throw new Error(`${response.status} for ${url}`);
    }
    const buffer = await response.arrayBuffer();
    return response.status === 200 ? buffer.slice(start, end + 1) : buffer;
  }

  async function gunzip(bytes: Uint8Array): Promise<ArrayBuffer> {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer();
  }

  async function readHeader(url: string): Promise<OpenedBundle> {
    let buffer = await fetchRange(url, 0, HEADER_PROBE_BYTES - 1);
    const magic = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength)));
    if (buffer.byteLength < 8 || magic !== 'OSB1') {
      throw new Error(`${url} is not a forecast bundle`);
    }
    const length = new DataView(buffer).getUint32(4, true);
    if (8 + length > buffer.byteLength) {
      buffer = await fetchRange(url, 0, 8 + length - 1);
    }
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, length))) as BundleHeader;
    const offsets: number[] = [];
    let offset = 8 + length;
    for (const n of header.chunks) {
      offsets.push(offset);
      offset += n;
    }
    return {
      url,
      header,
      offsets,
      hourAt: new Map(header.hours.map((hour, i) => [hour, i])),
      varAt: new Map(header.vars.map((v, i) => [v.name, i])),
    };
  }

  async function chunks(
    bundle: OpenedBundle,
    hour: number,
    names: string[],
    signal?: AbortSignal,
  ): Promise<Record<string, ArrayBuffer> | null> {
    const h = bundle.hourAt.get(hour);
    if (h === undefined) return null;
    const indexes = names.map((name) => {
      const i = bundle.varAt.get(name);
      if (i === undefined) throw new Error(`${bundle.url} has no var ${name}`);
      return i;
    });
    const nvars = bundle.header.vars.length;
    const first = h * nvars + Math.min(...indexes);
    const last = h * nvars + Math.max(...indexes);
    const start = bundle.offsets[first];
    const buffer = await fetchRange(
      bundle.url,
      start,
      bundle.offsets[last] + bundle.header.chunks[last] - 1,
      signal,
    );
    const out: Record<string, ArrayBuffer> = {};
    await Promise.all(
      names.map(async (name, k) => {
        const chunk = h * nvars + indexes[k];
        out[name] = await gunzip(
          new Uint8Array(buffer, bundle.offsets[chunk] - start, bundle.header.chunks[chunk]),
        );
      }),
    );
    return out;
  }

  async function grid(bundle: OpenedBundle, hour: number, names: string[], signal?: AbortSignal): Promise<BundleGrid | null> {
    const raw = await chunks(bundle, hour, names, signal);
    if (!raw) return null;
    const { lat, lon, nodata } = bundle.header;
    const arrays: Record<string, Int16Array> = {};
    const divisors: Record<string, number> = {};
    for (const name of names) {
      arrays[name] = new Int16Array(raw[name]);
      const scale = bundle.header.vars[bundle.varAt.get(name)!].scale;
      divisors[name] = scale < 1 ? Math.round(1 / scale) : 1 / scale;
    }
    return {
      lat,
      lon,
      cells: lat.length * lon.length,
      value(name: string, cell: number): number | null {
        const v = arrays[name][cell];
        return v === nodata ? null : v / divisors[name];
      },
    };
  }

  function gridFeatures(g: BundleGrid, props: Record<string, string>) {
    const features: Array<{
      type: 'Feature';
      geometry: { type: 'Point'; coordinates: [number, number] };
      properties: Record<string, number>;
    }> = [];
    const entries = Object.entries(props);
    const nlon = g.lon.length;
    for (let cell = 0; cell < g.cells; cell++) {
      const properties: Record<string, number> = {};
      let ok = true;
      for (const [name, prop] of entries) {
        const v = g.value(name, cell);
        if (v === null) {
          ok = false;
          break;
        }
        properties[prop] = v;
      }
      if (!ok) continue;
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [g.lon[cell % nlon], g.lat[Math.floor(cell / nlon)]] },
        properties,
      });
    }
    return { type: 'FeatureCollection' as const, features };
  }

  function nearestCell(
    g: BundleGrid,
    hasData: (cell: number) => boolean,
    lngLat: { lng: number; lat: number },
    maxDist2 = 4,
  ): number {
    let best = -1;
    let bestDist = maxDist2;
    const nlon = g.lon.length;
    for (let i = 0; i < g.lat.length; i++) {
      const dlat = g.lat[i] - lngLat.lat;
      if (dlat * dlat >= bestDist) continue;
      for (let j = 0; j < nlon; j++) {
        let dlng = Math.abs(g.lon[j] - lngLat.lng) % 360;
        if (dlng > 180) dlng = 360 - dlng;
        const dist = dlng * dlng + dlat * dlat;
        if (dist < bestDist && hasData(i * nlon + j)) {
          bestDist = dist;
          best = i * nlon + j;
        }
      }
    }
    return best;
  }

  async function documentAt(bundle: OpenedBundle, hour: number, signal?: AbortSignal) {
    const raw = await chunks(bundle, hour, ['geojson'], signal);
    signal?.throwIfAborted();
    return raw && JSON.parse(new TextDecoder().decode(raw.geojson));
  }

  const opened = new Map<string, Promise<OpenedBundle>>();
  function open(url: string): Promise<OpenedBundle> {
    if (!opened.has(url)) {
      opened.set(
        url,
        readHeader(url).catch((error) => {
          opened.delete(url);
          throw error;
        }),
      );
    }
    return opened.get(url)!;
  }

  return { open, grid, gridFeatures, nearestCell, documentAt };
}
