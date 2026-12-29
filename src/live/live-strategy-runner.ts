import type {
  AuxSeriesKind,
  BacktestEvent,
  Bar,
  MaValues,
  OiOhlc,
  OiProvider,
  ParamValue,
  PendingOrder,
  Position,
  PositionOptions,
  Strategy,
  TradingEnv,
} from "../types";
import { evaluateIndicatorWindow } from "../indicators/evaluate";
import { resolveIndicatorPeriod } from "../indicators/resolve";
import type {
  BookEntryFillArgs,
  CancelEntryOrderArgs,
  EntryOrderFilledArgs,
  EntryOrderPartiallyFilledArgs,
  LiveEntryOrderState,
  LiveExecutionPort,
  LivePositionState,
  LiveRunnerSnapshot,
  LiveStrategyRunnerOptions,
  PlaceEntryOrderResult,
  ProtectiveOrderFilledArgs,
  ProtectiveOrderSyncState,
} from "./types";
import { MARKET_CLOSE_FILLED_EVENT, MARKET_ENTRY_FILLED_EVENT, isDeferredEntryPlacement } from "./types";

const ZERO_MA: MaValues = { ma25: 0, ma50: 0, ma100: 0, ma200: 0 };
const DEFAULT_HISTORY_LIMIT = 1000;
const MAX_ENTRY_PLACEMENT_PASS_COUNT = 3;

interface AdvanceBarArgs {
  bar: Bar;
  maValues?: MaValues;
  oiBar?: OiOhlc;
  volume24hUsd?: number;
}

export class LiveStrategyRunner implements TradingEnv {
  private readonly strategy: Strategy;
  private readonly port: LiveExecutionPort;
  private readonly params: Record<string, ParamValue>;
  private readonly rawConfig: Record<string, unknown>;
  private readonly onEvent?: (event: BacktestEvent) => void;
  private readonly balanceProvider?: () => number;
  private historyLimit: number;
  private readonly oiProvider: OiProvider | null;

  private barHistory: Bar[] = [];
  private currentBar: Bar | null = null;
  private currentMaValues: MaValues | null = null;
  private currentBarIndex = -1;
  private oiHistory: Array<OiOhlc | null> = [];
  private currentOiBar: OiOhlc | null = null;
  private currentVolume24hUsd: number | null = null;
  private desiredMarketEntry: { side: "buy" | "sell"; amountUsd: number } | null = null;

  private entryOrderList: LiveEntryOrderState[] = [];
  private cancelRequestList: CancelEntryOrderArgs[] = [];
  private positionList: LivePositionState[] = [];
  private desiredStopLossPrice: number | null = null;
  private desiredTakeProfitPrice: number | null = null;
  private desiredStopLossReason: string | null = null;
  private desiredTakeProfitReason: string | null = null;
  private stopLossExchangeOrderIdList: string[] = [];
  private takeProfitExchangeOrderIdList: string[] = [];
  private lastSyncedStopLoss: ProtectiveOrderSyncState | null = null;
  private lastSyncedTakeProfit: ProtectiveOrderSyncState | null = null;
  private isProtectiveSyncHeld = false;
  private pendingCloseAmountUsd = 0;
  private pendingCloseContracts = 0;
  private nextLocalOrderNumber = 1;
  private nextLocalPositionNumber = 1;
  private isCatchUpActive = false;
  private isInitialized = false;
  private isSyncRunning = false;
  private isSyncRerunRequested = false;

  constructor(strategy: Strategy, options: LiveStrategyRunnerOptions) {
    this.strategy = strategy;
    this.port = options.port;
    this.params = options.params ?? strategy.params;
    this.rawConfig = options.rawConfig ?? {};
    this.onEvent = options.onEvent;
    this.balanceProvider = options.getBalanceUsd;
    this.historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
    this.oiProvider = options.oiProvider ?? null;
  }

  raiseHistoryLimit(historyLimit: number): void {
    if (!Number.isSafeInteger(historyLimit) || historyLimit <= 0) throw new Error("History limit must be a positive integer");
    this.historyLimit = Math.max(this.historyLimit, historyLimit);
  }

  async feedClosedBar(bar: Bar, maValues?: MaValues, oiBar?: OiOhlc, volume24hUsd?: number): Promise<void> {
    this.ensureInitialized();

    if (!this.advanceBar({ bar, maValues, oiBar, volume24hUsd })) return;

    this.strategy.onBar(bar, maValues ?? ZERO_MA, this);
    await this.sync();
  }

