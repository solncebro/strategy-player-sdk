export type ParamValue = number | string | boolean;

export type BarSession = "pre" | "regular" | "post" | "overnight";

export type GapFillMode = "exact" | "open";

export interface TradingDay {
  date: string;
  dayStart: number;
  dayEnd: number;
  regularOpen: number;
  regularClose: number;
}

export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime?: number;
  session?: BarSession;
  adjustmentFactor?: number;
}

export interface MaValues {
  ma25: number;
  ma50: number;
  ma100: number;
  ma200: number;
  ma99?: number | null;
  ma1000?: number | null;
}

export interface PositionOptions {
  stopLoss?: number;
  takeProfit?: number;
  stopLossReason?: string;
  takeProfitReason?: string;
  tag?: string;
}

export interface Position {
  id: string;
  side: "long" | "short";
  entryPrice: number;
  sizeUsd: number;
  entryTime: number;
  stopLoss?: number;
  takeProfit?: number;
  stopLossReason?: string;
  takeProfitReason?: string;
  tag?: string;
  pnl: number;
  runningBest: number;
}

export interface PendingOrder {
  id: string;
  side: "buy" | "sell";
  type: "limit" | "stop";
  price: number;
  amountUsd: number;
  createdAtBar: number;
}

export interface FilledOrder {
  id: string;
  side: "buy" | "sell";
  type: "limit" | "stop" | "market";
  price: number;
  amountUsd: number;
  fillTime: number;
  positionId: string | null;
  entryPrice?: number;
  runningBest?: number;
  fillBarOpenTimestamp?: number;
  fillBarHigh?: number;
  fillBarLow?: number;
}

export interface FundingRate {
  time: number;
  rate: number;
}

export interface Trade {
  positionId: string;
  side: "long" | "short";
  entryPrice: number;
  exitPrice: number;
  sizeUsd: number;
  pnl: number;
  pnlPercent: number;
  entryTime: number;
  exitTime: number;
  stopLoss?: number;
  takeProfit?: number;
  exitReason: string;
  tag?: string;
  commission: number;
  funding: number;
  slippage?: number;
  slippagePercent?: number;
  netPnl: number;
  display?: Record<string, unknown>;
}

export interface BacktestColumnSpec {
  key: string;
  label: string;
  align?: "left" | "right" | "center";
  tooltipKey?: string;
}

export interface StrategyParamSpec {
  key: string;
  description?: string;
  values?: ParamValue[];
}

export interface StrategyParamGroup {
  title: string;
  params: StrategyParamSpec[];
}

export interface BacktestTooltipRow {
  label: string;
  value: string;
  ranges: { text: string; matched: boolean }[];
}

export interface BacktestTooltip {
  rows: BacktestTooltipRow[];
}

export type AuxSeriesKind = "oi" | "liqLong" | "liqShort" | "lsr";

export interface OiOhlc {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export type OiProvider = (barTimeMs: number) => OiOhlc | null;

export type IndicatorKind = "sma" | "avgRangePercent" | "avgOiMovePercent";

export type IndicatorPeriod = number | { param: string; default: number };

export interface IndicatorSpec {
  id: string;
  kind: IndicatorKind;
  period: IndicatorPeriod;
  resolution?: string;
  direction?: "short" | "long";
}

export interface AuxSeriesData {
  oiByTime: Map<number, number>;
  liqLongByTime: Map<number, number>;
  liqShortByTime: Map<number, number>;
  lsrByTime: Map<number, number>;
  oiOhlcByTime?: Map<number, OiOhlc>;
}

export interface BacktestEvent {
  type: string;
  time: number;
  data: Record<string, unknown>;
}

export interface EquityPoint {
  barIndex: number;
  timestamp: number;
  balance: number;
}

export interface CommissionConfig {
  makerRate: number;
  takerRate: number;
}

export interface TimeframeData {
  resolution: string;
  barList: Bar[];
  auxSeriesData?: AuxSeriesData;
}

export interface BacktestContextOptions {
  commission?: CommissionConfig;
  stopLossSlippagePercent?: number;
  fundingRateList?: FundingRate[];
  params?: Record<string, ParamValue>;
  rawConfig?: Record<string, unknown>;
  auxSeriesData?: AuxSeriesData;
  timeframeDataList?: TimeframeData[];
  oiProvider?: OiProvider;
  applyFundingCost?: boolean;
  gapFillMode?: GapFillMode;
  tradingDayList?: TradingDay[];
}

export interface BacktestContextResult {
  tradeList: Trade[];
  equityList: EquityPoint[];
  eventList: BacktestEvent[];
}

export interface BacktestConfig {
  symbol: string;
  resolution: string;
  dateFrom: number;
  dateTo: number;
  initialBalance: number;
  commission?: CommissionConfig;
  stopLossSlippagePercent?: number;
  useFunding?: boolean;
}

export interface BacktestMetrics {
  totalPnl: number;
  totalPnlPercent: number;
  totalCommission: number;
  totalFunding: number;
  totalSlippage?: number;
  totalNetPnl: number;
  totalTrades: number;
  winTrades: number;
  lossTrades: number;
  winRate: number;
  avgWin: number;
  avgLoss: number;
  maxDrawdown: number;
  maxDrawdownPercent: number;
  sharpeRatio: number;
  profitFactor: number | null;
  maxConsecutiveLosses: number;
  avgTradeDuration: number;
}

export type PeriodType = "yearly" | "monthly" | "weekly";

export interface PeriodMetrics {
  label: string;
  dateFrom: number;
  dateTo: number;
  metrics: BacktestMetrics;
  tradeCount: number;
}

export interface PeriodBreakdown {
  yearly: PeriodMetrics[];
  monthly: PeriodMetrics[];
  weekly: PeriodMetrics[];
}

export interface TradingEnv {
  openLong(sizeUsd: number, options?: PositionOptions): void;
  openShort(sizeUsd: number, options?: PositionOptions): void;
  closeLong(): void;
  closeShort(): void;

