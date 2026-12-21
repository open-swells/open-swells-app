export type UnitSystem = 'imperial' | 'metric';

export type AppView = 'map' | 'favorites';

export interface BuoyItem {
  stationId: string;
  name: string;
  latitude: number;
  longitude: number;
  location?: string;
}

export interface SpotItem {
  id: string;
  name: string;
  region?: string;
  lat: number;
  lon: number;
  facing?: number;
  kind?: string;
}

export interface SearchMatch {
  type: 'buoy' | 'spot';
  id: string;
  name: string;
  meta: string;
  longitude: number;
  latitude: number;
  key: string;
}

export interface FavoriteRef {
  type: 'buoy' | 'spot';
  id: string;
}

export interface MapFocusTarget {
  type: 'buoy' | 'spot';
  id: string;
  lng: number;
  lat: number;
}

export interface ModalForecastState {
  kind: 'buoy' | 'spot' | 'beach';
  id: string;
  url: string;
  title: string;
  favorite: FavoriteRef | null;
  initialDay?: string | null;
}

export interface BuoyReportData {
  ObservedUnixMs: number;
  Observed: string;
  Seas: string;
  HasSeas: boolean;
  SwellHeight: string;
  SwellPeriod: string;
  SwellDegrees: string;
  HasSwell: boolean;
  WindSeaHeight: string;
  WindSeaPeriod: string;
  WindSeaDegrees: string;
  HasWindSea: boolean;
  Steepness: string;
  WindSpeed: string;
  WindGust: string;
  WindDir: string;
  HasWind: boolean;
  AirTemp: string;
  WaterTemp: string;
}

export interface SpotReportData {
  ValidUnixMs: number;
  ValidTime: string;
  Surf: string;
  Rating?: string;
  HasNearshore?: boolean;
  PrimaryHeight: string;
  PrimaryPeriod: string;
  PrimaryDegrees: string;
  PrimaryIsWindSea: boolean;
  SwellHeight: string;
  HasSecondary: boolean;
  SecondaryHeight: string;
  SecondaryPeriod: string;
  SecondaryDegrees: string;
  HasWindSea: boolean;
  WindSeaHeight: string;
  WindSeaPeriod: string;
  WindSeaDegrees: string;
  HasWind: boolean;
  WindSpeed: string;
  WindDir: string;
}

export interface BuoyDetailResponse {
  kind: 'buoy';
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  fullPageUrl: string;
  shareUrl: string;
  report: BuoyReportData;
  forecastData: { Forecast: unknown[]; Date: string };
  hasSwellError: boolean;
  hasWindError: boolean;
  hasForecastError: boolean;
}

export interface SpotCam {
  spot_id: string;
  label: string;
  type: 'youtube' | 'hls' | 'image' | 'iframe';
  video_id?: string;
  channel_id?: string;
  stream_url?: string;
  embed_url?: string;
  thumbnail_url?: string;
  source_url?: string;
  credit?: string;
  network?: string;
  nearby?: boolean;
  distance_mi?: number;
  from_spot_id?: string;
  from_spot_name?: string;
}

export interface SpotDetailResponse {
  kind: 'spot';
  id: string;
  name: string;
  region: string;
  timeZone: string;
  facing: string;
  coordinates: string;
  latitude: number;
  longitude: number;
  fullPageUrl: string;
  shareUrl: string;
  hasForecast: boolean;
  forecastData: { Forecast: unknown[]; Date: string };
  hasReport: boolean;
  report: SpotReportData;
  hasConditions: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  conditions: any[];
  runStartUnixMs: number;
  hasTide: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tide: any;
  hasZone: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  zone: any;
  hasCams?: boolean;
  cams?: SpotCam[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  forecastSummary: Array<{ Date: string; DateAbv: string; WaveHeight: string; Condition: string }>;
}

export interface FirebaseUser {
  uid: string;
  displayName: string | null;
  email: string | null;
  photoURL: string | null;
  getIdToken(): Promise<string>;
}

export interface OpenSwellsAuthGlobal {
  auth: {
    currentUser: FirebaseUser | null;
    onAuthStateChanged(cb: (user: FirebaseUser | null) => void): () => void;
  };
  ready: Promise<unknown>;
  signIn(): Promise<{ user?: FirebaseUser } | null | void>;
  signOut(): Promise<void>;
  authFetch(url: string, options?: RequestInit): Promise<Response>;
  lastError: unknown;
}

export interface UnitsGlobal {
  readonly system: UnitSystem;
  readonly metric: boolean;
  readonly h: string;
  readonly s: string;
  readonly t: string;
  ftVal(ft: number): number;
  mVal(m: number): number;
  mphVal(mph: number): number;
  msVal(ms: number): number;
  height(ft: number | string | null | undefined, opts?: { digits?: number; sp?: boolean }): string;
  heightM(m: number, opts?: { digits?: number; sp?: boolean }): string;
  speed(mph: number | string | null | undefined, opts?: { sp?: boolean }): string;
  speedMs(ms: number, opts?: { sp?: boolean }): string;
  temp(c: number | string | null | undefined): string;
  surf(label: string): string;
  set(next: UnitSystem): void;
  toggle(): void;
  apply(root?: Document | Element): void;
  reloadOnChange(): void;
}

export interface ForecastModelInfo {
  id: string;
  name: string;
  shortName?: string;
  staticPrefix?: string;
  default?: boolean;
  available?: boolean;
}

export interface AppShellConfig {
  authEnabled: boolean;
  initialView: AppView;
  initialSearchView: boolean;
  models?: ForecastModelInfo[];
  selectedModel?: string;
}

declare global {
  interface Window {
    openSwellsAuth?: OpenSwellsAuthGlobal;
    osTrack?: (name: string, props?: Record<string, string | number | boolean>) => void;
    osTrackSearch?: (source: string, query: string, results: number) => void;
    Units?: UnitsGlobal;
    __OPENSWELLS_CONFIG__?: AppShellConfig;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    maplibregl: any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    d3: any;
    openForecast?: (stationId: string, stationName?: string, initialDay?: string | null) => void;
    openSpot?: (spotId: string, spotName?: string, initialDay?: string | null) => void;
    OpenSwellsApp?: unknown;
    openBeach?: (zoneId: string, zoneName?: string) => void;
    closeForecast?: () => void;
    toggleFavorite?: (stationId: string) => Promise<void> | void;
    toggleSpotFavorite?: (spotId: string) => Promise<void> | void;
    showFavoriteOnMap?: (type: 'buoy' | 'spot', id: string, lng: number, lat: number) => void;
  }
}