  catchUpBar(bar: Bar, maValues?: MaValues, oiBar?: OiOhlc, volume24hUsd?: number): void {
    this.ensureInitialized();
    this.advanceBar({ bar, maValues, oiBar, volume24hUsd });
  }

  private advanceBar(args: AdvanceBarArgs): boolean {
    const { bar, maValues, oiBar, volume24hUsd } = args;

    if (this.currentBar && bar.time <= this.currentBar.time) return false;

    if (this.currentBar) {
      this.barHistory.push(this.currentBar);

      if (this.oiProvider === null) this.oiHistory.push(this.currentOiBar);

      if (this.barHistory.length > this.historyLimit) {
        this.barHistory.splice(0, this.barHistory.length - this.historyLimit);
      }

      if (this.oiHistory.length > this.historyLimit) {
        this.oiHistory.splice(0, this.oiHistory.length - this.historyLimit);
      }
    }

    this.currentBarIndex++;
    this.currentBar = bar;
    this.currentMaValues = maValues ?? null;
    this.currentOiBar = this.oiProvider === null ? (oiBar ?? null) : null;
    this.currentVolume24hUsd = volume24hUsd ?? null;
    this.updateRunningBest(bar);

    return true;
  }

  async sendCommand(command: Record<string, unknown>): Promise<void> {
    this.ensureInitialized();

    if (!this.strategy.onExternalCommand) return;

    this.strategy.onExternalCommand(command, this);
    await this.sync();
  }

  startCatchUp(): void {
    this.isCatchUpActive = true;
  }

  async completeCatchUp(): Promise<void> {
    this.isCatchUpActive = false;
    await this.sync();
  }

  isInCatchUp(): boolean {
    return this.isCatchUpActive;
  }

  async handleEntryOrderFilled(args: EntryOrderFilledArgs): Promise<void> {
    this.ensureInitialized();

    const order = this.entryOrderList.find((entry) => entry.exchangeOrderId === args.exchangeOrderId);

    if (!order) return;

    this.entryOrderList = this.entryOrderList.filter((entry) => entry.localOrderId !== order.localOrderId);

    await this.bookEntryFill(order, args);
  }

  async handleEntryOrderPartiallyFilled(args: EntryOrderPartiallyFilledArgs): Promise<void> {
    this.ensureInitialized();

    const order = this.entryOrderList.find((entry) => entry.exchangeOrderId === args.exchangeOrderId);

    if (!order || args.filledAmountUsd <= 0) return;

    const fillPrice = args.avgFillPrice ?? order.price;
    const filledContracts = args.filledAmountUsd / fillPrice;
    const plannedContracts = order.amountUsd / order.price;
    const remainingContracts = plannedContracts - filledContracts;

    if (remainingContracts <= plannedContracts * 1e-9) {
      await this.handleEntryOrderFilled({
        exchangeOrderId: args.exchangeOrderId,
        fillBar: args.fillBar,
        filledAmountUsd: args.filledAmountUsd,
        avgFillPrice: args.avgFillPrice,
      });

      return;
    }

    order.amountUsd = remainingContracts * order.price;
    await this.bookEntryFill(order, args);
  }

  private async bookEntryFill(order: LiveEntryOrderState, args: BookEntryFillArgs): Promise<void> {
    const fillTime = args.fillBar?.openTimestamp ?? this.currentBar?.time ?? 0;

    const filledAmountUsd = args.filledAmountUsd ?? order.amountUsd;
    const fillPrice = args.avgFillPrice ?? order.price;

    const position: LivePositionState = {
      localPositionId: `pos_${this.nextLocalPositionNumber++}`,
      side: order.side === "buy" ? "long" : "short",
      entryPrice: fillPrice,
      amountUsd: filledAmountUsd,
      contracts: filledAmountUsd / fillPrice,
      entryTime: fillTime,
      runningBest: fillPrice,
    };

    this.positionList.push(position);

    if (this.strategy.onOrderFill) {
      this.strategy.onOrderFill(
        {
          id: order.localOrderId,
          side: order.side,
          type: "limit",
          price: fillPrice,
          amountUsd: filledAmountUsd,
          fillTime,
          positionId: position.localPositionId,
          fillBarOpenTimestamp: args.fillBar?.openTimestamp,
          fillBarHigh: args.fillBar?.high,
          fillBarLow: args.fillBar?.low,
        },
        this,
      );
    }

    await this.sync();
  }

