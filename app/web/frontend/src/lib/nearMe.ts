// "Near me": the browser's position, asked for only when the viewer taps the
// button, and the closest spots with their surf now (/api/spots-nearby).

export interface NearSpot {
  id: string;
  name: string;
  region?: string;
  lat: number;
  lon: number;
  distanceMi: number;
  surf?: string;
  surfHiFt?: number;
  rating?: string;
}

export interface Position {
  lat: number;
  lon: number;
}

// About a kilometer: plenty to find the nearest breaks, and the server and
// its caches never see a precise position.
export function coarse(n: number): number {
  return Math.round(n * 100) / 100;
}

export function locate(): Promise<Position> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      reject(new Error('unsupported'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      (err) => reject(err),
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 10 * 60 * 1000 },
    );
  });
}

export function locateErrorMessage(err: unknown): string {
  const code = (err as GeolocationPositionError)?.code;
  if (code === 1) return 'Location is turned off for this site. Allow it in your browser to find spots near you.';
  if (code === 3) return 'Finding your location took too long. Try again.';
  if ((err as Error)?.message === 'unsupported') return 'This browser cannot share its location.';
  return 'Could not find your location. Try again.';
}

export async function fetchNearby(pos: Position, limit = 8): Promise<NearSpot[]> {
  const res = await fetch(`/api/spots-nearby?lat=${coarse(pos.lat)}&lon=${coarse(pos.lon)}&limit=${limit}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { spots?: NearSpot[] };
  return body.spots || [];
}

export function formatDistance(mi: number, metric: boolean): string {
  const v = metric ? mi * 1.609344 : mi;
  const unit = metric ? 'km' : 'mi';
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${unit}`;
}
