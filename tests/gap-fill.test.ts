import { describe, expect, it } from "vitest";
import type { Bar, FilledOrder, GapFillMode, Strategy, TradingEnv } from "../src";
import { StrategyRuntimeContext } from "../src/runtime";

interface BarArgs {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

function bar(args: BarArgs): Bar {
  return { time: args.time, open: args.open, high: args.high, low: args.low, close: args.close, volume: 100 };
}

const FLAT_BAR = bar({ time: 1000, open: 100, high: 100, low: 100, close: 100 });

interface RecordingRuntime {
  runtime: StrategyRuntimeContext;
  filledOrderList: FilledOrder[];
}

function createRuntime(gapFillMode?: GapFillMode, extra?: { stopLossSlippagePercent?: number; strategy?: Partial<Strategy> }): RecordingRuntime {
  const runtime = new StrategyRuntimeContext(10000, {
    gapFillMode,
    stopLossSlippagePercent: extra?.stopLossSlippagePercent,
  });
  const filledOrderList: FilledOrder[] = [];
  const strategy: Strategy = {
    name: "gap-fill",
    version: "1",
    params: {},
    onBar() {},
    onOrderFill(order, env) {
      filledOrderList.push(order);
      extra?.strategy?.onOrderFill?.(order, env);
    },
  };

  runtime.setStrategy(strategy);
  runtime.processBar(FLAT_BAR);

  return { runtime, filledOrderList };
}

describe("gap fill — stop-loss at start of candle", () => {
  it("default mode fills a long stop at the stop price even after a gap down", () => {
    const { runtime, filledOrderList } = createRuntime();

    runtime.openLong(1000, { stopLoss: 98 });
    runtime.processBar(bar({ time: 2000, open: 90, high: 92, low: 88, close: 91 }));

    expect(runtime.getResult().tradeList[0].exitPrice).toBe(98);
    expect(filledOrderList[0].price).toBe(98);
  });

  it("'open' mode fills a long stop at the candle open after a gap down", () => {
    const { runtime, filledOrderList } = createRuntime("open");

    runtime.openLong(1000, { stopLoss: 98 });
    runtime.processBar(bar({ time: 2000, open: 90, high: 92, low: 88, close: 91 }));

    expect(runtime.getResult().tradeList[0].exitPrice).toBe(90);
    expect(filledOrderList[0].price).toBe(90);
  });

  it("'open' mode without a gap fills at the stop price", () => {
    const { runtime } = createRuntime("open");

    runtime.openLong(1000, { stopLoss: 98 });
    runtime.processBar(bar({ time: 2000, open: 100, high: 101, low: 97, close: 99 }));

    expect(runtime.getResult().tradeList[0].exitPrice).toBe(98);
  });

  it("'open' mode fills a short stop at the candle open after a gap up", () => {
    const { runtime } = createRuntime("open");

    runtime.openShort(1000, { stopLoss: 102 });
    runtime.processBar(bar({ time: 2000, open: 110, high: 112, low: 108, close: 111 }));

    expect(runtime.getResult().tradeList[0].exitPrice).toBe(110);
  });

  it("'open' mode keeps charging stop-loss slippage on top of the gap price", () => {
    const { runtime } = createRuntime("open", { stopLossSlippagePercent: 3 });

    runtime.openLong(1000, { stopLoss: 98 });
    runtime.processBar(bar({ time: 2000, open: 90, high: 92, low: 88, close: 91 }));

    const trade = runtime.getResult().tradeList[0];

    expect(trade.exitPrice).toBe(90);
    expect(trade.slippage).toBeCloseTo(30, 8);
    expect(trade.pnl).toBeCloseTo(-130, 8);
  });
});

describe("gap fill — take-profit", () => {
  it.each([
    ["open", 108],
    ["exact", 105],
  ] as const)("long take-profit 105 after a gap up to 108 in %s mode", (mode, expectedExit) => {
    const { runtime } = createRuntime(mode);

    runtime.openLong(1000, { takeProfit: 105 });
    runtime.processBar(bar({ time: 2000, open: 108, high: 110, low: 107, close: 109 }));

    expect(runtime.getResult().tradeList[0].exitPrice).toBe(expectedExit);
  });

  it("short take-profit fills at the open after a gap down in 'open' mode", () => {
    const { runtime } = createRuntime("open");

    runtime.openShort(1000, { takeProfit: 95 });
    runtime.processBar(bar({ time: 2000, open: 92, high: 94, low: 90, close: 93 }));

    expect(runtime.getResult().tradeList[0].exitPrice).toBe(92);
  });
});

describe("gap fill — limit orders", () => {
  it.each([
    ["open", 92],
    ["exact", 95],
  ] as const)("limit buy 95 with a candle opening at 92 in %s mode", (mode, expectedEntry) => {
    const { runtime, filledOrderList } = createRuntime(mode);

    runtime.placeLimitOrder("buy", 95, 1000);
    runtime.processBar(bar({ time: 2000, open: 92, high: 96, low: 90, close: 94 }));

    expect(runtime.getPositionList()[0].entryPrice).toBe(expectedEntry);
    expect(filledOrderList[0].price).toBe(expectedEntry);
  });

  it.each([
    ["open", 108],
    ["exact", 105],
  ] as const)("limit sell 105 with a candle opening at 108 in %s mode", (mode, expectedEntry) => {
    const { runtime, filledOrderList } = createRuntime(mode);

    runtime.placeLimitOrder("sell", 105, 1000);
    runtime.processBar(bar({ time: 2000, open: 108, high: 110, low: 107, close: 109 }));

    expect(runtime.getPositionList()[0].entryPrice).toBe(expectedEntry);
    expect(filledOrderList[0].price).toBe(expectedEntry);
  });

  it("'open' mode fills a limit buy at its own price when the candle does not gap past it", () => {
    const { runtime } = createRuntime("open");

    runtime.placeLimitOrder("buy", 95, 1000);
    runtime.processBar(bar({ time: 2000, open: 100, high: 101, low: 94, close: 99 }));

    expect(runtime.getPositionList()[0].entryPrice).toBe(95);
  });

  it("'open' mode: an order placed from onOrderFill during the same candle fills at its own price", () => {
    const { runtime, filledOrderList } = createRuntime("open", {
      strategy: {
        onOrderFill(order: FilledOrder, env: TradingEnv) {
          if (order.type === "stop") env.placeLimitOrder("buy", 95, 500);
        },
      },
    });

    runtime.openLong(1000, { stopLoss: 98 });
    runtime.processBar(bar({ time: 2000, open: 90, high: 96, low: 88, close: 94 }));

    expect(filledOrderList.map((order) => order.price)).toEqual([90, 95]);
    expect(runtime.getPositionList()[0].entryPrice).toBe(95);
  });
});

describe("gap fill — entry candle stop", () => {
  it("'open' mode still fills the entry-candle stop at the stop price", () => {
    const { runtime } = createRuntime("open", {
      strategy: {
        onOrderFill(order: FilledOrder, env: TradingEnv) {
          if (order.type === "limit" && order.positionId) env.setStopLoss(order.positionId, order.price * 1.15);
        },
      },
    });

    runtime.placeLimitOrder("sell", 100, 1000);
    runtime.processBar(bar({ time: 2000, open: 100, high: 200, low: 90, close: 200 }));

    const tradeList = runtime.getResult().tradeList;

    expect(tradeList).toHaveLength(1);
    expect(tradeList[0].exitPrice).toBeCloseTo(115, 8);
  });
});