  async handleStopLossFilled(args: ProtectiveOrderFilledArgs): Promise<void> {
    this.ensureInitialized();

    const closedList = [...this.positionList];

    this.positionList = [];
    this.desiredStopLossPrice = null;
    this.desiredTakeProfitPrice = null;
    this.desiredStopLossReason = null;
    this.desiredTakeProfitReason = null;
    this.stopLossExchangeOrderIdList = [];
    this.lastSyncedStopLoss = null;
    this.cancelAllOrders();

    for (const position of closedList) {
      if (this.strategy.onOrderFill) {
        this.strategy.onOrderFill(
          {
            id: `sl_${position.localPositionId}`,
            side: position.side === "long" ? "sell" : "buy",
            type: "stop",
            price: args.price,
            amountUsd: position.amountUsd,
            fillTime: this.currentBar?.time ?? 0,
            positionId: position.localPositionId,
            entryPrice: position.entryPrice,
            runningBest: position.runningBest,
          },
          this,
        );
      }
    }

    await this.sync();
  }

  handleEntryOrderCanceled(args: EntryOrderFilledArgs): void {
    this.entryOrderList = this.entryOrderList.filter((entry) => entry.exchangeOrderId !== args.exchangeOrderId);
  }

  async handleTakeProfitFilled(_args: ProtectiveOrderFilledArgs): Promise<void> {
    this.ensureInitialized();
    this.positionList = [];
    this.desiredStopLossPrice = null;
    this.desiredTakeProfitPrice = null;
    this.desiredStopLossReason = null;
    this.desiredTakeProfitReason = null;
    this.takeProfitExchangeOrderIdList = [];
    this.lastSyncedTakeProfit = null;
    this.cancelAllOrders();
    await this.sync();
  }

  async handleExternalPositionClose(): Promise<void> {
    this.ensureInitialized();
    this.positionList = [];
    this.desiredStopLossPrice = null;
    this.desiredTakeProfitPrice = null;
    this.desiredStopLossReason = null;
    this.desiredTakeProfitReason = null;
    this.cancelAllOrders();
    await this.sync();
  }

  getSnapshot(): LiveRunnerSnapshot {
    return {
      strategySnapshot: this.strategy.getStateSnapshot?.() ?? null,
      barIndex: this.currentBarIndex,
      lastBarTime: this.currentBar?.time ?? null,
      entryOrderList: this.entryOrderList.map((entry) => ({ ...entry })),
      positionList: this.positionList.map((position) => ({ ...position })),
      desiredStopLossPrice: this.desiredStopLossPrice,
      desiredTakeProfitPrice: this.desiredTakeProfitPrice,
      desiredStopLossReason: this.desiredStopLossReason,
      desiredTakeProfitReason: this.desiredTakeProfitReason,
      stopLossExchangeOrderIdList: [...this.stopLossExchangeOrderIdList],
      takeProfitExchangeOrderIdList: [...this.takeProfitExchangeOrderIdList],
      lastSyncedStopLoss: this.lastSyncedStopLoss ? { ...this.lastSyncedStopLoss } : null,
      lastSyncedTakeProfit: this.lastSyncedTakeProfit ? { ...this.lastSyncedTakeProfit } : null,
      nextLocalOrderNumber: this.nextLocalOrderNumber,
      nextLocalPositionNumber: this.nextLocalPositionNumber,
      barHistory: this.barHistory.map((entry) => ({ ...entry })),
      currentBar: this.currentBar ? { ...this.currentBar } : null,
      currentMaValues: this.currentMaValues ? { ...this.currentMaValues } : null,
      ...(this.oiProvider === null
        ? {
            oiHistory: this.oiHistory.map((entry) => (entry ? { ...entry } : null)),
            currentOiBar: this.currentOiBar ? { ...this.currentOiBar } : null,
          }
        : {}),
    };
  }

