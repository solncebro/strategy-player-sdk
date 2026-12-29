import type { Bar, IndicatorSpec, OiOhlc } from "../types";
import { evaluateIndicatorWindow } from "./evaluate";

export interface RollingIndicator {
  push(bar: Bar, oiOhlc?: OiOhlc | null): number | null;
  current(): number | null;
  reset(): void;
}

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
