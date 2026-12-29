import { describe, expect, it } from "vitest";
import type { Bar, Strategy, TradingDay } from "../src";
import { StrategyRuntimeContext } from "../src/runtime";
import { MockTradingEnv } from "../src/testing";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function makeDay(index: number): TradingDay {
  const dayStart = index * DAY_MS;

  return {
    date: `2026-01-0${index + 1}`,
    dayStart,
    dayEnd: dayStart + DAY_MS,
    regularOpen: dayStart + 9 * HOUR_MS,
    regularClose: dayStart + 16 * HOUR_MS,
  };
}

function makeBar(time: number): Bar {
  return { time, open: 100, high: 101, low: 99, close: 100, volume: 10 };
}

describe("getTradingDay", () => {
  const dayList = [makeDay(2), makeDay(0), makeDay(1)];

  it("returns the day that contains the current bar", () => {
    const runtime = new StrategyRuntimeContext(1000, { tradingDayList: dayList });

    runtime.processBar(makeBar(DAY_MS + 5 * HOUR_MS));

    expect(runtime.getTradingDay()?.date).toBe("2026-01-02");
  });

  it("includes dayStart and excludes dayEnd", () => {
    const runtime = new StrategyRuntimeContext(1000, { tradingDayList: dayList });

    runtime.processBar(makeBar(DAY_MS));
    expect(runtime.getTradingDay()?.date).toBe("2026-01-02");

    runtime.processBar(makeBar(2 * DAY_MS - 1));
    expect(runtime.getTradingDay()?.date).toBe("2026-01-02");

    runtime.processBar(makeBar(2 * DAY_MS));
    expect(runtime.getTradingDay()?.date).toBe("2026-01-03");
  });

  it("returns null before any bar, for an empty list and outside every day", () => {
    const runtime = new StrategyRuntimeContext(1000, { tradingDayList: dayList });

    expect(runtime.getTradingDay()).toBeNull();

    runtime.processBar(makeBar(10 * DAY_MS));
    expect(runtime.getTradingDay()).toBeNull();

    const emptyRuntime = new StrategyRuntimeContext(1000);

    emptyRuntime.processBar(makeBar(0));
    expect(emptyRuntime.getTradingDay()).toBeNull();
  });

  it("returns null in a gap between two days", () => {
    const gapDayList: TradingDay[] = [
      { ...makeDay(0), dayEnd: 12 * HOUR_MS },
      { ...makeDay(1), dayStart: DAY_MS },
    ];
    const runtime = new StrategyRuntimeContext(1000, { tradingDayList: gapDayList });

    runtime.processBar(makeBar(18 * HOUR_MS));

    expect(runtime.getTradingDay()).toBeNull();
  });

  it("works through MockTradingEnv options", () => {
    const strategy: Strategy = { name: "trading-day", version: "1", params: {}, onBar() {} };
    const mock = new MockTradingEnv(strategy, { tradingDayList: dayList });

    mock.feedBar(makeBar(5 * HOUR_MS), { ma25: 0, ma50: 0, ma100: 0, ma200: 0 });

    expect(mock.getRuntime().getTradingDay()?.date).toBe("2026-01-01");
    expect(mock.getRuntime().getTradingDay()?.regularClose).toBe(16 * HOUR_MS);
  });

  it("does not keep a reference to the caller's list", () => {
    const list = [makeDay(0)];
    const runtime = new StrategyRuntimeContext(1000, { tradingDayList: list });

    list.length = 0;
    runtime.processBar(makeBar(HOUR_MS));

    expect(runtime.getTradingDay()?.date).toBe("2026-01-01");
  });
});