  restoreSnapshot(snapshot: LiveRunnerSnapshot): void {
    this.ensureInitialized();
    this.currentBarIndex = snapshot.barIndex;
    this.entryOrderList = snapshot.entryOrderList.map((entry) => ({ ...entry }));
    this.positionList = snapshot.positionList.map((position) => ({ ...position }));
    this.desiredStopLossPrice = snapshot.desiredStopLossPrice;
    this.desiredTakeProfitPrice = snapshot.desiredTakeProfitPrice;
    this.desiredStopLossReason = snapshot.desiredStopLossReason ?? null;
    this.desiredTakeProfitReason = snapshot.desiredTakeProfitReason ?? null;

    this.stopLossExchangeOrderIdList = snapshot.stopLossExchangeOrderIdList
      ?? (snapshot.stopLossExchangeOrderId ? [snapshot.stopLossExchangeOrderId] : []);
    this.takeProfitExchangeOrderIdList = snapshot.takeProfitExchangeOrderIdList
      ?? (snapshot.takeProfitExchangeOrderId ? [snapshot.takeProfitExchangeOrderId] : []);

    this.lastSyncedStopLoss = snapshot.lastSyncedStopLoss ? { ...snapshot.lastSyncedStopLoss } : null;
    this.lastSyncedTakeProfit = snapshot.lastSyncedTakeProfit ? { ...snapshot.lastSyncedTakeProfit } : null;
    this.nextLocalOrderNumber = snapshot.nextLocalOrderNumber;
    this.nextLocalPositionNumber = snapshot.nextLocalPositionNumber;

    if (snapshot.barHistory !== undefined) {
      this.barHistory = snapshot.barHistory.map((entry) => ({ ...entry }));
    }

    if (snapshot.oiHistory !== undefined) {
      this.oiHistory = snapshot.oiHistory.map((entry) => (entry ? { ...entry } : null));
    }

    if (snapshot.currentBar !== undefined) {
      this.currentBar = snapshot.currentBar ? { ...snapshot.currentBar } : null;
    }

    if (snapshot.currentMaValues !== undefined) {
      this.currentMaValues = snapshot.currentMaValues ? { ...snapshot.currentMaValues } : null;
    }

    if (snapshot.currentOiBar !== undefined) {
      this.currentOiBar = snapshot.currentOiBar ? { ...snapshot.currentOiBar } : null;
    }

    if (snapshot.strategySnapshot && this.strategy.restoreStateSnapshot) {
      this.strategy.restoreStateSnapshot(snapshot.strategySnapshot);
    }
  }

  getEntryOrderStateList(): LiveEntryOrderState[] {
    return this.entryOrderList.map((entry) => ({ ...entry }));
  }

  getPositionStateList(): LivePositionState[] {
    return this.positionList.map((position) => ({ ...position }));
  }

  getStopLossExchangeOrderIdList(): string[] {
    return [...this.stopLossExchangeOrderIdList];
  }

  getTakeProfitExchangeOrderIdList(): string[] {
    return [...this.takeProfitExchangeOrderIdList];
  }

  getDesiredStopLossReason(): string | null {
    return this.desiredStopLossReason;
  }

  getDesiredTakeProfitReason(): string | null {
    return this.desiredTakeProfitReason;
  }

  invalidateProtectiveSync(): void {
    this.lastSyncedStopLoss = null;
    this.lastSyncedTakeProfit = null;
  }

  async resyncProtectiveOrders(): Promise<void> {
    this.ensureInitialized();
    this.invalidateProtectiveSync();
    await this.sync();
  }

  setProtectiveSyncHold(isHeld: boolean): void {
    this.isProtectiveSyncHeld = isHeld;
  }

  openLong(sizeUsd: number, _options?: PositionOptions): void {
    this.requireMarketEntrySupport();
    this.desiredMarketEntry = { side: "buy", amountUsd: sizeUsd };
  }

  openShort(sizeUsd: number, _options?: PositionOptions): void {
    this.requireMarketEntrySupport();
    this.desiredMarketEntry = { side: "sell", amountUsd: sizeUsd };
  }

  closeLong(): void {
    const position = this.positionList.find((entry) => entry.side === "long");

    if (position) this.closePosition(position.localPositionId);
  }

  closeShort(): void {
    const position = this.positionList.find((entry) => entry.side === "short");

    if (position) this.closePosition(position.localPositionId);
  }

  placeLimitOrder(side: "buy" | "sell", price: number, amountUsd: number): string {
    const pieceNotionalList = this.port.splitEntryNotionalUsd?.({ price, amountUsd }) ?? [amountUsd];
    const bookNotionalList = pieceNotionalList.length > 0 ? pieceNotionalList : [amountUsd];
    let firstLocalOrderId = "";

    for (const pieceNotional of bookNotionalList) {
      const localOrderId = `lo_${this.nextLocalOrderNumber++}`;

      if (firstLocalOrderId === "") firstLocalOrderId = localOrderId;

      this.entryOrderList.push({
        localOrderId,
        side,
        price,
        amountUsd: pieceNotional,
        exchangeOrderId: null,
        createdAtBar: this.currentBarIndex,
      });
    }

    return firstLocalOrderId;
  }

