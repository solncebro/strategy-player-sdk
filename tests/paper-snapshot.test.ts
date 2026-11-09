import { describe, expect, it } from "vitest";
import type { Bar, FilledOrder, MaValues, Strategy, TradingEnv } from "../src";
import { PaperStrategyRunner } from "../src/live";

const MA_VALUES: MaValues = { ma25: 0, ma50: 0, ma100: 0, ma200: 0 };

function makeBar(time: number, close: number, high = close + 1, low = close - 1): Bar {
  return { time, open: close, high, low, close, volume: 100 };
}

function createStrategy(): Strategy {
  let stage = 0;

  return {
    name: "snapshot-test",
    version: "1",
    params: {},
    init(env) {
      env.emitEvent("initialized", { size: env.getParam("positionSize", 50) });
    },
    onBar(_bar, _maValues, env) {
      if (stage === 0) {
        env.placeLimitOrder("buy", 100, env.getParam("positionSize", 50));
        stage = 1;
      }
    },
    onOrderFill(order: FilledOrder, env: TradingEnv) {
      if (!order.positionId) return;
      env.setStopLoss(order.positionId, 95, "guided_stop");
      env.setTakeProfit?.(order.positionId, 115, "guided_take");
      env.setPositionTag(order.positionId, "restored");
      env.setPositionDisplay?.(order.positionId, { note: "kept" });
      stage = 2;
    },
    getStateSnapshot() {
      return { stage };
    },
    restoreStateSnapshot(snapshot) {
      const restoredStage = snapshot.stage;

      if (typeof restoredStage !== "number") throw new Error("invalid strategy stage");
      stage = restoredStage;
    },
  };
}

function createInitTrackingStrategy(): { strategy: Strategy; tracker: { initCount: number; barCountSinceInit: number | null } } {
  const tracker: { initCount: number; barCountSinceInit: number | null } = { initCount: 0, barCountSinceInit: null };
  const strategy: Strategy = {
    name: "init-tracking",
    version: "1",
    params: {},
    init(env) {
      tracker.initCount += 1;
      tracker.barCountSinceInit = 0;
      env.emitEvent("initialized", {});
    },
    onBar() {
      if (tracker.barCountSinceInit === null) throw new Error("strategy instance was not initialized");
      tracker.barCountSinceInit += 1;
    },
  };

  return { strategy, tracker };
}

function createParams(): Record<string, number> {
  const shared = { positionSize: 200 };
  const params = Object.create(shared) as Record<string, number>;
  Object.defineProperty(params, "detectionOnly", { enumerable: true, get: () => 1 });

  return params;
}

