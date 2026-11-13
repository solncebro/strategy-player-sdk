import type {
  AuxSeriesData,
  Bar,
  BacktestContextOptions,
  BacktestEvent,
  EquityPoint,
  FundingRate,
  IndicatorSpec,
  MaValues,
  OiOhlc,
  OiProvider,
  ParamValue,
  PendingOrder,
  Position,
  Strategy,
  TimeframeData,
  Trade,
} from "../types";
import { StrategyRuntimeContext } from "../runtime/strategy-runtime-context";
import { computeIndicatorSeries } from "../indicators/series";
import { createRollingIndicator } from "../indicators/rolling";
import type { RollingIndicator } from "../indicators/rolling";
import { resolveIndicatorPeriod } from "../indicators/resolve";

/** Main-resolution label used when the host names none (same placeholder the paper runner uses). */
const DEFAULT_MAIN_RESOLUTION = "live";

interface MainIndicatorAccumulator {
  spec: IndicatorSpec;
  rolling: RollingIndicator;
}

export interface MockTradingEnvOptions {
  initialBalance?: number;
  commission?: BacktestContextOptions["commission"];
  stopLossSlippagePercent?: number;
  fundingRateList?: FundingRate[];
  params?: Record<string, ParamValue>;
  rawConfig?: Record<string, unknown>;
  auxSeriesData?: AuxSeriesData;
  timeframeDataList?: TimeframeData[];
  /** Live read-through OI source; when set, the runtime neither accumulates nor reads its own OI series. */
  oiProvider?: OiProvider;
  /** Label of the timeframe being fed ("30", "240", …). The backtest player always knows it; a live host
   *  should pass it too, so a strategy asking for series BY resolution (e.g. getVolume24h("30")) is served
   *  the same way it is in the player. */
  resolution?: string;
}

// Indicators declared in `Strategy.requiredIndicators`: specs on the main timeframe are accumulated bar by
// bar in feedBar (a restored paper runner starts with empty accumulators, so a value reappears only after
// `period + 1` fresh bars). Specs on a secondary timeframe are computed once from `timeframeDataList`;
// without matching data they are ignored and `getIndicator(id, resolution)` returns null.

export interface FeedBarInput {
  bar: Bar;
  maValues: MaValues;
}

export class MockTradingEnv {
  private readonly runtime: StrategyRuntimeContext;
  protected readonly strategy: Strategy;
  protected initialized = false;
  private readonly mainResolution: string;
  private readonly mainIndicatorList: MainIndicatorAccumulator[] = [];
  private readonly oiOhlcByTime: Map<number, OiOhlc> | undefined;

  constructor(strategy: Strategy, options?: MockTradingEnvOptions) {
    const initialBalance = options?.initialBalance ?? 10000;
    this.runtime = new StrategyRuntimeContext(initialBalance, {
      commission: options?.commission,
      stopLossSlippagePercent: options?.stopLossSlippagePercent,
      fundingRateList: options?.fundingRateList,
      params: options?.params ?? strategy.params,
      rawConfig: options?.rawConfig,
      auxSeriesData: options?.auxSeriesData,
      timeframeDataList: options?.timeframeDataList,
      oiProvider: options?.oiProvider,
    });
    this.runtime.setStrategy(strategy);
    this.strategy = strategy;
    this.mainResolution = options?.resolution ?? DEFAULT_MAIN_RESOLUTION;
    this.oiOhlcByTime = options?.auxSeriesData?.oiOhlcByTime;

    const indicatorSpecList = strategy.requiredIndicators ?? [];

    if (indicatorSpecList.length === 0) return;

    this.runtime.setMainResolution(this.mainResolution);

    const params = options?.params ?? strategy.params;
    const getParam = (key: string, defaultValue: number): number => {
      const value = params[key];

      return typeof value === "number" ? value : defaultValue;
    };

    for (const spec of indicatorSpecList) {
      const period = resolveIndicatorPeriod(spec, getParam);

      if (spec.resolution === undefined || spec.resolution === this.mainResolution) {
        this.mainIndicatorList.push({ spec, rolling: createRollingIndicator(spec, period) });
        continue;
      }

      const data = options?.timeframeDataList?.find((entry) => entry.resolution === spec.resolution);

      if (!data) continue;

      const seriesByTime = computeIndicatorSeries(spec, period, data.barList, data.auxSeriesData?.oiOhlcByTime);

      this.runtime.setIndicatorSeries(spec.resolution, spec.id, seriesByTime);
    }
  }

  /** Push a closed main-resolution bar through the indicator accumulators (before the runtime sees the bar). */
  protected feedIndicators(bar: Bar): void {
    if (this.mainIndicatorList.length === 0) return;

    const oiOhlc = this.oiOhlcByTime?.get(bar.time) ?? this.runtime.peekOiOhlc(bar.time);

    for (const accumulator of this.mainIndicatorList) {
      const value = accumulator.rolling.push(bar, oiOhlc);

      this.runtime.setIndicatorValue(this.mainResolution, accumulator.spec.id, bar.time, value);
    }
  }

  /** Empty the accumulators and the values they wrote (used when a snapshot replaces the history). */
  protected resetIndicators(): void {
    for (const accumulator of this.mainIndicatorList) {
      accumulator.rolling.reset();
      this.runtime.setIndicatorSeries(this.mainResolution, accumulator.spec.id, new Map());
    }
  }

  feedBar(bar: Bar, maValues: MaValues): void {
    if (!this.initialized) {
      this.strategy.init?.(this.runtime);
      this.initialized = true;
    }
    this.feedIndicators(bar);
    this.runtime.processBar(bar, maValues);
    this.strategy.onBar(bar, maValues, this.runtime);
  }

  feedBars(barList: FeedBarInput[]): void {
    for (const item of barList) {
      this.feedBar(item.bar, item.maValues);
    }
  }

  end(): void {
    this.strategy.onEnd?.(this.runtime);
    this.runtime.forceCloseAll();
  }

  // Forwards an external user command (live/paper runners) to the strategy. The strategy is expected
  // to only mark snapshot-visible state and act on it in the next onBar, keeping replays
  // deterministic when the same commands are re-sent at the same bar boundaries.
  sendCommand(command: Record<string, unknown>): void {
    if (!this.strategy.onExternalCommand) return;

    if (!this.initialized) {
      this.strategy.init?.(this.runtime);
      this.initialized = true;
    }

    this.strategy.onExternalCommand(command, this.runtime);
  }

  getRuntime(): StrategyRuntimeContext {
    return this.runtime;
  }

  getTradeList(): Trade[] {
    return this.runtime.getResult().tradeList;
  }

  getEquityList(): EquityPoint[] {
    return this.runtime.getResult().equityList;
  }

  getEventList(): BacktestEvent[] {
    return this.runtime.getResult().eventList;
  }

  getBalance(): number {
    return this.runtime.getBalance();
  }

  getOpenPositionList(): Position[] {
    return this.runtime.getPositionList();
  }

  getPendingOrderList(): PendingOrder[] {
    return this.runtime.getPendingOrderList();
  }
}