  cancelOrder(orderId: string): boolean {
    const order = this.entryOrderList.find((entry) => entry.localOrderId === orderId);

    if (!order) return false;

    if (order.exchangeOrderId === null) {
      this.entryOrderList = this.entryOrderList.filter((entry) => entry.localOrderId !== orderId);

      return true;
    }

    order.isCancelRequested = true;

    return true;
  }

  cancelAllOrders(): void {
    for (const order of [...this.entryOrderList]) {
      this.cancelOrder(order.localOrderId);
    }
  }

  modifyOrderPrice(orderId: string, newPrice: number): boolean {
    const order = this.entryOrderList.find((entry) => entry.localOrderId === orderId);

    if (!order) return false;

    if (order.exchangeOrderId !== null) {
      this.cancelRequestList.push({ localOrderId: order.localOrderId, exchangeOrderId: order.exchangeOrderId });
      order.exchangeOrderId = null;
    }

    order.price = newPrice;

    return true;
  }

  getPendingOrderList(): PendingOrder[] {
    return this.entryOrderList.map((entry) => ({
      id: entry.localOrderId,
      side: entry.side,
      type: "limit" as const,
      price: entry.price,
      amountUsd: entry.amountUsd,
      createdAtBar: entry.createdAtBar,
    }));
  }

  getPosition(positionId?: string): Position | null {
    if (positionId !== undefined) {
      const position = this.positionList.find((entry) => entry.localPositionId === positionId);

      return position ? this.toPositionView(position) : null;
    }

    const first = this.positionList[0];

    return first ? this.toPositionView(first) : null;
  }

  getPositionList(): Position[] {
    return this.positionList.map((position) => this.toPositionView(position));
  }

  closePosition(positionId?: string, _exitReason?: string): void {
    const target = positionId !== undefined
      ? this.positionList.find((entry) => entry.localPositionId === positionId)
      : this.positionList[0];

    if (!target) return;

    this.pendingCloseAmountUsd += target.amountUsd;
    this.pendingCloseContracts += target.contracts;
    this.positionList = this.positionList.filter((entry) => entry.localPositionId !== target.localPositionId);

    if (this.positionList.length === 0) {
      this.desiredStopLossPrice = null;
      this.desiredTakeProfitPrice = null;
      this.desiredStopLossReason = null;
      this.desiredTakeProfitReason = null;
      this.cancelAllOrders();
    }
  }

  closeAllPositions(exitReason?: string): void {
    for (const position of [...this.positionList]) {
      this.closePosition(position.localPositionId, exitReason);
    }
  }

  setStopLoss(positionIdOrPrice: string | number, price?: number, reason?: string): void {
    if (typeof positionIdOrPrice === "number") {
      const first = this.positionList[0];

      if (first) {
        first.stopLoss = positionIdOrPrice;
        this.desiredStopLossPrice = positionIdOrPrice;
        this.desiredStopLossReason = reason ?? null;
      }

      return;
    }

    const position = this.positionList.find((entry) => entry.localPositionId === positionIdOrPrice);

    if (position && price !== undefined) {
      position.stopLoss = price;
      this.desiredStopLossPrice = price;
      this.desiredStopLossReason = reason ?? null;
    }
  }

  setTakeProfit(positionId: string, price: number, reason?: string): void {
    const position = this.positionList.find((entry) => entry.localPositionId === positionId);

    if (position) {
      position.takeProfit = price;
      this.desiredTakeProfitPrice = price;
      this.desiredTakeProfitReason = reason ?? null;
    }
  }

  setPositionTag(positionId: string, tag: string): void {
    const position = this.positionList.find((entry) => entry.localPositionId === positionId);

    if (position) position.tag = tag;
  }

  setPositionDisplay(_positionId: string, _data: Record<string, unknown>): void {}

  getBalance(): number {
    return this.balanceProvider?.() ?? 0;
  }

  getBarIndex(): number {
    return this.currentBarIndex;
  }

  getCurrentBar(): Bar {
    if (!this.currentBar) throw new Error("No current bar");

    return this.currentBar;
  }

  getHistory(count: number, resolution?: string): Bar[] {
    if (resolution !== undefined) return [];

    return this.barHistory.slice(-count);
  }

  getOiClose(_resolution?: string): number | null {
    return this.getOiOhlc()?.close ?? null;
  }

  getVolume24h(_resolution?: string): number | null {
    return this.currentVolume24hUsd;
  }

  getOiOhlc(_resolution?: string): OiOhlc | null {
    if (this.oiProvider !== null) return this.currentBar ? this.oiProvider(this.currentBar.time) : null;

    return this.currentOiBar;
  }