  placeLimitOrder(side: "buy" | "sell", price: number, amountUsd: number): string;
  cancelOrder(orderId: string): boolean;
  cancelAllOrders(): void;
  modifyOrderPrice(orderId: string, newPrice: number): boolean;
  getPendingOrderList(): PendingOrder[];

  getPosition(positionId?: string): Position | null;
  getPositionList(): Position[];
  closePosition(positionId?: string, exitReason?: string): void;
  closeAllPositions(exitReason?: string): void;
  setStopLoss(positionIdOrPrice: string | number, price?: number, reason?: string): void;
  setTakeProfit?(positionId: string, price: number, reason?: string): void;
  setPositionTag(positionId: string, tag: string): void;
  setPositionDisplay?(positionId: string, data: Record<string, unknown>): void;

  getBalance(): number;
  getBarIndex(): number;
  getCurrentBar(): Bar;
  getHistory(count: number, resolution?: string): Bar[];

  getOiClose(resolution?: string): number | null;
  getOiOhlc?(resolution?: string): OiOhlc | null;
  getOiOhlcHistory?(count: number, resolution?: string): Array<OiOhlc | null>;
  getLiqLongUsd(resolution?: string): number | null;
  getLiqShortUsd(resolution?: string): number | null;
  getLongShortRatio(resolution?: string): number | null;
  getCurrentFundingRate(): number | null;
  getRecentFundingRates(count: number): number[];
  getAuxHistory(series: AuxSeriesKind, count: number, resolution?: string): Array<number | null>;

  getMaValues?(resolution: string): MaValues;
  getTradingDay?(): TradingDay | null;
  getVolume24h?(resolution?: string): number | null;

  getIndicator?(id: string, resolution?: string): number | null;
  getIndicatorHistory?(id: string, count: number, resolution?: string): Array<number | null>;

  getParam<T extends ParamValue = ParamValue>(key: string, defaultValue: T): T;
  getConfig(): Record<string, unknown>;
  emitEvent(type: string, data: Record<string, unknown>): void;
}

export interface ParamsValidationResult {
  ok: boolean;
  error?: string;
}

export interface CreateTradingEnvOptions {
  parsedParams: unknown;
  symbol: string;
  resolution: string;
  fundingRateList?: FundingRate[];
}

export interface Strategy {
  name: string;
  version: string;
  params: Record<string, ParamValue>;
  allowedResolutions?: string[];
  requiredTimeframes?: Record<string, number>;
  backtestColumns?: BacktestColumnSpec[];
  backtestChartIndicators?: Record<string, string[]>;
  requiredIndicators?: IndicatorSpec[];
  paramGroups?: StrategyParamGroup[];
  validateParams?(parsed: unknown): ParamsValidationResult;
  createTradingEnv?(innerEnv: TradingEnv, options: CreateTradingEnvOptions): TradingEnv;
  init?(env: TradingEnv): void;
  onBar(bar: Bar, maValues: MaValues, env: TradingEnv): void;
  onOrderFill?(order: FilledOrder, env: TradingEnv): void;
  onEnd?(env: TradingEnv): void;
  getStateSnapshot?(): Record<string, unknown>;
  restoreStateSnapshot?(snapshot: Record<string, unknown>): void;
  onExternalCommand?(command: Record<string, unknown>, env: TradingEnv): void;
}
