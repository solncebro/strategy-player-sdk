import { describe, it, expect } from "vitest";
import { StrategyRuntimeContext } from "../src/runtime";
import type { Bar, TimeframeData } from "../src";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function makeBar(time: number, close: number): Bar {
  return { time, open: close, high: close + 10, low: close - 10, close, volume: 100 };
}

describe("StrategyRuntimeContext — host indicators", () => {
  it("serves main-timeframe values on the current bar, inclusive", () => {
    const ctx = new StrategyRuntimeContext(10000);
    ctx.setMainResolution("60");
    ctx.setIndicatorSeries("60", "avg", new Map([[HOUR_MS, 11], [2 * HOUR_MS, 12]]));

    ctx.processBar(makeBar(0, 100));
    expect(ctx.getIndicator("avg")).toBeNull();

    ctx.processBar(makeBar(HOUR_MS, 100));
    expect(ctx.getIndicator("avg")).toBe(11);
    expect(ctx.getIndicator("avg", "60")).toBe(11);

    ctx.processBar(makeBar(2 * HOUR_MS, 100));
    expect(ctx.getIndicator("avg")).toBe(12);
    expect(ctx.getIndicator("unknown")).toBeNull();
  });

  it("returns history oldest to newest including the current bar, null where missing", () => {
    const ctx = new StrategyRuntimeContext(10000);
    ctx.setMainResolution("60");
    ctx.setIndicatorSeries("60", "avg", new Map([[HOUR_MS, 11], [2 * HOUR_MS, 12]]));

    for (let i = 0; i < 3; i++) ctx.processBar(makeBar(i * HOUR_MS, 100));

    expect(ctx.getIndicatorHistory("avg", 1)).toEqual([12]);
    expect(ctx.getIndicatorHistory("avg", 2)).toEqual([11, 12]);
    expect(ctx.getIndicatorHistory("avg", 10)).toEqual([null, 11, 12]);
    expect(ctx.getIndicatorHistory("avg", 0)).toEqual([]);
    expect(ctx.getIndicatorHistory("unknown", 2)).toEqual([null, null]);
  });

  it("setIndicatorValue writes one value and null removes it", () => {
    const ctx = new StrategyRuntimeContext(10000);
    ctx.setMainResolution("60");
    ctx.processBar(makeBar(0, 100));

    ctx.setIndicatorValue("60", "avg", 0, 5);
    expect(ctx.getIndicator("avg")).toBe(5);

    ctx.setIndicatorValue("60", "avg", 0, null);
    expect(ctx.getIndicator("avg")).toBeNull();
  });

  it("returns null without a main resolution", () => {
    const ctx = new StrategyRuntimeContext(10000);
    ctx.processBar(makeBar(0, 100));

    expect(ctx.getIndicator("avg")).toBeNull();
    expect(ctx.getIndicatorHistory("avg", 3)).toEqual([]);
  });

  it("secondary timeframe changes only after that bar closes (look-ahead protected)", () => {
    const dailyBarList = [0, 1, 2, 3].map((day) => makeBar(day * DAY_MS, 100 + day));
    const timeframeDataList: TimeframeData[] = [{ resolution: "1D", barList: dailyBarList }];
    const ctx = new StrategyRuntimeContext(10000, { timeframeDataList });
    ctx.setMainResolution("60");
    ctx.setIndicatorSeries("1D", "dayAvg", new Map([[0, 1], [DAY_MS, 2], [2 * DAY_MS, 3]]));

    ctx.processBar(makeBar(0, 50));
    expect(ctx.getIndicator("dayAvg", "1D")).toBeNull();
    expect(ctx.getIndicatorHistory("dayAvg", 3, "1D")).toEqual([]);

    ctx.processBar(makeBar(HOUR_MS, 51));
    expect(ctx.getIndicator("dayAvg", "1D")).toBeNull();

    ctx.processBar(makeBar(DAY_MS, 52));
    expect(ctx.getIndicator("dayAvg", "1D")).toBe(1);
    expect(ctx.getIndicatorHistory("dayAvg", 3, "1D")).toEqual([1]);

    ctx.processBar(makeBar(DAY_MS + HOUR_MS, 53));
    expect(ctx.getIndicator("dayAvg", "1D")).toBe(1);

    ctx.processBar(makeBar(2 * DAY_MS, 54));
    expect(ctx.getIndicator("dayAvg", "1D")).toBe(2);
    expect(ctx.getIndicatorHistory("dayAvg", 2, "1D")).toEqual([1, 2]);
    expect(ctx.getIndicatorHistory("dayAvg", 5, "1D")).toEqual([1, 2]);
  });

  it("throws when reading an undeclared secondary timeframe", () => {
    const ctx = new StrategyRuntimeContext(10000);
    ctx.setMainResolution("60");
    ctx.processBar(makeBar(0, 100));

    expect(() => ctx.getIndicator("avg", "1D")).toThrow(/not loaded/);
  });

  it("peekOiOhlc reads the injected candle without side effects", () => {
    const ctx = new StrategyRuntimeContext(10000);
    const oiBar = { time: 0, open: 1, high: 2, low: 1, close: 2 };

    expect(ctx.peekOiOhlc(0)).toBeNull();
    ctx.setOiOhlc(0, oiBar);
    expect(ctx.peekOiOhlc(0)).toEqual(oiBar);
  });
});