  getOiOhlcHistory(count: number, _resolution?: string): Array<OiOhlc | null> {
    if (this.oiProvider !== null) return this.barHistory.slice(-count).map((bar) => this.oiProvider!(bar.time));

    return this.oiHistory.slice(-count);
  }

  getLiqLongUsd(_resolution?: string): number | null {
    return null;
  }

  getLiqShortUsd(_resolution?: string): number | null {
    return null;
  }

  getLongShortRatio(_resolution?: string): number | null {
    return null;
  }

  getCurrentFundingRate(): number | null {
    return null;
  }

  getRecentFundingRates(_count: number): number[] {
    return [];
  }

  getAuxHistory(series: AuxSeriesKind, count: number, _resolution?: string): Array<number | null> {
    if (series === "oi") {
      return this.getOiOhlcHistory(count).map((bar) => bar?.close ?? null);
    }

    return [];
  }

  getIndicator(id: string, resolution?: string): number | null {
    return this.getIndicatorHistory(id, 1, resolution)[0] ?? null;
  }

  getIndicatorHistory(id: string, count: number, resolution?: string): Array<number | null> {
    if (resolution !== undefined) {
      throw new Error(`Timeframe "${resolution}" is not loaded. The live runner serves its single feed timeframe only.`);
    }

    const spec = (this.strategy.requiredIndicators ?? []).find((entry) => entry.id === id && entry.resolution === undefined);

    if (!this.currentBar || count <= 0) return [];

    if (!spec) return new Array<number | null>(Math.min(count, this.barHistory.length + 1)).fill(null);

    const period = resolveIndicatorPeriod(spec, (key, defaultValue) => this.getParam(key, defaultValue));
    const barList = [...this.barHistory, this.currentBar];
    const oiList = this.buildAlignedOiList(barList);
    const startIndex = Math.max(0, barList.length - count);
    const valueList: Array<number | null> = [];

    for (let index = startIndex; index < barList.length; index++) {
      const windowStart = Math.max(0, index - period);

      valueList.push(
        evaluateIndicatorWindow(spec, period, barList.slice(windowStart, index + 1), oiList.slice(windowStart, index + 1)),
      );
    }

    return valueList;
  }

  private buildAlignedOiList(barList: Bar[]): Array<OiOhlc | null> {
    if (this.oiProvider !== null) return barList.map((bar) => this.oiProvider!(bar.time));

    const tailList = [...this.oiHistory, this.currentOiBar].slice(-barList.length);

    return [...new Array<OiOhlc | null>(barList.length - tailList.length).fill(null), ...tailList];
  }

  getMaValues(_resolution: string): MaValues {
    return this.currentMaValues ?? ZERO_MA;
  }

  getParam<T extends ParamValue = ParamValue>(key: string, defaultValue: T): T {
    const value = this.params[key];

    if (value === undefined) return defaultValue;

    return value as T;
  }

  getConfig(): Record<string, unknown> {
    return this.rawConfig;
  }

  emitEvent(type: string, data: Record<string, unknown>): void {
    const event: BacktestEvent = { type, time: this.currentBar?.time ?? 0, data };

    this.onEvent?.(event);
  }

  private ensureInitialized(): void {
    if (this.isInitialized) return;

    this.isInitialized = true;
    this.strategy.init?.(this);
  }

  private toPositionView(position: LivePositionState): Position {
    const closePrice = this.currentBar?.close ?? position.entryPrice;
    const pnl = position.side === "long"
      ? position.amountUsd * (closePrice - position.entryPrice) / position.entryPrice
      : position.amountUsd * (position.entryPrice - closePrice) / position.entryPrice;

    return {
      id: position.localPositionId,
      side: position.side,
      entryPrice: position.entryPrice,
      sizeUsd: position.amountUsd,
      entryTime: position.entryTime,
      stopLoss: position.stopLoss,
      takeProfit: position.takeProfit,
      tag: position.tag,
      pnl,
      runningBest: position.runningBest,
    };
  }

  private updateRunningBest(bar: Bar): void {
    for (const position of this.positionList) {
      if (position.side === "long") {
        if (bar.high > position.runningBest) position.runningBest = bar.high;
      } else if (bar.low < position.runningBest) {
        position.runningBest = bar.low;
      }
    }
  }

  private getTotalContracts(): number {
    return this.positionList.reduce((sum, position) => sum + position.contracts, 0);
  }

