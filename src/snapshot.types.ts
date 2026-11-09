import type {
  AuxSeriesKind,
  BacktestEvent,
  Bar,
  CommissionConfig,
  EquityPoint,
  FundingRate,
  MaValues,
  OiOhlc,
  ParamValue,
  PendingOrder,
  Position,
  Trade,
} from "./types";

export interface SerializedAuxSeriesData {
  oiByTime: Array<[number, number]>;
  liqLongByTime: Array<[number, number]>;
  liqShortByTime: Array<[number, number]>;
  lsrByTime: Array<[number, number]>;
  oiOhlcByTime: Array<[number, OiOhlc]>;
}

export interface RuntimeTimeframeSnapshot {
  resolution: string;
  barList: Bar[];
  auxSeriesData: SerializedAuxSeriesData;
  durationMs: number;
  currentIndex: number;
  auxHistoryByKind: Record<AuxSeriesKind, Array<number | null>>;
  oiOhlcHistory: Array<OiOhlc | null>;
  maCacheIndex: number;
  maCacheValue: MaValues | null;
}

export interface StrategyRuntimeSnapshot {
  version: 1;
  positionList: Position[];
  nextPositionId: number;
  commissionByPositionId: Array<[string, number]>;
  displayByPositionId: Array<[string, Record<string, unknown>]>;
  fundingByPositionId: Array<[string, number]>;
  balance: number;
  tradeList: Trade[];
  equityList: EquityPoint[];
  barHistory: Bar[];
  currentBarIndex: number;
  currentBar: Bar | null;
  pendingOrderList: PendingOrder[];
  nextOrderId: number;
  commission: CommissionConfig;
  stopLossSlippagePercent?: number;
  totalCommission: number;
  totalFunding: number;
  fundingRateList: FundingRate[];
  fundingIndex: number;
  applyFundingCost: boolean;
  params: Record<string, ParamValue>;
  rawConfig: Record<string, unknown>;
  eventList: BacktestEvent[];
  auxSeriesData: SerializedAuxSeriesData;
  auxHistoryByKind: Record<AuxSeriesKind, Array<number | null>>;
  oiOhlcHistory: Array<OiOhlc | null>;
  oiOhlcByTime: Array<[number, OiOhlc]>;
  timeframeList: RuntimeTimeframeSnapshot[];
  maValuesByResolution: Array<[string, Array<[number, MaValues]>]>;
  volume24hByResolution: Array<[string, Array<[number, number]>]>;
  mainResolution: string | null;
}

export interface PaperRunnerSnapshot {
  version: 1;
  resolution: string;
  initialized: boolean;
  runtimeSnapshot: StrategyRuntimeSnapshot;
  strategySnapshot: Record<string, unknown> | null;
  drainedEventCount: number;
  volume24hByTime: Array<[number, number]>;
}
