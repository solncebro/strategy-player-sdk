import { describe, it, expect } from "vitest";
import {
  computeIndicatorSeries,
  createRollingIndicator,
  evaluateIndicatorWindow,
  indicatorSeriesKey,
  resolveIndicatorPeriod,
} from "../src/indicators";
import type { Bar, IndicatorSpec, OiOhlc } from "../src";

// Deterministic PRNG (mulberry32) so the random series are reproducible.
function createRandom(seed: number): () => number {
  let state = seed;

  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STEP_MS = 1_800_000;

function makeRandomBarList(count: number, seed: number): Bar[] {
  const random = createRandom(seed);
  const barList: Bar[] = [];
  let price = 100;

  for (let i = 0; i < count; i++) {
    const open = price;
    const close = open * (1 + (random() - 0.5) * 0.04);
    const high = Math.max(open, close) * (1 + random() * 0.01);
    const low = Math.min(open, close) * (1 - random() * 0.01);

    barList.push({ time: i * STEP_MS, open, high, low, close, volume: 1000 * random() });
    price = close;
  }

  return barList;
}

function makeRandomOiMap(barList: Bar[], seed: number, gapShare: number): Map<number, OiOhlc> {
  const random = createRandom(seed);
  const oiByTime = new Map<number, OiOhlc>();
  let level = 1_000_000;

  for (const bar of barList) {
    const open = level;
    const close = open * (1 + (random() - 0.5) * 0.02);

    level = close;

    if (random() < gapShare) continue;

    oiByTime.set(bar.time, { time: bar.time, open, high: Math.max(open, close), low: Math.min(open, close), close });
  }

  return oiByTime;
}

// ---- Reference copies. Verbatim from /Users/sol/dev/solncebro/rubber/src/core/oiDivergence.ts
// (calculatePriceRangePercent :140-146, averageRangePercent :150-169, averageMovePercent :172-186,
// trendAverageFromBars :401-409). Only type annotations were adapted.
type SignalDirection = "short" | "long";

function calculatePriceRangePercent(high: number, low: number, direction: SignalDirection = "short"): number | null {
  if (!Number.isFinite(high) || !Number.isFinite(low) || low <= 0 || high < low) return null;

  const rangePercent = ((high - low) / (direction === "long" ? low : high)) * 100;

  return Number.isFinite(rangePercent) ? rangePercent : null;
}

function averageRangePercent(klineList: ReadonlyArray<Bar | null>, period: number, direction: SignalDirection): number | null {
  const filteredList = klineList.filter((kline): kline is Bar => kline !== null);

  if (filteredList.length < period) return null;

  const windowList = filteredList.slice(-period);
  let average = 0;

  for (const [index, kline] of windowList.entries()) {
    if (!Number.isFinite(kline.open) || kline.open <= 0) return null;

    const rangePercent = calculatePriceRangePercent(kline.high, kline.low, direction);

    if (rangePercent === null) return null;

    average += (rangePercent - average) / (index + 1);
  }

  return Number.isFinite(average) ? average : null;
}

function averageMovePercent(klineList: ReadonlyArray<{ open: number; close: number } | null>, period: number): number | null {
  const filteredList = klineList.filter((kline): kline is { open: number; close: number } => kline !== null);

  if (filteredList.length < period) return null;

  const windowList = filteredList.slice(-period);
  let sum = 0;

  for (const kline of windowList) {
    if (kline.open <= 0) return null;
    sum += (Math.abs(kline.open - kline.close) / kline.open) * 100;
  }

  return sum / period;
}

function trendAverageFromBars(barList: ReadonlyArray<Bar>, index: number, period: number): number | null {
  if (index < period - 1 || index >= barList.length) return null;

  let sum = 0;

  for (let i = index - period + 1; i <= index; i++) sum += barList[i].close;

  return sum / period;
}
// ---- End of reference copies.

const PERIOD = 20;
const SPEC_LIST: IndicatorSpec[] = [
  { id: "sma", kind: "sma", period: PERIOD },
  { id: "rangeShort", kind: "avgRangePercent", period: PERIOD },
  { id: "rangeLong", kind: "avgRangePercent", period: PERIOD, direction: "long" },
  { id: "oiMove", kind: "avgOiMovePercent", period: PERIOD },
];

describe("indicator series vs rolling accumulator", () => {
  const barList = makeRandomBarList(500, 42);
  const oiByTime = makeRandomOiMap(barList, 7, 0.1);

  for (const spec of SPEC_LIST) {
    it(`${spec.id}: identical values (Object.is) on every bar`, () => {
      const series = computeIndicatorSeries(spec, PERIOD, barList, oiByTime);
      const rolling = createRollingIndicator(spec, PERIOD);
      let valueCount = 0;

      for (const bar of barList) {
        const rollingValue = rolling.push(bar, oiByTime.get(bar.time) ?? null);
        const seriesValue = series.get(bar.time) ?? null;

        expect(Object.is(rollingValue, seriesValue)).toBe(true);
        expect(rolling.current()).toBe(rollingValue);

        if (seriesValue !== null) valueCount++;
      }

      expect(valueCount).toBeGreaterThan(100);
    });
  }

  it("reset empties the accumulator", () => {
    const rolling = createRollingIndicator(SPEC_LIST[0], 3);

    for (const bar of barList.slice(0, 5)) rolling.push(bar);

    expect(rolling.current()).not.toBeNull();
    rolling.reset();
    expect(rolling.current()).toBeNull();
    expect(rolling.push(barList[5])).toBeNull();
  });
});

describe("indicators vs reference formulas (rubber)", () => {
  const barList = makeRandomBarList(300, 99);
  const oiByTime = makeRandomOiMap(barList, 5, 0.1);

  it("sma equals trendAverageFromBars", () => {
    for (let index = 0; index < barList.length; index++) {
      const expected = trendAverageFromBars(barList, index, PERIOD);
      const actual = evaluateIndicatorWindow(SPEC_LIST[0], PERIOD, barList.slice(Math.max(0, index - PERIOD), index + 1));

      expect(Object.is(actual, expected)).toBe(true);
    }
  });

  it("sma on the previous bar equals the prior-average definition", () => {
    const series = computeIndicatorSeries(SPEC_LIST[0], PERIOD, barList);

    for (let index = PERIOD; index < barList.length; index++) {
      expect(Object.is(series.get(barList[index - 1].time) ?? null, trendAverageFromBars(barList, index - 1, PERIOD))).toBe(true);
    }
  });

  for (const direction of ["short", "long"] as const) {
    it(`avgRangePercent (${direction}) equals averageRangePercent over the period + 1 bars`, () => {
      const spec: IndicatorSpec = { id: "r", kind: "avgRangePercent", period: PERIOD, direction };

      for (let index = 0; index < barList.length; index++) {
        const windowList = barList.slice(Math.max(0, index - PERIOD), index + 1);
        const expected = averageRangePercent(windowList, PERIOD, direction);

        expect(Object.is(evaluateIndicatorWindow(spec, PERIOD, windowList), expected)).toBe(true);
      }
    });
  }

  it("avgRangePercent returns null like the reference when a bar has open <= 0 or an invalid range", () => {
    const spec: IndicatorSpec = { id: "r", kind: "avgRangePercent", period: 3 };
    const base = barList.slice(0, 4);
    const brokenOpen = base.map((bar, i) => (i === 2 ? { ...bar, open: 0 } : bar));
    const brokenRange = base.map((bar, i) => (i === 3 ? { ...bar, low: bar.high + 1 } : bar));
    const brokenLow = base.map((bar, i) => (i === 3 ? { ...bar, low: 0 } : bar));

    for (const windowList of [brokenOpen, brokenRange, brokenLow]) {
      expect(averageRangePercent(windowList, 3, "short")).toBeNull();
      expect(evaluateIndicatorWindow(spec, 3, windowList)).toBeNull();
    }
  });

  it("avgOiMovePercent equals averageMovePercent over the period + 1 candles (with gaps)", () => {
    for (let index = 0; index < barList.length; index++) {
      const windowStart = Math.max(0, index - PERIOD);
      const windowBarList = barList.slice(windowStart, index + 1);
      const oiWindow = windowBarList.map((bar) => oiByTime.get(bar.time) ?? null);
      const expected = averageMovePercent(oiWindow, PERIOD);

      expect(Object.is(evaluateIndicatorWindow(SPEC_LIST[3], PERIOD, windowBarList, oiWindow), expected)).toBe(true);
    }
  });

  it("avgOiMovePercent returns null like the reference when a candle has open <= 0", () => {
    const oiWindow: Array<OiOhlc | null> = [
      { time: 0, open: 10, high: 11, low: 9, close: 10.5 },
      { time: 1, open: 0, high: 1, low: 0, close: 1 },
      { time: 2, open: 10, high: 11, low: 9, close: 10.5 },
    ];

    expect(averageMovePercent(oiWindow, 2)).toBeNull();
    expect(evaluateIndicatorWindow(SPEC_LIST[3], 2, [], oiWindow)).toBeNull();
  });
});

describe("warm-up", () => {
  const barList = makeRandomBarList(30, 3);
  const oiByTime = makeRandomOiMap(barList, 4, 0);

  it("sma is null until `period` bars exist", () => {
    const series = computeIndicatorSeries({ id: "s", kind: "sma", period: 5 }, 5, barList);

    expect(series.has(barList[3].time)).toBe(false);
    expect(series.has(barList[4].time)).toBe(true);
  });

  it("avgRangePercent and avgOiMovePercent are null until `period` values exist", () => {
    const rangeSeries = computeIndicatorSeries({ id: "r", kind: "avgRangePercent", period: 5 }, 5, barList);
    const oiSeries = computeIndicatorSeries({ id: "o", kind: "avgOiMovePercent", period: 5 }, 5, barList, oiByTime);

    expect(rangeSeries.has(barList[3].time)).toBe(false);
    expect(rangeSeries.has(barList[4].time)).toBe(true);
    expect(oiSeries.has(barList[3].time)).toBe(false);
    expect(oiSeries.has(barList[4].time)).toBe(true);
  });

  it("avgOiMovePercent stays null without any open-interest candles", () => {
    expect(computeIndicatorSeries({ id: "o", kind: "avgOiMovePercent", period: 5 }, 5, barList).size).toBe(0);
  });

  it("rejects an unsupported kind", () => {
    const spec = { id: "x", kind: "nope", period: 3 } as unknown as IndicatorSpec;

    expect(() => evaluateIndicatorWindow(spec, 3, barList)).toThrow(/Unsupported indicator kind/);
  });
});

describe("resolveIndicatorPeriod", () => {
  const getParam = (key: string, def: number): number => (key === "avgPeriod" ? 12 : def);

  it("returns a fixed period as is", () => {
    expect(resolveIndicatorPeriod({ id: "a", kind: "sma", period: 7 }, getParam)).toBe(7);
  });

  it("reads the param when present", () => {
    expect(resolveIndicatorPeriod({ id: "a", kind: "sma", period: { param: "avgPeriod", default: 5 } }, getParam)).toBe(12);
  });

  it("falls back to the default when the param is absent", () => {
    expect(resolveIndicatorPeriod({ id: "a", kind: "sma", period: { param: "missing", default: 5 } }, getParam)).toBe(5);
  });

  it("throws on a non-integer, zero or negative period", () => {
    expect(() => resolveIndicatorPeriod({ id: "a", kind: "sma", period: 2.5 }, getParam)).toThrow(/positive integer/);
    expect(() => resolveIndicatorPeriod({ id: "a", kind: "sma", period: 0 }, getParam)).toThrow(/positive integer/);
    expect(() => resolveIndicatorPeriod({ id: "a", kind: "sma", period: { param: "p", default: -3 } }, getParam)).toThrow(/positive integer/);
    expect(() => resolveIndicatorPeriod({ id: "a", kind: "sma", period: { param: "p", default: Number.NaN } }, getParam)).toThrow(/positive integer/);
  });

  it("builds the series key", () => {
    expect(indicatorSeriesKey({ id: "a", kind: "sma", period: 7 }, 7, "30")).toBe("30|a|7");
  });
});