  private getTotalAmountUsd(): number {
    return this.positionList.reduce((sum, position) => sum + position.amountUsd, 0);
  }

  private async sync(): Promise<void> {
    if (this.isSyncRunning) {
      this.isSyncRerunRequested = true;

      return;
    }

    this.isSyncRunning = true;

    try {
      do {
        this.isSyncRerunRequested = false;
        await this.executeSync();
      } while (this.isSyncRerunRequested);
    } finally {
      this.isSyncRunning = false;
    }
  }

  private async executeSync(): Promise<void> {
    if (this.isCatchUpActive) return;

    for (const order of this.entryOrderList.filter((entry) => entry.isCancelRequested && entry.exchangeOrderId !== null)) {
      const isCancelled = await this.port.cancelEntryOrder({ localOrderId: order.localOrderId, exchangeOrderId: order.exchangeOrderId as string });

      if (isCancelled) {
        this.entryOrderList = this.entryOrderList.filter((entry) => entry.localOrderId !== order.localOrderId);
      }
    }

    const cancelList = [...this.cancelRequestList];

    this.cancelRequestList = [];

    for (const cancelArgs of cancelList) {
      await this.port.cancelEntryOrder(cancelArgs);
    }

    for (let placementPass = 0; placementPass < MAX_ENTRY_PLACEMENT_PASS_COUNT; placementPass++) {
      const unplacedList = this.entryOrderList.filter((entry) => entry.exchangeOrderId === null);

      if (unplacedList.length === 0) break;

      let progressCount = 0;

      if (this.port.placeEntryOrderList && unplacedList.length > 1) {
        const resultList = await this.port.placeEntryOrderList(
          unplacedList.map((order) => ({
            localOrderId: order.localOrderId,
            side: order.side,
            price: order.price,
            amountUsd: order.amountUsd,
          })),
        );

        unplacedList.forEach((order, index) => {
          if (this.applyEntryPlacementResult(order, resultList[index] ?? null) !== "deferred") progressCount++;
        });
      } else {
        for (const order of unplacedList) {
          const result = await this.port.placeEntryOrder({
            localOrderId: order.localOrderId,
            side: order.side,
            price: order.price,
            amountUsd: order.amountUsd,
          });

          if (this.applyEntryPlacementResult(order, result) !== "deferred") progressCount++;
        }
      }

      if (progressCount === 0) break;
    }

    await this.finishExecuteSync();
  }

  private applyEntryPlacementResult(order: LiveEntryOrderState, result: PlaceEntryOrderResult | null): "placed" | "rejected" | "deferred" {
    if (result === null) {
      this.entryOrderList = this.entryOrderList.filter((entry) => entry.localOrderId !== order.localOrderId);
      this.emitEvent("entry_order_rejected", { localOrderId: order.localOrderId, price: order.price });

      return "rejected";
    }

    if (isDeferredEntryPlacement(result)) return "deferred";

    order.exchangeOrderId = result.exchangeOrderId;

    const acceptedAmountUsd = result.acceptedAmountUsd;

    if (acceptedAmountUsd === undefined || acceptedAmountUsd >= order.amountUsd) return "placed";

    const shortfallAmountUsd = order.amountUsd - acceptedAmountUsd;

    order.amountUsd = acceptedAmountUsd;
    this.entryOrderList.push({
      localOrderId: `lo_${this.nextLocalOrderNumber++}`,
      side: order.side,
      price: order.price,
      amountUsd: shortfallAmountUsd,
      exchangeOrderId: null,
      createdAtBar: order.createdAtBar,
    });

    return "placed";
  }

  private async finishExecuteSync(): Promise<void> {
    if (this.desiredMarketEntry !== null) {
      const entry = this.desiredMarketEntry;

      this.desiredMarketEntry = null;
      await this.executeMarketEntry(entry);
    }

    if (this.pendingCloseContracts > 0) {
      const closeArgs = { amountUsd: this.pendingCloseAmountUsd, contracts: this.pendingCloseContracts };

      this.pendingCloseAmountUsd = 0;
      this.pendingCloseContracts = 0;

      const closeResult = await this.port.closePositionMarket(closeArgs);

      if (closeResult !== null) {
        this.emitEvent(MARKET_CLOSE_FILLED_EVENT, { price: closeResult.exitPrice, time: this.currentBar?.time ?? 0 });
      }
    }

    await this.syncProtectiveOrders();
  }

