import AsyncStorage from '@react-native-async-storage/async-storage';
import { createContext, use, useEffect, useState, type ReactNode } from 'react';

// Display units, as on the web (app/web/static/units.js): data stays in
// imperial source units (ft, mph) and is converted for display. The same
// storage key is handed to the forecast pages' localStorage, so the
// WebView follows the app's setting.
export type UnitSystem = 'imperial' | 'metric';
export const UNITS_STORAGE_KEY = 'openswells.units';

const FT_PER_M = 3.28084;
const KMH_PER_MPH = 1.609344;

const fixed = (n: number, digits: number) => {
  const s = n.toFixed(digits);
  return /^-0(\.0*)?$/.test(s) ? s.slice(1) : s;
};

export function makeUnits(system: UnitSystem) {
  const metric = system === 'metric';
  const units = {
    system,
    metric,
    h: metric ? 'm' : 'ft',
    s: metric ? 'km/h' : 'mph',
    height(ft: number | null | undefined, digits = 1) {
      if (ft == null || !Number.isFinite(ft)) return '--';
      return `${fixed(metric ? ft / FT_PER_M : ft, digits)} ${units.h}`;
    },
    speed(mph: number | null | undefined) {
      if (mph == null || !Number.isFinite(mph)) return '--';
      return `${Math.round(metric ? mph * KMH_PER_MPH : mph)} ${units.s}`;
    },
    tempC(c: number | null | undefined) {
      if (c == null || !Number.isFinite(c)) return '--';
      return metric ? `${Math.round(c)}°C` : `${Math.round((c * 9) / 5 + 32)}°F`;
    },
    // "3–4ft" -> "0.9–1.2m" (Units.surf on the web).
    surf(label: string | null | undefined) {
      if (!label || !metric) return label ?? '';
      return label.replace(
        /(<?)(\d+(?:\.\d+)?)(?:\s*[–-]\s*(\d+(?:\.\d+)?))?\s*ft\b/g,
        (_m, lt: string, a: string, b?: string) => {
          const m = (v: string) => fixed(Number(v) / FT_PER_M, 1);
          return `${lt}${m(a)}${b !== undefined ? `–${m(b)}` : ''}m`;
        },
      );
    },
  };
  return units;
}

export type Units = ReturnType<typeof makeUnits>;

type UnitsContextValue = { units: Units; setSystem: (system: UnitSystem) => void };

const UnitsContext = createContext<UnitsContextValue>({
  units: makeUnits('imperial'),
  setSystem: () => {},
});

export function UnitsProvider({ children }: { children: ReactNode }) {
  const [system, setSystemState] = useState<UnitSystem>('imperial');

  useEffect(() => {
    AsyncStorage.getItem(UNITS_STORAGE_KEY)
      .then((value) => {
        if (value === 'metric' || value === 'imperial') setSystemState(value);
      })
      .catch(() => {});
  }, []);

  const setSystem = (next: UnitSystem) => {
    setSystemState(next);
    AsyncStorage.setItem(UNITS_STORAGE_KEY, next).catch(() => {});
  };

  return <UnitsContext value={{ units: makeUnits(system), setSystem }}>{children}</UnitsContext>;
}

export function useUnits() {
  return use(UnitsContext);
}
