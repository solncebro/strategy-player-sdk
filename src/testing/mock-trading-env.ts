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
  oiProvider?: OiProvider;
  gapFillMode?: BacktestContextOptions["gapFillMode"];
  tradingDayList?: BacktestContextOptions["tradingDayList"];
  resolution?: string;
}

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
      gapFillMode: options?.gapFillMode,
      tradingDayList: options?.tradingDayList,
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

  protected feedIndicators(bar: Bar): void {
    if (this.mainIndicatorList.length === 0) return;

    const oiOhlc = this.oiOhlcByTime?.get(bar.time) ?? this.runtime.peekOiOhlc(bar.time);

    for (const accumulator of this.mainIndicatorList) {
      const value = accumulator.rolling.push(bar, oiOhlc);

      this.runtime.setIndicatorValue(this.mainResolution, accumulator.spec.id, bar.time, value);
    }
  }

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