  private requireMarketEntrySupport(): void {
    if (!this.port.openPositionMarket) {
      throw new Error(
        "Market entry (openLong/openShort) requires LiveExecutionPort.openPositionMarket, which this host did not implement. Use placeLimitOrder, or implement openPositionMarket on the port.",
      );
    }
  }

  private async executeMarketEntry(entry: { side: "buy" | "sell"; amountUsd: number }): Promise<void> {
    if (!this.port.openPositionMarket) {
      throw new Error("LiveExecutionPort.openPositionMarket is not implemented");
    }

    const result = await this.port.openPositionMarket(entry);

    if (result === null) {
      this.emitEvent("market_entry_rejected", { side: entry.side, amountUsd: entry.amountUsd });

      return;
    }

    const position: LivePositionState = {
      localPositionId: `pos_${this.nextLocalPositionNumber++}`,
      side: entry.side === "buy" ? "long" : "short",
      entryPrice: result.entryPrice,
      amountUsd: entry.amountUsd,
      contracts: entry.amountUsd / result.entryPrice,
      entryTime: this.currentBar?.time ?? 0,
      runningBest: result.entryPrice,
    };

    this.positionList.push(position);

    if (this.strategy.onOrderFill) {
      this.strategy.onOrderFill(
        {
          id: `me_${position.localPositionId}`,
          side: entry.side,
          type: "market",
          price: result.entryPrice,
          amountUsd: entry.amountUsd,
          fillTime: this.currentBar?.time ?? 0,
          positionId: position.localPositionId,
        },
        this,
      );
    }

    this.emitEvent(MARKET_ENTRY_FILLED_EVENT, {
      side: entry.side,
      price: result.entryPrice,
      amountUsd: entry.amountUsd,
      time: position.entryTime,
    });
  }

  private async syncProtectiveOrders(): Promise<void> {
    const hasPositions = this.positionList.length > 0;
    const desiredStopLoss = hasPositions && this.desiredStopLossPrice !== null
      ? { price: this.desiredStopLossPrice, contracts: this.getTotalContracts() }
      : null;
    const desiredTakeProfit = hasPositions && this.desiredTakeProfitPrice !== null
      ? { price: this.desiredTakeProfitPrice, contracts: this.getTotalContracts() }
      : null;

    if (!desiredStopLoss && this.stopLossExchangeOrderIdList.length > 0) {
      const orderIdList = this.stopLossExchangeOrderIdList;

      this.stopLossExchangeOrderIdList = [];
      this.lastSyncedStopLoss = null;
      await this.port.cancelStopLoss({ exchangeOrderIdList: orderIdList });
    } else if (desiredStopLoss && !this.isProtectiveSyncHeld && !this.isProtectiveOrderSynced(this.lastSyncedStopLoss, desiredStopLoss)) {
      const result = await this.port.replaceStopLoss({
        previousExchangeOrderIdList: this.stopLossExchangeOrderIdList,
        price: desiredStopLoss.price,
        amountUsd: this.getTotalAmountUsd(),
        contracts: desiredStopLoss.contracts,
        reason: this.desiredStopLossReason,
      });

      if (result !== null) {
        this.stopLossExchangeOrderIdList = result.exchangeOrderIdList;
        this.lastSyncedStopLoss = result.isComplete ? desiredStopLoss : null;
      }
    }

    if (!desiredTakeProfit && this.takeProfitExchangeOrderIdList.length > 0) {
      const orderIdList = this.takeProfitExchangeOrderIdList;

      this.takeProfitExchangeOrderIdList = [];
      this.lastSyncedTakeProfit = null;
      await this.port.cancelTakeProfit({ exchangeOrderIdList: orderIdList });
    } else if (desiredTakeProfit && !this.isProtectiveSyncHeld && !this.isProtectiveOrderSynced(this.lastSyncedTakeProfit, desiredTakeProfit)) {
      const result = await this.port.replaceTakeProfit({
        previousExchangeOrderIdList: this.takeProfitExchangeOrderIdList,
        price: desiredTakeProfit.price,
        amountUsd: this.getTotalAmountUsd(),
        contracts: desiredTakeProfit.contracts,
      });

      if (result !== null) {
        this.takeProfitExchangeOrderIdList = result.exchangeOrderIdList;
        this.lastSyncedTakeProfit = result.isComplete ? desiredTakeProfit : null;
      }
    }
  }

  private isProtectiveOrderSynced(synced: ProtectiveOrderSyncState | null, desired: ProtectiveOrderSyncState): boolean {
    return synced !== null && synced.price === desired.price && synced.contracts === desired.contracts;
  }
}
