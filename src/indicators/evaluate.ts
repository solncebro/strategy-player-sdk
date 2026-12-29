import type { Bar, IndicatorSpec, OiOhlc } from "../types";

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
