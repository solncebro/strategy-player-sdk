import { describe, it, expect } from "vitest";
import { MockTradingEnv } from "../src/testing";
import { defineStrategy } from "../src";
import { PaperStrategyRunner } from "../src/live";
import { computeIndicatorSeries } from "../src/indicators";
import type { Bar, IndicatorSpec, MaValues, OiOhlc } from "../src";

const ZERO_MA: MaValues = { ma25: 0, ma50: 0, ma100: 0, ma200: 0 };

function makeBar(close: number, time = 1000000, high?: number, low?: number): Bar {
  return {
    time,
    open: close,
    high: high ?? close + 10,
    low: low ?? close - 10,
    close,
    volume: 100,
  };
}

describe("MockTradingEnv", () => {
  it("carries setPositionDisplay data into the closed Trade.display", () => {
    const strategy = defineStrategy({
      name: "display",
      version: "1.0",
      params: {},
      onBar(_bar, _ma, env) {
        if (env.getPositionList().length === 0) {
          env.openLong(100);
          const pos = env.getPositionList()[0];
          env.setPositionDisplay?.(pos.id, { range: "0.1%–0.5%", period: "4h" });
        } else {
          env.closeAllPositions();
        }
      },
    });

    const mock = new MockTradingEnv(strategy);
    mock.feedBar(makeBar(100), ZERO_MA);
    mock.feedBar(makeBar(110), ZERO_MA);

    const trades = mock.getTradeList();

    expect(trades).toHaveLength(1);
    expect(trades[0].display).toEqual({ range: "0.1%–0.5%", period: "4h" });
  });

  it("calls init exactly once before first onBar", () => {
    const calls: string[] = [];

    const strategy = defineStrategy({
      name: "trace",
      version: "1.0",
      params: {},
      init() {
        calls.push("init");
      },
      onBar() {
        calls.push("onBar");
      },
    });

    const mock = new MockTradingEnv(strategy);
    mock.feedBar(makeBar(100), ZERO_MA);
    mock.feedBar(makeBar(101), ZERO_MA);

    expect(calls).toEqual(["init", "onBar", "onBar"]);
  });

  it("delegates trade lifecycle to StrategyRuntimeContext", () => {
    const strategy = defineStrategy({
      name: "long-and-close",
      version: "1.0",
      params: {},
      onBar(bar, _ma, env) {
        if (env.getBarIndex() === 0) {
          env.openLong(100);
        } else if (env.getBarIndex() === 1 && env.getPosition()?.side === "long") {
          env.closeLong();
        }
      },
    });

    const mock = new MockTradingEnv(strategy);
    mock.feedBar(makeBar(100), ZERO_MA);
    mock.feedBar(makeBar(110, 2000000), ZERO_MA);

    const tradeList = mock.getTradeList();
    expect(tradeList).toHaveLength(1);
    expect(tradeList[0].entryPrice).toBe(100);
    expect(tradeList[0].exitPrice).toBe(110);
    expect(tradeList[0].pnl).toBe(10);
    expect(mock.getBalance()).toBe(10010);
  });

  it("captures emitted events", () => {
    const strategy = defineStrategy({
      name: "emitter",
      version: "1.0",
      params: {},
      onBar(_bar, _ma, env) {
        env.emitEvent("tick", { idx: env.getBarIndex() });
      },
    });

    const mock = new MockTradingEnv(strategy);
    mock.feedBars([
      { bar: makeBar(100, 1000), maValues: ZERO_MA },
      { bar: makeBar(101, 2000), maValues: ZERO_MA },
    ]);

    const events = mock.getEventList();
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe("tick");
    expect(events[0].data).toEqual({ idx: 0 });
    expect(events[1].time).toBe(2000);
  });

  it("end() calls onEnd and forces position closure", () => {
    const calls: string[] = [];

    const strategy = defineStrategy({
      name: "force-close",
      version: "1.0",
      params: {},
      onBar(_bar, _ma, env) {
        if (env.getBarIndex() === 0) env.openLong(100);
      },
      onEnd() {
        calls.push("onEnd");
      },
    });

    const mock = new MockTradingEnv(strategy);
    mock.feedBar(makeBar(100), ZERO_MA);
    mock.feedBar(makeBar(105, 2000000), ZERO_MA);
    mock.end();

    expect(calls).toEqual(["onEnd"]);
    expect(mock.getOpenPositionList()).toHaveLength(0);

    const tradeList = mock.getTradeList();
    expect(tradeList).toHaveLength(1);
    expect(tradeList[0].exitReason).toBe("end_of_data");
  });
});

