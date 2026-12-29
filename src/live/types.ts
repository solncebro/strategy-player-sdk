import type { BacktestEvent, Bar, MaValues, OiOhlc, OiProvider, ParamValue } from "../types";

export type LiveOrderSide = "buy" | "sell";

export interface PlaceEntryOrderArgs {
  localOrderId: string;
  side: LiveOrderSide;
  price: number;
  amountUsd: number;
}

export interface PlaceEntryOrderPlacedResult {
  exchangeOrderId: string;
  acceptedAmountUsd?: number;
}

export interface PlaceEntryOrderDeferredResult {
  isDeferred: true;
}

export type PlaceEntryOrderResult = PlaceEntryOrderPlacedResult | PlaceEntryOrderDeferredResult;

export const isDeferredEntryPlacement = (result: PlaceEntryOrderResult): result is PlaceEntryOrderDeferredResult =>
  "isDeferred" in result && result.isDeferred === true;

export interface SplitEntryNotionalArgs {
  price: number;
  amountUsd: number;
}

export interface CancelEntryOrderArgs {
  localOrderId: string;
  exchangeOrderId: string;
}

export interface ReplaceProtectiveOrderArgs {
  previousExchangeOrderIdList: string[];
  price: number;
  amountUsd: number;
  contracts: number;
  reason?: string | null;
}

export interface ReplaceProtectiveOrderResult {
  exchangeOrderIdList: string[];
  isComplete: boolean;
}

export interface CancelProtectiveOrderArgs {
  exchangeOrderIdList: string[];
}

export interface ClosePositionMarketArgs {
  amountUsd: number;
  contracts: number;
}

export interface ClosePositionMarketResult {
  exitPrice: number;
}

export interface OpenPositionMarketArgs {
  side: LiveOrderSide;
  amountUsd: number;
}

export interface OpenPositionMarketResult {
  exchangeOrderId: string;
  entryPrice: number;
}

export const MARKET_ENTRY_FILLED_EVENT = "market_entry_filled";
export const MARKET_CLOSE_FILLED_EVENT = "market_close_filled";

export interface LiveExecutionPort {
  placeEntryOrder(args: PlaceEntryOrderArgs): Promise<PlaceEntryOrderResult | null>;
  placeEntryOrderList?(argsList: PlaceEntryOrderArgs[]): Promise<(PlaceEntryOrderResult | null)[]>;
  splitEntryNotionalUsd?(args: SplitEntryNotionalArgs): number[];
  cancelEntryOrder(args: CancelEntryOrderArgs): Promise<boolean>;
  openPositionMarket?(args: OpenPositionMarketArgs): Promise<OpenPositionMarketResult | null>;
  replaceStopLoss(args: ReplaceProtectiveOrderArgs): Promise<ReplaceProtectiveOrderResult | null>;
  cancelStopLoss(args: CancelProtectiveOrderArgs): Promise<boolean>;
  replaceTakeProfit(args: ReplaceProtectiveOrderArgs): Promise<ReplaceProtectiveOrderResult | null>;
  cancelTakeProfit(args: CancelProtectiveOrderArgs): Promise<boolean>;
  closePositionMarket(args: ClosePositionMarketArgs): Promise<ClosePositionMarketResult | null>;
}

export interface EntryOrderFillBar {
  openTimestamp: number;
  high: number;
  low: number;
}

export interface EntryOrderPartiallyFilledArgs {
  exchangeOrderId: string;
  filledAmountUsd: number;
  fillBar?: EntryOrderFillBar;
  avgFillPrice?: number;
}

export interface BookEntryFillArgs {
  fillBar?: EntryOrderFillBar;
  filledAmountUsd?: number;
  avgFillPrice?: number;
}

export interface LiveEntryOrderState {
  localOrderId: string;
  side: LiveOrderSide;
  price: number;
  amountUsd: number;
  exchangeOrderId: string | null;
  createdAtBar: number;
  isCancelRequested?: boolean;
}

export interface LivePositionState {
  localPositionId: string;
  side: "long" | "short";
  entryPrice: number;
  amountUsd: number;
  contracts: number;
  entryTime: number;
  stopLoss?: number;
  takeProfit?: number;
  tag?: string;
  runningBest: number;
}

export interface ProtectiveOrderSyncState {
  price: number;
  contracts: number;
}

export interface LiveStrategyRunnerOptions {
  port: LiveExecutionPort;
  params?: Record<string, ParamValue>;
  rawConfig?: Record<string, unknown>;
  onEvent?: (event: BacktestEvent) => void;
  getBalanceUsd?: () => number;
  historyLimit?: number;
  oiProvider?: OiProvider;
}

export interface LiveRunnerSnapshot {
  strategySnapshot: Record<string, unknown> | null;
  barIndex: number;
  lastBarTime: number | null;
  entryOrderList: LiveEntryOrderState[];
  positionList: LivePositionState[];
  desiredStopLossPrice: number | null;
  desiredTakeProfitPrice: number | null;
  desiredStopLossReason?: string | null;
  desiredTakeProfitReason?: string | null;
  stopLossExchangeOrderIdList?: string[];
  takeProfitExchangeOrderIdList?: string[];
  stopLossExchangeOrderId?: string | null;
  takeProfitExchangeOrderId?: string | null;
  lastSyncedStopLoss: ProtectiveOrderSyncState | null;
  lastSyncedTakeProfit: ProtectiveOrderSyncState | null;
  nextLocalOrderNumber: number;
  nextLocalPositionNumber: number;
  barHistory?: Bar[];
  oiHistory?: Array<OiOhlc | null>;
  currentBar?: Bar | null;
  currentMaValues?: MaValues | null;
  currentOiBar?: OiOhlc | null;
}

export interface EntryOrderFilledArgs {
  exchangeOrderId: string;
  fillBar?: EntryOrderFillBar;
  filledAmountUsd?: number;
  avgFillPrice?: number;
}

export interface ProtectiveOrderFilledArgs {
  price: number;
}
