// The web design system's tokens (app/web/static/theme.css), so native
// screens and the forecast pages they embed read as one app.
export const colors = {
  bg: '#0e0f12',
  panel: '#17181b',
  raised: '#1f2026',
  hover: '#292a30',
  line: '#2f3137',
  lineStrong: '#43454c',
  // Map chrome: near-opaque so it lifts off light and dark basemaps.
  surface: 'rgba(26, 26, 29, 0.94)',
  surfaceHover: 'rgba(38, 38, 42, 0.96)',

  // Controls are flat and defined by fill alone: no border, no bevel.
  // `edge` is the one hairline, kept for floating chrome only.
  btn: '#222225',
  btnHover: '#2c2c30',
  btnText: '#e3e3e5',
  btnIcon: '#8e8e93',
  btnPrimary: '#2557d6',
  btnPrimaryHover: '#2f63e6',
  edge: 'rgba(255, 255, 255, 0.05)',
  // A switcher's track, and its chosen segment a step lighter.
  track: 'rgba(255, 255, 255, 0.05)',
  segActive: 'rgba(255, 255, 255, 0.09)',
  hoverTint: 'rgba(255, 255, 255, 0.06)',

  text: '#edeef1',
  text1: '#d5d7dc',
  text2: '#a6aab2',
  text3: '#8b9099',

  accent: '#1e3a8a',
  accentBright: '#3b82f6',
  accentSoft: '#bfdbfe',

  wind: '#94a3b8',
  swell: '#3b82f6',
  swell2: '#e2b86b',
  windSea: '#b98ad6',
  tide: '#2ec2c2',

  kindBuoy: '#60a5fa',
  kindBeach: '#f4a967',
  positive: '#6fcf97',
  negative: '#e06c75',
  warn: '#e2b86b',
} as const;

// Surf condition ramp, poor -> epic.
export const conditionColors: Record<string, string> = {
  poor: '#e3c35a',
  fair: '#a8dc7e',
  good: '#2f9e5c',
  epic: '#b48cf0',
};

export function conditionColor(condition?: string | null): string {
  return (condition && conditionColors[condition.toLowerCase()]) || colors.text2;
}

// Corner radii, as --radius-* on the web.
export const radius = {
  control: 4, // buttons, inputs, switcher tracks
  inner: 3, // a segment or card inside a control or panel
  float: 6, // panels and floating chrome
} as const;

// Lifts floating chrome off the map (.map-surface).
export const floatShadow = {
  shadowColor: '#000',
  shadowOpacity: 0.35,
  shadowRadius: 12,
  shadowOffset: { width: 0, height: 8 },
  elevation: 8,
} as const;

// The brand faces: Inter for the interface, JetBrains Mono for data. Set
// `fontFamily: fonts.mono` for data; <Text> (components/Text.tsx) picks the
// file for the weight. Names match the files in assets/fonts, which is what
// both platforms know them by (see expo-font in app.config.ts).
export const fonts = { sans: 'Inter-Regular', mono: 'JetBrainsMono-Regular' } as const;

export function fontFace(mono: boolean, weight?: string | number | null): string {
  const w = weight === 'bold' ? 700 : Number(weight) || 400;
  if (mono) return w >= 500 ? 'JetBrainsMono-Medium' : fonts.mono;
  return w >= 600 ? 'Inter-SemiBold' : w >= 500 ? 'Inter-Medium' : fonts.sans;
}

// Holds content to a readable width on tablets; phones never reach it.
export const column = { width: '100%', maxWidth: 640, alignSelf: 'center' } as const;

// Map marker colors, as on the web map.
export const mapColors = {
  spot: '#f4a967',
  buoy: '#1e3a8a',
  beach: '#6fcf97',
  land: '#26282e',
  lake: '#b0d0d6',
};

// Swell height bands (meters) — must match FIXED_LEVELS and the heatmap
// ramp in pipeline/gfs_to_contours.py (and SWELL_BANDS on the web map).
export const SWELL_BANDS = [
  { min: 0, ft: 0, color: '#a5d5f0' },
  { min: 0.5, ft: 2, color: '#64a8e8' },
  { min: 1, ft: 3, color: '#3178d2' },
  { min: 1.5, ft: 5, color: '#15a3a3' },
  { min: 2, ft: 7, color: '#2fb54e' },
  { min: 2.5, ft: 8, color: '#a3c520' },
  { min: 3, ft: 10, color: '#f2ce08' },
  { min: 4, ft: 13, color: '#f59a0b' },
  { min: 5, ft: 16, color: '#ea4b28' },
  { min: 6, ft: 20, color: '#b31212' },
  { min: 8, ft: 26, color: '#4a0a1e' },
  { min: 10, ft: 33, color: '#9b3fd9' },
] as const;