describe("MockTradingEnv — requiredIndicators", () => {
  const STEP_MS = 1_800_000;

  function makeSeriesBarList(count: number): Bar[] {
    const barList: Bar[] = [];

    for (let i = 0; i < count; i++) {
      const close = 100 + Math.sin(i / 3) * 5 + i * 0.1;

      barList.push({ time: i * STEP_MS, open: close - 0.5, high: close + 1 + (i % 4), low: close - 1 - (i % 3), close, volume: 10 });
    }

    return barList;
  }

  const specList: IndicatorSpec[] = [
    { id: "sma", kind: "sma", period: { param: "smaPeriod", default: 4 } },
    { id: "range", kind: "avgRangePercent", period: 5 },
    { id: "oi", kind: "avgOiMovePercent", period: 5 },
  ];

  function makeOiMap(barList: Bar[]): Map<number, OiOhlc> {
    const oiByTime = new Map<number, OiOhlc>();

    for (const [i, bar] of barList.entries()) {
      if (i % 7 === 3) continue;

      oiByTime.set(bar.time, { time: bar.time, open: 1000 + i, high: 1100 + i, low: 900, close: 1000 + i * 1.5 });
    }

    return oiByTime;
  }

  function makeIndicatorStrategy(seenList: Array<Record<string, number | null>>) {
    return defineStrategy({
      name: "indicator-reader",
      version: "1.0",
      params: { smaPeriod: 6 },
      requiredIndicators: specList,
      onBar(_bar, _ma, env) {
        seenList.push({
          sma: env.getIndicator?.("sma") ?? null,
          range: env.getIndicator?.("range") ?? null,
          oi: env.getIndicator?.("oi") ?? null,
          smaHistoryLast: env.getIndicatorHistory?.("sma", 2).at(-1) ?? null,
        });
      },
    });
  }

  it("serves the same numbers as computeIndicatorSeries (period resolved from params)", () => {
    const barList = makeSeriesBarList(40);
    const oiByTime = makeOiMap(barList);
    const seenList: Array<Record<string, number | null>> = [];
    const strategy = makeIndicatorStrategy(seenList);
    const mock = new MockTradingEnv(strategy, { auxSeriesData: { oiByTime: new Map(), liqLongByTime: new Map(), liqShortByTime: new Map(), lsrByTime: new Map(), oiOhlcByTime: oiByTime } });

    for (const bar of barList) mock.feedBar(bar, ZERO_MA);

    const smaSeries = computeIndicatorSeries(specList[0], 6, barList);
    const rangeSeries = computeIndicatorSeries(specList[1], 5, barList);
    const oiSeries = computeIndicatorSeries(specList[2], 5, barList, oiByTime);

    expect(seenList).toHaveLength(barList.length);

    for (const [i, bar] of barList.entries()) {
      expect(Object.is(seenList[i].sma, smaSeries.get(bar.time) ?? null)).toBe(true);
      expect(Object.is(seenList[i].smaHistoryLast, smaSeries.get(bar.time) ?? null)).toBe(true);
      expect(Object.is(seenList[i].range, rangeSeries.get(bar.time) ?? null)).toBe(true);
      expect(Object.is(seenList[i].oi, oiSeries.get(bar.time) ?? null)).toBe(true);
    }

    expect(seenList[0].sma).toBeNull();
    expect(seenList.at(-1)?.sma).not.toBeNull();
  });

  it("serves a secondary-timeframe indicator from timeframeDataList", () => {
    const dayMs = 86_400_000;
    const dailyBarList: Bar[] = [0, 1, 2, 3, 4].map((day) => ({ time: day * dayMs, open: 10, high: 12, low: 9, close: 10 + day, volume: 1 }));
    const seenList: Array<number | null> = [];
    const strategy = defineStrategy({
      name: "mtf-indicator",
      version: "1.0",
      params: {},
      requiredTimeframes: { "1D": 3 },
      requiredIndicators: [{ id: "dailySma", kind: "sma", period: 2, resolution: "1D" }],
      onBar(_bar, _ma, env) {
        seenList.push(env.getIndicator?.("dailySma", "1D") ?? null);
      },
    });
    const mock = new MockTradingEnv(strategy, { resolution: "60", timeframeDataList: [{ resolution: "1D", barList: dailyBarList }] });

    mock.feedBar({ time: 2 * dayMs, open: 1, high: 2, low: 1, close: 1, volume: 1 }, ZERO_MA);
    mock.feedBar({ time: 3 * dayMs, open: 1, high: 2, low: 1, close: 1, volume: 1 }, ZERO_MA);

    // day 0 and 1 closed at t = 2 days → sma(10, 11) = 10.5; day 2 closes at t = 3 days → sma(11, 12) = 11.5
    expect(seenList).toEqual([10.5, 11.5]);
  });

  it("rejects an invalid period at construction", () => {
    const strategy = defineStrategy({
      name: "bad-period",
      version: "1.0",
      params: { p: 0 },
      requiredIndicators: [{ id: "x", kind: "sma", period: { param: "p", default: 3 } }],
      onBar() {},
    });

    expect(() => new MockTradingEnv(strategy)).toThrow(/positive integer/);
  });

  it("paper runner warms the indicators during catch-up and empties them after a restore", () => {
    const barList = makeSeriesBarList(20);
    const seenList: Array<number | null> = [];
    const strategy = defineStrategy({
      name: "paper-indicator",
      version: "1.0",
      params: {},
      requiredIndicators: [{ id: "sma", kind: "sma", period: 4 }],
      onBar(_bar, _ma, env) {
        seenList.push(env.getIndicator?.("sma") ?? null);
      },
    });
    const paper = new PaperStrategyRunner(strategy, { resolution: "30" });

    for (const bar of barList.slice(0, 10)) paper.catchUpBar(bar);
    paper.feedClosedBar(barList[10]);

    const expected = computeIndicatorSeries({ id: "sma", kind: "sma", period: 4 }, 4, barList).get(barList[10].time) ?? null;

    expect(seenList).toHaveLength(1);
    expect(Object.is(seenList[0], expected)).toBe(true);

    const snapshot = paper.getSnapshot();

    paper.feedClosedBar(barList[11]);
    paper.restoreSnapshot(snapshot);
    paper.feedClosedBar(barList[11]);

    // The accumulators are not part of the snapshot: warm-up restarts, so the first bar after restore is null.
    expect(seenList.at(-1)).toBeNull();
  });
});