describe("PaperStrategyRunner snapshots", () => {
  it("round-trips before initialization without calling strategy initialization", () => {
    const original = new PaperStrategyRunner(createStrategy(), { resolution: "30" });
    const snapshot = original.getSnapshot();
    const restored = new PaperStrategyRunner(createStrategy(), { resolution: "30" });
    restored.restoreSnapshot(snapshot);

    expect(restored.getSnapshot()).toEqual(snapshot);
    expect(restored.getEventList()).toEqual([]);
  });

  it("round-trips through JSON and continues identically from a pending entry through funding and close", () => {
    const options = {
      resolution: "30",
      params: createParams(),
      commission: { makerRate: 0.001, takerRate: 0.002 },
      fundingRateList: [{ time: 3000, rate: 0.01 }],
    };
    const original = new PaperStrategyRunner(createStrategy(), options);
    original.feedClosedBar(makeBar(1000, 105), MA_VALUES, undefined, 1_000_000);
    original.drainNewEventList();

    const serialized = JSON.stringify(original.getSnapshot());
    const restored = new PaperStrategyRunner(createStrategy(), {
      ...options,
      params: { positionSize: 1 },
    });
    restored.restoreSnapshot(JSON.parse(serialized));

    for (const runner of [original, restored]) {
      runner.feedClosedBar(makeBar(2000, 101, 106, 99), MA_VALUES, undefined, 1_100_000);
      runner.feedClosedBar(makeBar(3000, 110, 112, 100), MA_VALUES, undefined, 1_200_000);
      runner.feedClosedBar(makeBar(4000, 115, 116, 109), MA_VALUES, undefined, 1_300_000);
    }

    expect(restored.getSnapshot()).toEqual(original.getSnapshot());
    expect(restored.getTradeList()[0]).toMatchObject({
      positionId: "pos_1",
      exitReason: "guided_take",
      tag: "restored",
      display: { note: "kept" },
      funding: -2,
    });
    expect(restored.getRuntime().placeLimitOrder("buy", 90, 10)).toBe("order_2");
  });

  it("keeps captured OI history when the external provider changes", () => {
    const oiCloseByTime = new Map<number, number>();
    const provider = (time: number) => {
      const close = oiCloseByTime.get(time);

      return close === undefined ? null : { time, open: close, high: close, low: close, close };
    };
    const original = new PaperStrategyRunner(createStrategy(), { resolution: "30", oiProvider: provider });
    original.catchUpBar(makeBar(1000, 100));
    original.catchUpBar(makeBar(2000, 101));
    oiCloseByTime.set(1000, 10);

    expect(original.getRuntime().getOiOhlcHistory(10)).toEqual([
      { time: 1000, open: 10, high: 10, low: 10, close: 10 },
    ]);

    const snapshot = original.getSnapshot();
    oiCloseByTime.set(1000, 999);

    const restored = new PaperStrategyRunner(createStrategy(), { resolution: "30", oiProvider: provider });
    restored.restoreSnapshot(snapshot);

    expect(restored.getRuntime().getOiOhlcHistory(10)).toEqual([
      { time: 1000, open: 10, high: 10, low: 10, close: 10 },
    ]);

    restored.catchUpBar(makeBar(3000, 102));
    oiCloseByTime.set(2000, 20);

    expect(restored.getRuntime().getOiOhlcHistory(10)).toEqual([
      { time: 1000, open: 10, high: 10, low: 10, close: 10 },
      { time: 2000, open: 20, high: 20, low: 20, close: 20 },
    ]);
  });

  it("reattaches a shared parameter source after restore without changing the captured snapshot", () => {
    const original = new PaperStrategyRunner(createStrategy(), { resolution: "30", params: createParams() });
    const captured = original.getSnapshot();
    const shared = { positionSize: 300 };
    const params = Object.create(shared) as Record<string, number>;
    const restored = new PaperStrategyRunner(createStrategy(), { resolution: "30" });
    restored.restoreSnapshot(captured);
    restored.setParams(params);

    expect(restored.getRuntime().getParam("positionSize", 0)).toBe(300);

    shared.positionSize = 400;

    expect(restored.getRuntime().getParam("positionSize", 0)).toBe(400);
    expect(captured.runtimeSnapshot.params.positionSize).toBe(200);
    expect(restored.getSnapshot().runtimeSnapshot.params.positionSize).toBe(400);
  });

  it("takes a snapshot when the strategy state holds non-finite numbers and copies that state as is", () => {
    let state: Record<string, unknown> = { ratio: Number.NaN, nested: { limit: Number.POSITIVE_INFINITY } };
    const strategy: Strategy = {
      name: "opaque-state",
      version: "1",
      params: {},
      onBar() {},
      getStateSnapshot: () => state,
      restoreStateSnapshot(snapshot) {
        state = snapshot;
      },
    };
    const runner = new PaperStrategyRunner(strategy, { resolution: "30" });
    runner.feedClosedBar(makeBar(1000, 100), MA_VALUES);

    const snapshot = runner.getSnapshot();

    expect(snapshot.strategySnapshot).toEqual({ ratio: Number.NaN, nested: { limit: Number.POSITIVE_INFINITY } });
    expect(snapshot.strategySnapshot).not.toBe(state);
    expect(snapshot.strategySnapshot?.nested).not.toBe(state.nested);

    runner.restoreSnapshot(snapshot);

    expect(state).toEqual({ ratio: Number.NaN, nested: { limit: Number.POSITIVE_INFINITY } });
  });

  it("initializes the fresh strategy instance once when restoring an initialized snapshot", () => {
    const original = createInitTrackingStrategy();
    const originalRunner = new PaperStrategyRunner(original.strategy, { resolution: "30" });
    originalRunner.feedClosedBar(makeBar(1000, 100), MA_VALUES);
    const snapshot = JSON.parse(JSON.stringify(originalRunner.getSnapshot()));
    const fresh = createInitTrackingStrategy();
    const restoredRunner = new PaperStrategyRunner(fresh.strategy, { resolution: "30" });

    restoredRunner.restoreSnapshot(snapshot);

    expect(fresh.tracker.initCount).toBe(1);
    expect(restoredRunner.getEventList()).toEqual(originalRunner.getEventList());

    restoredRunner.feedClosedBar(makeBar(2000, 101), MA_VALUES);
    originalRunner.feedClosedBar(makeBar(2000, 101), MA_VALUES);

    expect(fresh.tracker.initCount).toBe(1);
    expect(restoredRunner.getSnapshot()).toEqual(originalRunner.getSnapshot());
  });

  it("does not initialize the strategy when restoring a snapshot taken before initialization", () => {
    const original = createInitTrackingStrategy();
    const snapshot = new PaperStrategyRunner(original.strategy, { resolution: "30" }).getSnapshot();
    const fresh = createInitTrackingStrategy();

    new PaperStrategyRunner(fresh.strategy, { resolution: "30" }).restoreSnapshot(snapshot);

    expect(fresh.tracker.initCount).toBe(0);
  });

  it("rejects malformed snapshots without mutating the runner and isolates returned copies", () => {
    const runner = new PaperStrategyRunner(createStrategy(), { resolution: "30", params: createParams() });
    runner.feedClosedBar(makeBar(1000, 105), MA_VALUES, undefined, 1_000_000);
    const before = runner.getSnapshot();
    const malformedVersion = { ...before, version: 2 };
    const malformedNumber = JSON.parse(JSON.stringify(before));
    malformedNumber.runtimeSnapshot.balance = Number.NaN;
    const malformedOrder = JSON.parse(JSON.stringify(before));
    delete malformedOrder.runtimeSnapshot.pendingOrderList[0].amountUsd;
    const unknownBookId = JSON.parse(JSON.stringify(before));
    unknownBookId.runtimeSnapshot.commissionByPositionId.push(["pos_99", 1]);

    expect(() => runner.restoreSnapshot(malformedVersion)).toThrow("unsupported paper runner version");
    expect(() => runner.restoreSnapshot(malformedNumber)).toThrow("finite number");
    expect(() => runner.restoreSnapshot(malformedOrder)).toThrow("amountUsd");
    expect(() => runner.restoreSnapshot(unknownBookId)).toThrow("unknown id");
    expect(runner.getSnapshot()).toEqual(before);

    before.runtimeSnapshot.params.positionSize = 1;
    before.volume24hByTime[0][1] = 1;

    const isolated = runner.getSnapshot();
    expect(isolated.runtimeSnapshot.params.positionSize).toBe(200);
    expect(isolated.volume24hByTime[0][1]).toBe(1_000_000);
  });
});
