// Server-rendered summary rows from /forecast-summary carry raw data
// attributes; this module localizes hour labels, marks the current hour,
// and draws the 16-day D3 outlook strips—redrawing in place when units change.

const OUTLOOK_MAX_DAYS = 16;
const CARDINALS = [
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
];

const cardinal = (d: number) => CARDINALS[Math.round((((d % 360) + 360) % 360) / 22.5) % 16];

const escapeHTML = (value: unknown) =>
  String(value ?? '').replace(/[&<>'"]/g, (char) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char] || char,
  );

const themeColor = (name: string, fallback: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

const outlookDayKey = (timestamp: number) => {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

const outlookDayStart = (key: string, offsetDays = 0) => {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month - 1, day + offsetDays);
};

const stripTimeFmt = new Intl.DateTimeFormat([], {
  weekday: 'short',
  day: 'numeric',
  hour: 'numeric',
}).format;

const stripDayFmt = new Intl.DateTimeFormat([], {
  weekday: 'short',
  day: 'numeric',
}).format;

let outlookGradientId = 0;

interface WindSample {
  t: Date;
  s: number;
  d: number;
}

interface CondSample {
  t: Date;
  ft: number;
  surf: string;
  rating: string;
  score: number;
}

// Cache wind samples per station and model so unit toggles or re-enhances don't re-fetch
const windCache = new Map<string, Promise<WindSample[]>>();

async function outlookWind(station: string, modelQuery = ''): Promise<WindSample[]> {
  const key = station + modelQuery;
  if (windCache.has(key)) return windCache.get(key)!;
  const p = (async () => {
    const response = await fetch('/api/wind/' + encodeURIComponent(station) + modelQuery);
    if (!response.ok) return [];
    const payload = (await response.json()) as {
      start?: string;
      samples?: Array<{ h: number; s: number; d: number }>;
    };
    const [datePart, timePart] = String(payload.start || '').split('_');
    const start =
      datePart && timePart
        ? Date.UTC(
            Number(datePart.slice(0, 4)),
            Number(datePart.slice(4, 6)) - 1,
            Number(datePart.slice(6, 8)),
            Number(timePart.slice(0, 2)),
          )
        : NaN;
    if (!Number.isFinite(start)) return [];
    return (payload.samples || [])
      .map((sample) => ({
        t: new Date(start + sample.h * 3600e3),
        s: sample.s,
        d: sample.d,
      }))
      .sort((a, b) => a.t.getTime() - b.t.getTime());
  })().catch((err) => {
    console.warn('Wind forecast unavailable:', err);
    windCache.delete(key);
    return [];
  });
  windCache.set(key, p);
  return p;
}

export interface EnhancedSummaryHandle {
  redrawAll(): void;
  destroy(): void;
}

export function enhanceSummary(root: HTMLElement): EnhancedSummaryHandle {
  const hourFmt = new Intl.DateTimeFormat([], { hour: 'numeric' });
  const observers: ResizeObserver[] = [];
  const redrawFns: Array<() => void> = [];

  // 1. Localize hourly condition strips
  root.querySelectorAll<HTMLElement>('[data-hour-strip]').forEach((strip) => {
    const sourceCandles = [...strip.querySelectorAll<HTMLElement>('.hour-candle')];
    if (!sourceCandles.length) return;
    const now = Date.now();
    const today = new Date(now);
    const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    const dayEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime();
    const slots: number[] = [];
    for (let t = dayStart; t < dayEnd; t += 3600e3) slots.push(t);
    const candles = slots.map((slot) => {
      const found = sourceCandles.find((candle) => {
        const ts = Number(candle.dataset.ts);
        return ts >= slot && ts < slot + 3600e3;
      });
      if (found) return found;
      const candle = document.createElement('div');
      candle.className = 'hour-candle is-unavailable';
      candle.dataset.ts = String(slot);
      candle.title = `${hourFmt.format(new Date(slot))} · Forecast unavailable`;
      candle.innerHTML = '<i></i>';
      return candle;
    });
    strip.replaceChildren(...candles);
    candles.forEach((candle) => {
      const ts = Number(candle.dataset.ts);
      if (!ts) return;
      const condition = (candle.title.split('·')[1] || '').trim();
      candle.title = `${hourFmt.format(new Date(ts))} · ${condition}`;
      if (ts <= now && now < ts + 3600e3) candle.classList.add('is-now');
    });
    const scale = strip.parentElement?.querySelector('.hour-scale');
    if (scale) {
      const midnight = new Date(today);
      midnight.setHours(0, 0, 0, 0);
      const nextMidnight = new Date(midnight);
      nextMidnight.setDate(nextMidnight.getDate() + 1);
      const startEl = scale.querySelector('[data-hour-start]');
      const midEl = scale.querySelector('[data-hour-mid]');
      const endEl = scale.querySelector('[data-hour-end]');
      if (startEl) startEl.textContent = hourFmt.format(midnight);
      if (midEl) midEl.textContent = hourFmt.format(new Date(midnight.getTime() + (nextMidnight.getTime() - midnight.getTime()) / 2));
      if (endEl) endEl.textContent = hourFmt.format(nextMidnight);
    }
  });

  // 2. Draw 16-day outlook sparklines
  root.querySelectorAll<HTMLElement>('[data-outlook]').forEach((el) => {
    const handle = attachOutlook(el);
    if (handle) {
      if (handle.observer) observers.push(handle.observer);
      redrawFns.push(handle.redraw);
    }
  });

  if (window.Units) {
    window.Units.apply(root);
  }

  return {
    redrawAll() {
      if (window.Units) window.Units.apply(root);
      redrawFns.forEach((fn) => fn());
    },
    destroy() {
      observers.forEach((obs) => obs.disconnect());
    },
  };
}

function attachOutlook(el: HTMLElement): { redraw: () => void; observer: ResizeObserver | null } | null {
  const host = el.querySelector<HTMLElement>('[data-strip]');
  const panel = el.querySelector<HTMLElement>('.swell-strip');
  const d3 = window.d3;
  if (!host || !panel || !d3) return null;

  const hoverLine = panel.querySelector<HTMLElement>('.strip-hover-line');
  const tooltip = panel.querySelector<HTMLElement>('.strip-panel-tooltip');
  const readout = panel.querySelector<HTMLElement>('[data-strip-readout]');
  const isSpot = el.dataset.outlook === 'spot';

  const todayKey = outlookDayKey(Date.now());
  const dayKeys: string[] = [];
  const cards: HTMLElement[] = [];
  el.querySelectorAll<HTMLElement>('.forecastcard[data-date]').forEach((card) => {
    const d = card.dataset.date || '';
    if (d < todayKey || dayKeys.length >= OUTLOOK_MAX_DAYS) {
      card.remove();
      return;
    }
    dayKeys.push(d);
    cards.push(card);
  });
  if (!dayKeys.length) return null;

  // The selected day is highlighted on the strip and its card; picking a
  // day (on the strip or a card) moves the highlight rather than opening
  // a forecast popup.
  let selectedKey = dayKeys.includes(todayKey) ? todayKey : dayKeys[0];
  const markSelectedCard = () => {
    cards.forEach((card) => {
      const on = card.dataset.date === selectedKey;
      card.classList.toggle('selectedforecast', on);
      if (on) card.setAttribute('aria-current', 'date');
      else card.removeAttribute('aria-current');
    });
  };
  markSelectedCard();

  const domainStart = outlookDayStart(dayKeys[0]);
  const domainEnd = outlookDayStart(dayKeys[dayKeys.length - 1], 1);
  const inDomain = (point: { t: Date }) => point.t >= domainStart && point.t < domainEnd;

  const rawHeightsM = (el.dataset.hourlyHeights || '').trim().split(/\s+/).map(Number);
  const rawTimesMs = (el.dataset.hourlyTimes || '').trim().split(/\s+/).map(Number);

  let rawConds: Array<{ t: number; ft: number; surf: string; rating: string; score: number }> = [];
  try {
    const source = el.querySelector('[data-outlook-hours]');
    rawConds = source ? JSON.parse(source.textContent || '[]') || [] : [];
  } catch (error) {
    console.warn('Surf outlook unavailable:', error);
  }

  let windPts: WindSample[] = [];
  let windState: 'loading' | 'done' | 'none' = isSpot ? 'none' : 'loading';
  const gradientId = `outlookFill${++outlookGradientId}`;

  const CHART = {
    linePrimary: themeColor('--swell-trend', '#4f6fae'),
    wind: themeColor('--wind', '#94a3b8'),
    label: themeColor('--text-3', '#8b9099'),
    gridStrong: themeColor('--line-strong', '#43454c'),
  };
  const CONDITION_COLORS: Record<string, string> = {
    epic: themeColor('--cond-epic', '#b48cf0'),
    good: themeColor('--cond-good', '#2f9e5c'),
    fair: themeColor('--cond-fair', '#a8dc7e'),
    poor: themeColor('--cond-poor', '#e3c35a'),
  };

  function readoutHTML({
    when,
    headline,
    rating,
    sub,
  }: {
    when: string;
    headline: string;
    rating: string | null;
    sub: Array<[string, string]>;
  }) {
    const badge =
      rating && CONDITION_COLORS[rating]
        ? `<span class="readout-rating" style="--rating-color: ${CONDITION_COLORS[rating]}">${escapeHTML(rating.toUpperCase())}</span>`
        : '';
    return (
      `<div class="readout-time">${escapeHTML(when)}</div>` +
      `<div class="readout-head"><span class="readout-surf">${escapeHTML(headline)}</span>${badge}</div>` +
      (sub.length
        ? `<div class="readout-sub">${sub.map(([k, v]) => `<span class="k">${k}</span><span class="v">${escapeHTML(v)}</span>`).join('')}</div>`
        : '')
    );
  }

  function build() {
    if (!host || !panel) return;
    const Units = window.Units;
    const M_TO_H = Units ? Units.mVal(1) : 3.28084;
    const FT_TO_H = Units ? Units.ftVal(1) : 1;
    const MS_TO_S = Units ? Units.msVal(1) : 2.23694;
    const HU = Units ? Units.h : 'ft';
    const SU = Units ? Units.s : 'mph';

    const swell = rawTimesMs
      .map((ms, i) => ({ t: new Date(ms), ft: rawHeightsM[i] * M_TO_H }))
      .filter((point) => Number.isFinite(point.ft) && inDomain(point));

    const conds: CondSample[] = rawConds
      .map((c) => ({
        ...c,
        t: new Date(c.t),
        ft: c.ft * FT_TO_H,
        surf: Units ? Units.surf(c.surf) : c.surf,
      }))
      .filter(inDomain);

    const surfMode = conds.length > 1 && typeof conds[0].surf === 'string' && conds[0].surf !== '';
    const pts = surfMode
      ? conds.map((c) => ({ t: c.t, ft: c.ft, label: c.surf }))
      : swell.map((p) => ({ t: p.t, ft: p.ft, label: `${p.ft.toFixed(1)} ${HU}` }));
    if (pts.length < 2) return;

    const peak = pts.reduce((a, b) => (b.ft > a.ft ? b : a));
    const selStart = outlookDayStart(selectedKey);
    const selEnd = outlookDayStart(selectedKey, 1);
    const inSelected = (point: { t: Date }) => point.t >= selStart && point.t < selEnd;
    const selPts = pts.filter(inSelected);
    const selPeak = selPts.length ? selPts.reduce((a, b) => (b.ft > a.ft ? b : a)) : null;
    const selConds = conds.filter(inSelected);
    const selBest = selConds.length ? selConds.reduce((a, b) => (b.score > a.score ? b : a)) : null;
    const idleReadout = selPeak
      ? `${stripDayFmt(selStart)} · up to ${selPeak.label}${selBest ? ` · ${selBest.rating}` : ''}`
      : 'Select a day to highlight it';
    if (readout) {
      readout.textContent = idleReadout;
      readout.style.color = '';
    }

    host.innerHTML = '';
    const width = host.clientWidth;
    if (width < 60) return;
    if (hoverLine) hoverLine.style.display = 'none';
    if (tooltip) tooltip.style.display = 'none';

    const x = d3.scaleTime().domain([domainStart, domainEnd]).range([0, width]);
    const hasWind = windPts.length > 1;
    const showWindLane = hasWind || windState === 'loading';
    const showCondLane = isSpot && conds.length > 1;

    const days = el.querySelector<HTMLElement>('.forecast-days');
    const rowEl = el.closest('.favorite-row');
    const leftEl = rowEl?.querySelector<HTMLElement>('.favorite-left');
    const sideBySide = leftEl
      ? leftEl.getBoundingClientRect().top === el.getBoundingClientRect().top
      : false;
    const natural = 94 + (showWindLane ? 56 : 0) + (showCondLane ? 44 : 0);
    const spare = el.clientHeight - panel.offsetHeight - (days ? days.offsetHeight + 2 : 0) - natural;
    const swTop = 14;
    const swBase = 78 + (sideBySide ? Math.max(0, Math.min(110, Math.floor(spare))) : 0);
    const wdTop = swBase + 16;
    const wdBase = wdTop + 40;
    const cdTop = (showWindLane ? wdBase : swBase) + 16;
    const cdBase = cdTop + 28;
    const gridBase = showCondLane ? cdBase : showWindLane ? wdBase : swBase;
    const height = gridBase + 16;
    const y = d3.scaleLinear().domain([0, (peak.ft || 1) * 1.2]).range([swBase, swTop]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mono = (sel: any, size: number, color: string) =>
      sel.attr('fill', color).attr('font-size', size).attr('font-family', "'JetBrains Mono', monospace");

    const svg = d3.select(host).append('svg').attr('width', width).attr('height', height);
    const grad = svg
      .append('defs')
      .append('linearGradient')
      .attr('id', gradientId)
      .attr('x1', 0)
      .attr('y1', 0)
      .attr('x2', 0)
      .attr('y2', 1);
    grad.append('stop').attr('offset', '0%').attr('stop-color', CHART.linePrimary).attr('stop-opacity', 0.45);
    grad.append('stop').attr('offset', '100%').attr('stop-color', CHART.linePrimary).attr('stop-opacity', 0.02);

    svg
      .append('rect')
      .attr('class', 'strip-selected-day')
      .attr('x', x(selStart))
      .attr('width', Math.max(0, x(selEnd) - x(selStart)))
      .attr('y', swTop - 6)
      .attr('height', gridBase - swTop + 6)
      .attr('fill', 'rgba(29, 78, 216, 0.24)');

    const labelStep = width < 520 ? 4 : 2;
    dayKeys
      .slice(1)
      .map((key) => outlookDayStart(key))
      .forEach((day, i) => {
        svg
          .append('line')
          .attr('x1', x(day))
          .attr('x2', x(day))
          .attr('y1', swTop - 6)
          .attr('y2', gridBase + 4)
          .attr('stroke', 'rgba(255, 255, 255, 0.05)');
        if (i % labelStep === 1) {
          mono(svg.append('text'), 9, CHART.label)
            .attr('x', Math.max(18, Math.min(width - 18, x(day))))
            .attr('y', height - 4)
            .attr('text-anchor', 'middle')
            .text(stripDayFmt(day));
        }
      });

    const baselines = [swBase];
    if (showWindLane) baselines.push(wdBase);
    if (showCondLane) baselines.push(cdBase);
    baselines.forEach((baseline) =>
      svg
        .append('line')
        .attr('x1', 0)
        .attr('x2', width)
        .attr('y1', baseline)
        .attr('y2', baseline)
        .attr('stroke', CHART.gridStrong),
    );

    mono(svg.append('text'), 9, CHART.label)
      .attr('x', 2)
      .attr('y', swTop - 5)
      .text(`${surfMode ? 'SURF' : 'SWELL'} (${HU.toUpperCase()})`);
    svg
      .append('path')
      .datum(pts)
      .attr('fill', `url(#${gradientId})`)
      .attr(
        'd',
        d3
          .area()
          .x((p: { t: Date }) => x(p.t))
          .y0(swBase)
          .y1((p: { ft: number }) => y(p.ft))
          .curve(d3.curveMonotoneX),
      );
    svg
      .append('path')
      .datum(pts)
      .attr('fill', 'none')
      .attr('stroke', CHART.linePrimary)
      .attr('stroke-width', 1.5)
      .attr(
        'd',
        d3
          .line()
          .x((p: { t: Date }) => x(p.t))
          .y((p: { ft: number }) => y(p.ft))
          .curve(d3.curveMonotoneX),
      );
    svg.append('circle').attr('cx', x(peak.t)).attr('cy', y(peak.ft)).attr('r', 2.5).attr('fill', '#fff');
    mono(svg.append('text'), 10, '#e6e6e6')
      .attr('x', Math.max(24, Math.min(width - 24, x(peak.t))))
      .attr('y', Math.max(y(peak.ft) - 6, 10))
      .attr('text-anchor', 'middle')
      .text(peak.label);

    if (showWindLane) {
      mono(svg.append('text'), 9, CHART.label)
        .attr('x', 2)
        .attr('y', wdTop - 5)
        .text(`WIND (${SU.toUpperCase()})`);
    }
    if (showWindLane && !hasWind) {
      const wdMid = (wdTop + wdBase) / 2;
      svg
        .append('line')
        .attr('x1', 0)
        .attr('x2', width)
        .attr('y1', wdMid)
        .attr('y2', wdMid)
        .attr('stroke', CHART.wind)
        .attr('stroke-width', 1.5)
        .attr('stroke-dasharray', '4,5')
        .attr('opacity', 0.5);
      mono(svg.append('text'), 9, CHART.wind)
        .attr('x', width / 2)
        .attr('y', wdMid - 8)
        .attr('text-anchor', 'middle')
        .text('loading wind…');
    }
    if (hasWind) {
      const maxSpeed = (d3.max(windPts, (w: WindSample) => w.s) || 0) * MS_TO_S;
      const yw = d3.scaleLinear().domain([0, Math.max(maxSpeed * 1.25, 5)]).range([wdBase, wdTop]);
      svg
        .append('path')
        .datum(windPts)
        .attr('fill', 'none')
        .attr('stroke', CHART.wind)
        .attr('stroke-width', 1.5)
        .attr(
          'd',
          d3
            .line()
            .x((w: WindSample) => x(w.t))
            .y((w: WindSample) => yw(w.s * MS_TO_S))
            .curve(d3.curveMonotoneX),
        );
      const windPeak = windPts.reduce((a, b) => (b.s > a.s ? b : a));
      svg
        .append('circle')
        .attr('cx', x(windPeak.t))
        .attr('cy', yw(windPeak.s * MS_TO_S))
        .attr('r', 2)
        .attr('fill', CHART.wind);
      mono(svg.append('text'), 9, CHART.wind)
        .attr('x', Math.max(28, Math.min(width - 28, x(windPeak.t))))
        .attr('y', Math.max(yw(windPeak.s * MS_TO_S) - 5, wdTop + 8))
        .attr('text-anchor', 'middle')
        .text(`${(windPeak.s * MS_TO_S).toFixed(0)} ${SU}`);
    }

    if (showCondLane) {
      mono(svg.append('text'), 9, CHART.label).attr('x', 2).attr('y', cdTop - 5).text('CONDITIONS');
      const hourW = x(new Date(domainStart.getTime() + 3600e3)) - x(domainStart);
      const bw = Math.max(1.25, hourW - 1);
      const yc = d3.scaleLinear().domain([0, 100]).range([cdBase, cdTop]);
      svg
        .append('g')
        .selectAll('rect')
        .data(conds)
        .join('rect')
        .attr('x', (c: CondSample) => x(c.t) - bw / 2)
        .attr('width', bw)
        .attr('y', (c: CondSample) => yc(Math.max(c.score, 6)))
        .attr('height', (c: CondSample) => cdBase - yc(Math.max(c.score, 6)))
        .attr('fill', (c: CondSample) => CONDITION_COLORS[c.rating] || CHART.label);
    }

    const bisect = d3.bisector((p: { t: Date }) => p.t).center;
    svg
      .append('rect')
      .attr('width', width)
      .attr('height', height)
      .attr('fill', 'none')
      .attr('pointer-events', 'all')
      .style('cursor', 'pointer')
      .on('click', (event: MouseEvent) => {
        const t = x.invert(d3.pointer(event)[0]);
        selectDay(outlookDayKey(t.getTime()), true);
      })
      .on('pointerdown pointermove', (event: PointerEvent) => {
        const [mx] = d3.pointer(event);
        const t = x.invert(mx);
        const p = pts[bisect(pts, t)];
        const panelRect = panel.getBoundingClientRect();
        const panelX = host.getBoundingClientRect().left - panelRect.left + x(p.t);
        if (hoverLine) {
          hoverLine.style.left = `${panelX}px`;
          hoverLine.style.display = 'block';
        }
        const c = showCondLane ? conds[bisect(conds, t)] : null;
        const s = swell.length ? swell[bisect(swell, t)] : null;
        const w = hasWind ? windPts[bisect(windPts, t)] : null;
        const sub: Array<[string, string]> = [];
        if (surfMode && s) sub.push(['Swell', `${s.ft.toFixed(1)} ${HU}`]);
        if (w) sub.push(['Wind', `${(w.s * MS_TO_S).toFixed(0)} ${SU} ${cardinal(w.d)}`]);
        if (tooltip) {
          tooltip.innerHTML = readoutHTML({
            when: stripTimeFmt(p.t),
            headline: p.label,
            rating: c ? c.rating : null,
            sub,
          });
          tooltip.style.display = 'block';
          const tooltipWidth = tooltip.offsetWidth;
          const tooltipHeight = tooltip.offsetHeight;
          if (event.pointerType === 'touch') {
            tooltip.style.left = `${Math.max(0, Math.min(panel.clientWidth - tooltipWidth, panelX - tooltipWidth / 2))}px`;
            tooltip.style.top = `${-tooltipHeight - 8}px`;
          } else {
            const placeLeft = panelX + 10 + tooltipWidth > panel.clientWidth;
            tooltip.style.left = `${placeLeft ? panelX - tooltipWidth - 10 : panelX + 10}px`;
            tooltip.style.top = `${Math.max(6, Math.min(panel.clientHeight - tooltipHeight - 6, event.clientY - panelRect.top - tooltipHeight / 2))}px`;
          }
        }
        if (readout) {
          let text = `${stripTimeFmt(p.t)} · ${p.label}`;
          if (w) text += ` · ${(w.s * MS_TO_S).toFixed(0)} ${SU}`;
          if (c) text += ` · ${c.rating}`;
          readout.textContent = text;
          readout.style.color = '#bfdbfe';
        }
      })
      .on('pointerleave pointercancel pointerup', (event: PointerEvent) => {
        if (event.type === 'pointerup' && event.pointerType !== 'touch') return;
        if (hoverLine) hoverLine.style.display = 'none';
        if (tooltip) tooltip.style.display = 'none';
        if (readout) {
          readout.textContent = idleReadout;
          readout.style.color = '';
        }
      });
  }

  function selectDay(key: string, fromStrip = false) {
    if (!dayKeys.includes(key)) return;
    if (key !== selectedKey) {
      selectedKey = key;
      markSelectedCard();
      build();
    }
    if (fromStrip) {
      const card = cards.find((c) => c.dataset.date === key);
      const days = card?.parentElement;
      if (card && days && days.scrollWidth > days.clientWidth) {
        const offset = card.getBoundingClientRect().left - days.getBoundingClientRect().left;
        days.scrollTo({ left: days.scrollLeft + offset - (days.clientWidth - card.offsetWidth) / 2, behavior: 'smooth' });
      }
    }
  }

  // Plain clicks on a day card select that day; modified clicks still
  // follow the card's link to the full forecast.
  el.querySelector<HTMLElement>('.forecast-days')?.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    const card = (event.target as HTMLElement).closest<HTMLElement>('.forecastcard[data-date]');
    if (!card?.dataset.date) return;
    event.preventDefault();
    selectDay(card.dataset.date);
  });

  build();

  let drawnWidth = host.clientWidth;
  const observer = new ResizeObserver(() => {
    if (host.clientWidth === drawnWidth) return;
    drawnWidth = host.clientWidth;
    build();
  });
  observer.observe(host);

  if (!isSpot && el.dataset.station) {
    outlookWind(el.dataset.station, el.dataset.modelQuery || '')
      .then((samples) => {
        windPts = samples.filter(inDomain);
      })
      .finally(() => {
        windState = 'done';
        build();
      });
  }

  return { redraw: build, observer };
}
