import { describe, it, expect } from "vitest";
import { StrategyRuntimeContext } from "../src/runtime";
import type { Bar, FilledOrder, Strategy, TradingEnv } from "../src";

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

function stopOnFillStrategy(): Strategy {
  return {
    name: "stop-on-fill",
    version: "1.0",
    onBar() {},
    onOrderFill(order: FilledOrder, env: TradingEnv) {
      if (order.type !== "limit" || !order.positionId) return;
      const stop = order.side === "sell" ? order.price * 1.15 : order.price * 0.85;
      env.setStopLoss(order.positionId, stop);
    },
  };
}

describe("entry-bar stop-loss", () => {
  it("SHORT: fires on the entry candle when the candle high blows past the stop", () => {
    const ctx = new StrategyRuntimeContext(10000);
    ctx.setStrategy(stopOnFillStrategy());

    ctx.processBar(bar({ time: 1000, open: 100, high: 100, low: 100, close: 100 }));
    ctx.placeLimitOrder("sell", 100, 1000);

    ctx.processBar(bar({ time: 2000, open: 100, high: 200, low: 90, close: 200 }));

    const { tradeList } = ctx.getResult();

    expect(ctx.getPositionList()).toHaveLength(0);
    expect(tradeList).toHaveLength(1);
    expect(tradeList[0].side).toBe("short");
    expect(tradeList[0].entryPrice).toBe(100);
    expect(tradeList[0].exitPrice).toBeCloseTo(115, 5);
    expect(tradeList[0].exitReason).toBe("stop_loss");
    expect(tradeList[0].entryTime).toBe(2000);
    expect(tradeList[0].exitTime).toBe(2000);
    expect(tradeList[0].pnl).toBeCloseTo(-150, 5);
  });

  it("LONG entered at the candle low: stop below is NOT breached on the entry candle", () => {
    const ctx = new StrategyRuntimeContext(10000);
    ctx.setStrategy(stopOnFillStrategy());

    ctx.processBar(bar({ time: 1000, open: 110, high: 110, low: 110, close: 110 }));
    ctx.placeLimitOrder("buy", 100, 1000);

    ctx.processBar(bar({ time: 2000, open: 105, high: 112, low: 100, close: 108 }));

    const positionList = ctx.getPositionList();

    expect(positionList).toHaveLength(1);
    expect(positionList[0].side).toBe("long");
    expect(positionList[0].entryPrice).toBe(100);
    expect(ctx.getResult().tradeList).toHaveLength(0);
  });

  it("MARKET entry (opens at bar close in onBar): no stop check on the entry candle", () => {
    const ctx = new StrategyRuntimeContext(10000);

    ctx.processBar(bar({ time: 1000, open: 100, high: 200, low: 90, close: 100 }));
    ctx.openShort(1000, { stopLoss: 115 });

    expect(ctx.getPositionList()).toHaveLength(1);

    ctx.processBar(bar({ time: 2000, open: 100, high: 110, low: 95, close: 105 }));
    expect(ctx.getPositionList()).toHaveLength(1);
    expect(ctx.getResult().tradeList).toHaveLength(0);
  });
});
