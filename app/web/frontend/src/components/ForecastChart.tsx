import { createEffect, onCleanup } from 'solid-js';
import { mountForecastChart, type ForecastChartHandle, type ForecastChartOptions } from '../lib/forecastChart';
import { appStore } from '../store/appStore';

export function ForecastChart(props: { options: ForecastChartOptions; showFesCredit?: boolean }) {
  let rootRef!: HTMLDivElement;
  let handle: ForecastChartHandle | null = null;
  let selectedDay: string | null = props.options.initialDay ?? null;

  createEffect(() => {
    // Re-run whenever options or display units change — redraws in place
    // with zero page reload and preserves the currently selected day.
    const opts = props.options;
    void appStore.unitSystem();

    if (handle) {
      selectedDay = handle.getSelectedDay() || selectedDay;
      handle.destroy();
      handle = null;
    }

    if (!rootRef || !opts.forecast?.length) return;
    handle = mountForecastChart(rootRef, {
      ...opts,
      initialDay: selectedDay ?? opts.initialDay ?? null,
    });
  });

  onCleanup(() => {
    handle?.destroy();
    handle = null;
  });

  return (
    <div ref={rootRef} class="forecast-chart-root relative">
      <div class="swell-strip">
        <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-0.5 px-3 pt-2">
          <span class="strip-title text-[10px] font-semibold uppercase tracking-wide text-[#a6aab2]">
            Swell &amp; wind &middot; 16 day outlook &middot; <span id="forecastTimezone" />
          </span>
          <span id="stripReadout" class="text-[10px] text-[#8b9099]">
            Select a day for hourly detail
          </span>
        </div>
        <div id="swellStrip" />
        <div id="stripHoverLine" class="strip-hover-line" aria-hidden="true" />
        <div id="stripTooltip" class="strip-panel-tooltip" role="tooltip" />
      </div>
      <div id="forecastContainer" class="forecast-days" />
      <div class="swell-detail">
        <div class="mb-1">
          <div id="date-header" />
        </div>
        <div id="chart-container">
          <div id="chart" />
        </div>
        {props.showFesCredit && (
          <p id="tideCredit" class="mt-2 px-1 text-[10px] leading-snug text-[#8b9099]">
            Tide at this spot is modeled, not measured at a station: computed by Open Swells from the{' '}
            <a href="https://doi.org/10.24400/527896/A01-2024.004" class="underline underline-offset-2">
              FES2022b ocean tide model
            </a>{' '}
            (LEGOS, NOVELTIS, CLS; CNES), distributed by AVISO+ under the{' '}
            <a
              href="https://www.aviso.altimetry.fr/fileadmin/documents/data/License_Aviso.pdf"
              class="underline underline-offset-2"
            >
              AVISO License
            </a>
            . Heights are relative to a modeled MLLW datum, not NOAA&apos;s.
          </p>
        )}
      </div>
      <div id="tooltip" class="absolute invisible pointer-events-none" />
      <div class="h-8" />
    </div>
  );
}
