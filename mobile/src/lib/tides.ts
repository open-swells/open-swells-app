import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useState } from 'react';

import { api, ApiError } from './api';
import { useNow } from './format';

// The tide at a spot now and its next turn, worked out as the forecast page
// does (app/web/templates/components/spotreport.html): from the station's
// hourly predictions, or a half cosine between its highs and lows.

/** Times in epoch ms, heights in meters above the station's datum. */
export type TideTable = {
  events?: { t: number; v: number; high: boolean }[];
  hourly?: { start: number; v: number[] };
};
export type TideNow = { ft?: number; next: { t: number; ft: number; high: boolean } };

const HOUR = 3600e3;
const FT_PER_M = 3.28084;

export function tideAt(table: TideTable, now: number): TideNow | null {
  const events = table.events ?? [];
  const next = events.find((e) => e.t > now);
  if (!next) return null;
  const hourly = (table.hourly?.v ?? []).map((v, i) => ({ t: table.hourly!.start + i * HOUR, v }));
  const points = hourly.length > 1 ? hourly : events;
  const i = points.findIndex((p) => p.t >= now);
  let ft: number | undefined;
  if (i > 0) {
    const [a, b] = [points[i - 1], points[i]];
    const f = (now - a.t) / (b.t - a.t);
    const shape = points === events ? (1 - Math.cos(Math.PI * f)) / 2 : f;
    ft = (a.v + (b.v - a.v) * shape) * FT_PER_M;
  }
  return { ft, next: { t: next.t, ft: next.v * FT_PER_M, high: next.high } };
}

// The server's summaries carry the tide. Servers from before that have it
// only on the public forecast route, which allows a few requests a minute:
// ask it one spot at a time, and keep the answer (over two weeks of
// predictions, the same for every model) on the device.
const STORAGE_KEY = 'openswells.tides';
const KEEP = 5 * 24 * HOUR;
const RETRIES = 12;
const RETRY_AFTER = 6000;

type Saved = Record<string, { at: number; table: TideTable | null }>;

let saved: Promise<Saved> | null = null;
let queue: Promise<unknown> = Promise.resolve();
const pending = new Map<string, Promise<TideTable | null>>();

const load = () =>
  (saved ??= AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => (raw ? (JSON.parse(raw) as Saved) : {}))
    .catch((): Saved => ({})));

async function request(spotId: string): Promise<TideTable | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await api.tides(spotId);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 429 || attempt >= RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
    }
  }
}

function tideTable(spotId: string): Promise<TideTable | null> {
  const inFlight = pending.get(spotId);
  if (inFlight) return inFlight;
  const table = load().then((all) => {
    const kept = all[spotId];
    if (kept && Date.now() - kept.at < KEEP) return kept.table;
    const next = queue.then(async () => {
      const fresh = await request(spotId);
      all[spotId] = { at: Date.now(), table: fresh };
      for (const id in all) if (Date.now() - all[id].at >= KEEP) delete all[id];
      AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(all)).catch(() => {});
      return fresh;
    });
    queue = next.catch(() => {});
    return next;
  });
  pending.set(spotId, table);
  table.catch(() => {}).finally(() => pending.delete(spotId));
  return table;
}

/** `given` is the table from the spot's summary, if it had one. Null while loading, or with no tide station. */
export function useTide(spotId: string, given?: TideTable): TideNow | null {
  const now = useNow();
  const [fetched, setFetched] = useState<TideTable | null>(null);
  const needed = !given;
  useEffect(() => {
    if (!needed) return;
    let cancelled = false;
    tideTable(spotId)
      .then((t) => !cancelled && setFetched(t))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [spotId, needed]);
  const table = given ?? fetched;
  return table && tideAt(table, now);
}
