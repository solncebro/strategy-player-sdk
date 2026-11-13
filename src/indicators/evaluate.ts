import type { Bar, IndicatorSpec, OiOhlc } from "../types";

/**
 * The ONLY place that holds the indicator formulas. Backtest series, the rolling accumulator used by
 * mock/paper runners and the lazy live evaluation all call `evaluateIndicatorWindow`, so every
 * environment produces bit-identical numbers. Running sums and other algebraic shortcuts are
 * deliberately NOT used: the results must match the reference implementation to the last bit.
 *
 * Window semantics: the value "on bar i" is computed from a window that ENDS at bar i INCLUSIVE.
 *  - sma: the last `period` closes (fewer bars than `period` → null).
 *  - avgRangePercent: the last `period + 1` bars; non-null ones are kept, fewer than `period` → null,
 *    the last `period` are averaged (incremental mean of the per-bar range percent).
 *  - avgOiMovePercent: the last `period + 1` open-interest candles (positionally aligned with the bars,
 *    a missing candle is null); non-null ones are kept, fewer than `period` → null, the last `period` are
 *    averaged (mean of |open - close| / open * 100).
 */

function calculatePriceRangePercent(high: number, low: number, direction: "short" | "long"): number | null {
  if (!Number.isFinite(high) || !Number.isFinite(low) || low <= 0 || high < low) return null;

  const rangePercent = ((high - low) / (direction === "long" ? low : high)) * 100;

  return Number.isFinite(rangePercent) ? rangePercent : null;
}

function evaluateSma(period: number, barWindow: ReadonlyArray<Bar>): number | null {
  if (barWindow.length < period) return null;

  const windowList = barWindow.slice(-period);
  let sum = 0;

  for (const bar of windowList) sum += bar.close;

  return sum / period;
}

function evaluateAvgRangePercent(
  period: number,
  direction: "short" | "long",
  barWindow: ReadonlyArray<Bar | null>,
): number | null {
  const filteredList = barWindow.slice(-(period + 1)).filter((bar): bar is Bar => bar !== null);

  if (filteredList.length < period) return null;

  const windowList = filteredList.slice(-period);
  let average = 0;

  for (const [index, bar] of windowList.entries()) {
    if (!Number.isFinite(bar.open) || bar.open <= 0) return null;

    const rangePercent = calculatePriceRangePercent(bar.high, bar.low, direction);

    if (rangePercent === null) return null;

    average += (rangePercent - average) / (index + 1);
  }

  return Number.isFinite(average) ? average : null;
}

function evaluateAvgOiMovePercent(period: number, oiWindow: ReadonlyArray<OiOhlc | null>): number | null {
  const filteredList = oiWindow.slice(-(period + 1)).filter((oi): oi is OiOhlc => oi !== null);

  if (filteredList.length < period) return null;

  const windowList = filteredList.slice(-period);
  let sum = 0;

  for (const oi of windowList) {
    if (!Number.isFinite(oi.open) || !Number.isFinite(oi.close) || oi.open <= 0) return null;

    sum += (Math.abs(oi.open - oi.close) / oi.open) * 100;
  }

  return sum / period;
}

/**
 * Evaluate one indicator on the bar that ENDS `barWindow` (inclusive). `barWindow` is oldest→newest and
 * may be longer than needed (only its tail is used). `oiWindow` is the open-interest candles for the
 * same bars (index-aligned, `null` = missing); it is only read by `avgOiMovePercent`.
 * Returns null while the window is not filled or a value is unusable.
 */
export function evaluateIndicatorWindow(
  spec: IndicatorSpec,
  period: number,
  barWindow: Bar[],
  oiWindow?: Array<OiOhlc | null>,
): number | null {
  switch (spec.kind) {
    case "sma":
      return evaluateSma(period, barWindow);
    case "avgRangePercent":
      return evaluateAvgRangePercent(period, spec.direction ?? "short", barWindow);
    case "avgOiMovePercent":
      return evaluateAvgOiMovePercent(period, oiWindow ?? []);
    default:
      throw new Error(`Unsupported indicator kind "${String((spec as { kind: unknown }).kind)}" for indicator "${spec.id}"`);
  }
}
