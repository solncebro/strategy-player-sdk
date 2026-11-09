import { describe, expect, it } from "vitest";
import type { Bar, FilledOrder, Strategy } from "../src";
import { StrategyRuntimeContext } from "../src/runtime";
import { MockTradingEnv } from "../src/testing";

const ENTRY_BAR: Bar = {
  time: 1000,
  open: 100,
  high: 100,
  low: 100,
  close: 100,
  volume: 100,
};

describe("stop-loss slippage", () => {
  it.each(["long", "short"] as const)("charges 3%% of the full %s position and updates callback balance and equity", (side) => {
    const runtime = new StrategyRuntimeContext(10000, {
      stopLossSlippagePercent: 3,
      commission: { makerRate: 0.0002, takerRate: 0.0004 },
      fundingRateList: [{ time: 2000, rate: 0.001 }],
    });
    const filledOrderList: FilledOrder[] = [];
    const callbackBalanceList: number[] = [];
    const strategy: Strategy = {
      name: "stop-slippage",
      version: "1",
      params: {},
      onBar() {},
      onOrderFill(order, env) {
        filledOrderList.push(order);
        callbackBalanceList.push(env.getBalance());
      },
    };
    runtime.setStrategy(strategy);
    runtime.processBar(ENTRY_BAR);

    if (side === "long") runtime.openLong(1000, { stopLoss: 90, stopLossReason: "custom", tag: "tag" });
    else runtime.openShort(1000, { stopLoss: 110, stopLossReason: "custom", tag: "tag" });

    runtime.processBar({ ...ENTRY_BAR, time: 2000 });
    runtime.processBar({ ...ENTRY_BAR, time: 3000, low: 90, high: 110 });

    const result = runtime.getResult();
    const trade = result.tradeList[0];
    const exitPrice = side === "long" ? 90 : 110;
    const expectedCommission = 0.4 + exitPrice / 100 * 0.4;
    const expectedFunding = side === "long" ? -1 : 1;

    expect(trade).toMatchObject({
      sizeUsd: 1000,
      entryPrice: 100,
      exitPrice,
      exitReason: "custom",
      tag: "tag",
      pnl: -130,
      pnlPercent: -13,
      slippage: 30,
      slippagePercent: 3,
      funding: expectedFunding,
    });
    expect(trade.commission).toBeCloseTo(expectedCommission, 10);
    expect(trade.netPnl).toBeCloseTo(-130 - expectedCommission + expectedFunding, 10);
    expect(runtime.getBalance()).toBeCloseTo(10000 + trade.netPnl, 10);
    expect(callbackBalanceList).toHaveLength(1);
    expect(callbackBalanceList[0]).toBeCloseTo(runtime.getBalance(), 10);
    expect(filledOrderList[0]).toMatchObject({ type: "stop", price: exitPrice, amountUsd: 1000 });
    expect(result.equityList.at(-1)?.balance).toBeCloseTo(runtime.getBalance(), 10);
  });

  it.each([undefined, 0, 100])("supports the default and boundary setting %s", (stopLossSlippagePercent) => {
    const runtime = new StrategyRuntimeContext(10000, { stopLossSlippagePercent });
    runtime.processBar(ENTRY_BAR);
    runtime.openLong(1000, { stopLoss: 90 });
    runtime.processBar({ ...ENTRY_BAR, time: 2000, low: 90 });

    const trade = runtime.getResult().tradeList[0];
    const expectedSlippage = (stopLossSlippagePercent ?? 0) * 10;

    expect(trade.slippage).toBe(expectedSlippage);
    expect(trade.slippagePercent).toBe(stopLossSlippagePercent ?? 0);
    expect(trade.pnl).toBe(-100 - expectedSlippage);
    expect(trade.pnlPercent).toBeCloseTo(-10 - (stopLossSlippagePercent ?? 0), 10);
  });

  it.each([-1, 101, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("rejects invalid setting %s", (stopLossSlippagePercent) => {
    expect(() => new StrategyRuntimeContext(10000, { stopLossSlippagePercent })).toThrow("stopLossSlippagePercent");
  });

  it.each([
    { side: "long", stopLoss: 100, pnl: 0 },
    { side: "short", stopLoss: 100, pnl: 0 },
    { side: "long", stopLoss: 100.01, pnl: 0.1 },
    { side: "short", stopLoss: 99.99, pnl: 0.1 },
  ] as const)("does not charge $side stop at $stopLoss even when fees make the net result negative", ({ side, stopLoss, pnl }) => {
    const runtime = new StrategyRuntimeContext(10000, {
      stopLossSlippagePercent: 3,
      commission: { makerRate: 0.0002, takerRate: 0.0004 },
    });
    runtime.processBar(ENTRY_BAR);

    if (side === "long") runtime.openLong(1000, { stopLoss });
    else runtime.openShort(1000, { stopLoss });

    runtime.processBar({ ...ENTRY_BAR, time: 2000, low: 99, high: 101 });

    const trade = runtime.getResult().tradeList[0];

    expect(trade.pnl).toBeCloseTo(pnl, 10);
    expect(trade.netPnl).toBeLessThan(0);
    expect(trade.slippage).toBe(0);
    expect(trade.slippagePercent).toBe(0);
    expect(runtime.getBalance()).toBeCloseTo(10000 + trade.netPnl, 10);
  });

  it.each(["stop_loss", "stop_loss_emergency|15", "close_stop|8"])("does not charge a market exit labeled %s", (exitReason) => {
    const runtime = new StrategyRuntimeContext(10000, { stopLossSlippagePercent: 3 });
    runtime.processBar(ENTRY_BAR);
    runtime.openLong(1000, { stopLoss: 90 });
    runtime.processBar({ ...ENTRY_BAR, time: 2000, open: 95, high: 95, low: 95, close: 95 });
    runtime.closePosition(undefined, exitReason);

    expect(runtime.getResult().tradeList[0]).toMatchObject({
      exitReason,
      pnl: -50,
      pnlPercent: -5,
      slippage: 0,
      slippagePercent: 0,
    });
  });

  it("does not charge a losing take-profit or forced close", () => {
    const runtime = new StrategyRuntimeContext(10000, { stopLossSlippagePercent: 3 });
    runtime.processBar(ENTRY_BAR);
    runtime.openLong(1000, { takeProfit: 90, takeProfitReason: "stop_loss" });
    runtime.openLong(500);
    runtime.processBar({ ...ENTRY_BAR, time: 2000, open: 95, high: 95, low: 95, close: 95 });
    runtime.forceCloseAll();

    const tradeList = runtime.getResult().tradeList;

    expect(tradeList).toHaveLength(2);
    expect(tradeList.map((trade) => trade.pnl)).toEqual([-100, -25]);
    expect(tradeList.map((trade) => trade.slippage)).toEqual([0, 0]);
    expect(tradeList.map((trade) => trade.slippagePercent)).toEqual([0, 0]);
  });

  it("charges stops on the limit entry candle through the testing adapter", () => {
    const strategy: Strategy = {
      name: "entry-stop-slippage",
      version: "1",
      params: {},
      onBar(_bar, _maValues, env) {
        if (env.getBarIndex() === 0) env.placeLimitOrder("buy", 100, 1000);
      },
      onOrderFill(order, env) {
        if (order.type === "limit" && order.positionId) env.setStopLoss(order.positionId, 90, "custom");
      },
    };
    const environment = new MockTradingEnv(strategy, { stopLossSlippagePercent: 3 });
    const maValues = { ma25: 0, ma50: 0, ma100: 0, ma200: 0 };
    environment.feedBar(ENTRY_BAR, maValues);
    environment.feedBar({ ...ENTRY_BAR, time: 2000, low: 80 }, maValues);

    expect(environment.getTradeList()[0]).toMatchObject({
      entryTime: 2000,
      exitTime: 2000,
      exitPrice: 90,
      pnl: -130,
      slippage: 30,
      slippagePercent: 3,
    });
    expect(environment.getBalance()).toBe(9870);
    expect(environment.getEquityList().at(-1)?.balance).toBe(9870);
  });

  it("charges only closed losing positions using their individual sizes", () => {
    const runtime = new StrategyRuntimeContext(10000, { stopLossSlippagePercent: 3 });
    runtime.processBar(ENTRY_BAR);
    runtime.openLong(1000, { stopLoss: 90 });
    runtime.openLong(500, { stopLoss: 95 });
    runtime.openShort(200, { stopLoss: 110 });
    runtime.processBar({ ...ENTRY_BAR, time: 2000, low: 90 });

    const result = runtime.getResult();

    expect(result.tradeList).toHaveLength(2);
    expect(result.tradeList.map((trade) => trade.slippage)).toEqual([30, 15]);
    expect(result.tradeList.map((trade) => trade.pnl)).toEqual([-130, -40]);
    expect(runtime.getBalance()).toBe(9830);
    expect(runtime.getPositionList()).toHaveLength(1);
    expect(result.equityList.at(-1)?.balance).toBe(9830);
  });

  it("restores configured slippage and already charged trades from a snapshot", () => {
    const original = new StrategyRuntimeContext(10000, { stopLossSlippagePercent: 3 });
    original.processBar(ENTRY_BAR);
    original.openLong(1000, { stopLoss: 90 });
    original.processBar({ ...ENTRY_BAR, time: 2000, low: 90 });
    original.openShort(500, { stopLoss: 110 });

    const snapshot = original.getSnapshot();
    const restored = new StrategyRuntimeContext(10000, { stopLossSlippagePercent: 1 });
    restored.restoreSnapshot(snapshot);
    const nextBar = { ...ENTRY_BAR, time: 3000, high: 110 };
    original.processBar(nextBar);
    restored.processBar(nextBar);

    expect(snapshot.stopLossSlippagePercent).toBe(3);
    expect(restored.getSnapshot()).toEqual(original.getSnapshot());
    expect(restored.getResult().tradeList.map((trade) => trade.slippage)).toEqual([30, 15]);
    expect(restored.getBalance()).toBe(9805);
  });

  it("restores legacy snapshots without the setting or trade costs as zero", () => {
    const original = new StrategyRuntimeContext(10000);
    original.processBar(ENTRY_BAR);
    original.openLong(1000, { stopLoss: 90 });
    original.processBar({ ...ENTRY_BAR, time: 2000, low: 90 });
    original.openShort(500, { stopLoss: 110 });

    const snapshot = original.getSnapshot();
    delete snapshot.stopLossSlippagePercent;
    delete snapshot.tradeList[0].slippage;
    delete snapshot.tradeList[0].slippagePercent;
    const restored = new StrategyRuntimeContext(10000, { stopLossSlippagePercent: 3 });
    restored.restoreSnapshot(snapshot);
    restored.processBar({ ...ENTRY_BAR, time: 3000, high: 110 });

    expect(restored.getSnapshot().stopLossSlippagePercent).toBe(0);
    expect(restored.getResult().tradeList[0].pnl).toBe(-100);
    expect(restored.getResult().tradeList[1]).toMatchObject({ pnl: -50, slippage: 0, slippagePercent: 0 });
    expect(restored.getBalance()).toBe(9850);
  });

  it.each([-1, 101, Number.NaN, Number.POSITIVE_INFINITY])("rejects snapshot setting %s without changing state", (stopLossSlippagePercent) => {
    const runtime = new StrategyRuntimeContext(10000, { stopLossSlippagePercent: 3 });
    runtime.processBar(ENTRY_BAR);
    runtime.openLong(1000, { stopLoss: 90 });

    const before = runtime.getSnapshot();
    const snapshot = { ...before, stopLossSlippagePercent };

    expect(() => runtime.restoreSnapshot(snapshot)).toThrow("stopLossSlippagePercent");
    expect(runtime.getSnapshot()).toEqual(before);
  });
});
