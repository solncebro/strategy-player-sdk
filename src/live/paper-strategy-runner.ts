import type { BacktestEvent, Bar, MaValues, OiOhlc, ParamValue, Strategy } from "../types";
import { MockTradingEnv } from "../testing/mock-trading-env";
import type { MockTradingEnvOptions } from "../testing/mock-trading-env";
import type { PaperRunnerSnapshot } from "../snapshot.types";
import { assemblePaperSnapshot, validateAndClonePaperSnapshot } from "../snapshot-validation";

const ZERO_MA: MaValues = { ma25: 0, ma50: 0, ma100: 0, ma200: 0 };
const LIVE_RESOLUTION = "live";

export class PaperStrategyRunner extends MockTradingEnv {
  private drainedEventCount = 0;
  private volume24hByTime = new Map<number, number>();
  private isVolumeSeriesRegistered = false;
  private readonly resolution: string;

  constructor(strategy: Strategy, options?: MockTradingEnvOptions) {
    super(strategy, options);
    this.resolution = options?.resolution ?? LIVE_RESOLUTION;
    this.getRuntime().setMainResolution(this.resolution);
  }

  feedClosedBar(bar: Bar, maValues?: MaValues, oiBar?: OiOhlc, volume24hUsd?: number): void {
    if (oiBar) this.getRuntime().setOiOhlc(bar.time, oiBar);
    this.rememberVolume24h(bar.time, volume24hUsd);
    this.feedBar(bar, maValues ?? ZERO_MA);
  }

  catchUpBar(bar: Bar, maValues?: MaValues, oiBar?: OiOhlc, volume24hUsd?: number): void {
    if (oiBar) this.getRuntime().setOiOhlc(bar.time, oiBar);
    this.rememberVolume24h(bar.time, volume24hUsd);
    this.feedIndicators(bar);
    this.getRuntime().processBar(bar, maValues ?? ZERO_MA);
  }

  private rememberVolume24h(time: number, volume24hUsd?: number): void {
    if (volume24hUsd === undefined) return;

    this.volume24hByTime.set(time, volume24hUsd);

    if (this.isVolumeSeriesRegistered) return;

    this.getRuntime().setVolume24hForResolution(this.resolution, this.volume24hByTime);
    this.isVolumeSeriesRegistered = true;
  }

  drainNewEventList(): BacktestEvent[] {
    const eventList = this.getEventList();
    const newEventList = eventList.slice(this.drainedEventCount);

    this.drainedEventCount = eventList.length;

    return newEventList;
  }

  setParams(params: Record<string, ParamValue>): void {
    this.getRuntime().setParams(params);
  }

  getSnapshot(): PaperRunnerSnapshot {
    const runnerSnapshot = {
      version: 1,
      resolution: this.resolution,
      initialized: this.initialized,
      strategySnapshot: this.strategy.getStateSnapshot?.() ?? null,
      drainedEventCount: this.drainedEventCount,
      volume24hByTime: [...this.volume24hByTime.entries()],
    };

    return assemblePaperSnapshot(runnerSnapshot, this.getRuntime().getSnapshot());
  }

  restoreSnapshot(value: unknown): void {
    const snapshot = validateAndClonePaperSnapshot(value);

    if (snapshot.resolution !== this.resolution) {
      throw new Error(
        `Invalid snapshot: resolution ${snapshot.resolution} does not match runner resolution ${this.resolution}`,
      );
    }

    if (snapshot.strategySnapshot !== null && !this.strategy.restoreStateSnapshot) {
      throw new Error("Invalid snapshot: strategy cannot restore its saved state");
    }

    if (snapshot.initialized && !this.initialized) this.strategy.init?.(this.getRuntime());

    this.getRuntime().restoreSnapshot(snapshot.runtimeSnapshot);
    this.resetIndicators();
    this.volume24hByTime = new Map(snapshot.volume24hByTime);

    if (this.volume24hByTime.size > 0) {
      this.getRuntime().setVolume24hForResolution(this.resolution, this.volume24hByTime);
      this.isVolumeSeriesRegistered = true;
    } else {
      this.isVolumeSeriesRegistered = false;
    }

    this.drainedEventCount = snapshot.drainedEventCount;
    this.initialized = snapshot.initialized;

    if (snapshot.strategySnapshot !== null) {
      this.strategy.restoreStateSnapshot?.(snapshot.strategySnapshot);
    }
  }
}
