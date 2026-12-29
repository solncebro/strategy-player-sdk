import type { IndicatorSpec } from "../types";

export function resolveIndicatorPeriod(spec: IndicatorSpec, getParam: (key: string, def: number) => number): number {
  const period = typeof spec.period === "number" ? spec.period : getParam(spec.period.param, spec.period.default);

  if (typeof period !== "number" || !Number.isSafeInteger(period) || period <= 0) {
    const source = typeof spec.period === "number" ? "fixed period" : `param "${spec.period.param}"`;

    throw new Error(`Indicator "${spec.id}": ${source} must be a positive integer, got ${String(period)}`);
  }

  return period;
}

export function indicatorSeriesKey(spec: IndicatorSpec, period: number, resolution: string): string {
  return `${resolution}|${spec.id}|${period}`;
}
