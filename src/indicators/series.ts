import type { Bar, IndicatorSpec, OiOhlc } from "../types";
import { evaluateIndicatorWindow } from "./evaluate";

export function computeIndicatorSeries(
  spec: IndicatorSpec,
  period: number,
  barList: Bar[],
  oiOhlcByTime?: Map<number, OiOhlc>,
): Map<number, number> {
  const seriesByTime = new Map<number, number>();

  for (let index = 0; index < barList.length; index++) {
    const barWindow = barList.slice(Math.max(0, index - period), index + 1);
    const oiWindow = barWindow.map((bar) => oiOhlcByTime?.get(bar.time) ?? null);
    const value = evaluateIndicatorWindow(spec, period, barWindow, oiWindow);

    if (value !== null) seriesByTime.set(barList[index].time, value);
  }

  return seriesByTime;
}
