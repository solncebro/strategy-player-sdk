import type { Bar, IndicatorSpec, OiOhlc } from "../types";
import { evaluateIndicatorWindow } from "./evaluate";

export interface RollingIndicator {
  /** Add the next closed bar (and its open-interest candle, if any); returns the value ON that bar. */
  push(bar: Bar, oiOhlc?: OiOhlc | null): number | null;
  /** The value computed by the last `push`, or null before the first one. */
  current(): number | null;
  /** Forget everything (the accumulator starts empty again). */
  reset(): void;
}

/**
 * Incremental accumulator for live/paper/mock feeds: keeps the last `period + 1` bars (and candles) and
 * re-evaluates through `evaluateIndicatorWindow`, so it yields exactly what `computeIndicatorSeries`
 * yields over the same bars.
 */
export function createRollingIndicator(spec: IndicatorSpec, period: number): RollingIndicator {
  const capacity = period + 1;
  let barRing: Bar[] = [];
  let oiRing: Array<OiOhlc | null> = [];
  let lastValue: number | null = null;

  return {
    push(bar: Bar, oiOhlc?: OiOhlc | null): number | null {
      barRing.push(bar);
      oiRing.push(oiOhlc ?? null);

      if (barRing.length > capacity) {
        barRing = barRing.slice(-capacity);
        oiRing = oiRing.slice(-capacity);
      }

      lastValue = evaluateIndicatorWindow(spec, period, barRing, oiRing);

      return lastValue;
    },
    current(): number | null {
      return lastValue;
    },
    reset(): void {
      barRing = [];
      oiRing = [];
      lastValue = null;
    },
  };
}
