export type {
  AuxSeriesData,
  AuxSeriesKind,
  BacktestColumnSpec,
  BacktestConfig,
  BacktestContextOptions,
  BacktestContextResult,
  BacktestEvent,
  BacktestMetrics,
  BacktestTooltip,
  BacktestTooltipRow,
  Bar,
  CommissionConfig,
  CreateTradingEnvOptions,
  EquityPoint,
  FilledOrder,
  FundingRate,
  IndicatorKind,
  IndicatorPeriod,
  IndicatorSpec,
  MaValues,
  OiOhlc,
  OiProvider,
  ParamsValidationResult,
  ParamValue,
  PendingOrder,
  PeriodBreakdown,
  PeriodMetrics,
  PeriodType,
  Position,
  PositionOptions,
  Strategy,
  StrategyParamGroup,
  StrategyParamSpec,
  TimeframeData,
  Trade,
  TradingEnv,
} from "./types";

export type { StrategySpec, TypedTradingEnv } from "./define-strategy";
export type { PaperRunnerSnapshot, StrategyRuntimeSnapshot } from "./snapshot.types";
export { defineStrategy } from "./define-strategy";

export const API_VERSION = "2.6.0";
