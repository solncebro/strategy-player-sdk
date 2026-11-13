import type {
  AuxSeriesData,
  AuxSeriesKind,
  BacktestContextOptions,
  BacktestContextResult,
  BacktestEvent,
  Bar,
  CommissionConfig,
  EquityPoint,
  FilledOrder,
  FundingRate,
  MaValues,
  OiOhlc,
  OiProvider,
  ParamValue,
  PendingOrder,
  Position,
  PositionOptions,
  Strategy,
  TimeframeData,
  Trade,
  TradingEnv,
} from "../types";
import { barDurationMs } from "./timeframe";
import type { RuntimeTimeframeSnapshot, SerializedAuxSeriesData, StrategyRuntimeSnapshot } from "../snapshot.types";
import { validateAndCloneRuntimeSnapshot } from "../snapshot-validation";

interface ClosePositionByIdArgs {
  positionId: string;
  exitPrice: number;
  exitReason: string;
  commissionType: "maker" | "taker" | null;
  isStopLoss?: boolean;
}

interface TimeframeStore {
  resolution: string;
  barList: Bar[];
  auxSeriesData: AuxSeriesData;
  durationMs: number;
  currentIndex: number;
  auxHistoryByKind: Record<AuxSeriesKind, Array<number | null>>;
  oiOhlcHistory: Array<OiOhlc | null>;
  maCacheIndex: number;
  maCacheValue: MaValues | null;
}

const EMPTY_AUX_SERIES: AuxSeriesData = {
  oiByTime: new Map(),
  liqLongByTime: new Map(),
  liqShortByTime: new Map(),
  lsrByTime: new Map(),
};

const AUX_KIND_LIST: AuxSeriesKind[] = ["oi", "liqLong", "liqShort", "lsr"];

const ZERO_MA_VALUES: MaValues = {
  ma25: 0,
  ma50: 0,
  ma100: 0,
  ma200: 0,
  ma99: null,
  ma1000: null,
};

function createTimeframeStore(data: TimeframeData): TimeframeStore {
  const barList = [...data.barList].sort((a, b) => a.time - b.time);

  return {
    resolution: data.resolution,
    barList,
    auxSeriesData: data.auxSeriesData ?? EMPTY_AUX_SERIES,
    durationMs: barDurationMs(data.resolution),
    currentIndex: -1,
    auxHistoryByKind: { oi: [], liqLong: [], liqShort: [], lsr: [] },
    oiOhlcHistory: [],
    maCacheIndex: -2,
    maCacheValue: null,
  };
}

function serializeAuxSeriesData(data: AuxSeriesData): SerializedAuxSeriesData {
  return {
    oiByTime: [...data.oiByTime.entries()],
    liqLongByTime: [...data.liqLongByTime.entries()],
    liqShortByTime: [...data.liqShortByTime.entries()],
    lsrByTime: [...data.lsrByTime.entries()],
    oiOhlcByTime: [...(data.oiOhlcByTime ?? new Map()).entries()],
  };
}

function deserializeAuxSeriesData(data: SerializedAuxSeriesData): AuxSeriesData {
  return {
    oiByTime: new Map(data.oiByTime),
    liqLongByTime: new Map(data.liqLongByTime),
    liqShortByTime: new Map(data.liqShortByTime),
    lsrByTime: new Map(data.lsrByTime),
    oiOhlcByTime: new Map(data.oiOhlcByTime),
  };
}

function captureEnumerableParams(params: Record<string, ParamValue>): Record<string, ParamValue> {
  const captured: Record<string, ParamValue> = {};

  for (const key in params) captured[key] = params[key];

  return captured;
}

function snapshotTimeframeStore(store: TimeframeStore): RuntimeTimeframeSnapshot {
  return {
    resolution: store.resolution,
    barList: store.barList,
    auxSeriesData: serializeAuxSeriesData(store.auxSeriesData),
    durationMs: store.durationMs,
    currentIndex: store.currentIndex,
    auxHistoryByKind: store.auxHistoryByKind,
    oiOhlcHistory: store.oiOhlcHistory,
    maCacheIndex: store.maCacheIndex,
    maCacheValue: store.maCacheValue,
  };
}

function restoreTimeframeStore(snapshot: RuntimeTimeframeSnapshot): TimeframeStore {
  return {
    resolution: snapshot.resolution,
    barList: snapshot.barList,
    auxSeriesData: deserializeAuxSeriesData(snapshot.auxSeriesData),
    durationMs: snapshot.durationMs,
    currentIndex: snapshot.currentIndex,
    auxHistoryByKind: snapshot.auxHistoryByKind,
    oiOhlcHistory: snapshot.oiOhlcHistory,
    maCacheIndex: snapshot.maCacheIndex,
    maCacheValue: snapshot.maCacheValue,
  };
}

function getAuxMapFor(data: AuxSeriesData, kind: AuxSeriesKind): Map<number, number> {
  if (kind === "oi") return data.oiByTime;
  if (kind === "liqLong") return data.liqLongByTime;
  if (kind === "liqShort") return data.liqShortByTime;
  return data.lsrByTime;
}

const MA_PERIOD_LIST = [
  { period: 25, key: "ma25" as const },
  { period: 50, key: "ma50" as const },
  { period: 100, key: "ma100" as const },
  { period: 200, key: "ma200" as const },
];

function computeMaValuesFromClosedBars(barList: Bar[], currentIndex: number): MaValues {
  const result: MaValues = {
    ma25: 0,
    ma50: 0,
    ma100: 0,
    ma200: 0,
    ma99: null,
    ma1000: null,
  };

  for (const { period, key } of MA_PERIOD_LIST) {
    if (currentIndex + 1 < period) continue;

    let sum = 0;
    const startInclusive = currentIndex - period + 1;

    for (let i = startInclusive; i <= currentIndex; i++) {
      sum += barList[i].close;
    }

    result[key] = sum / period;
  }

  return result;
}

const ZERO_COMMISSION: CommissionConfig = {
  makerRate: 0,
  takerRate: 0,
};

export class StrategyRuntimeContext implements TradingEnv {
  private positionById = new Map<string, Position>();
  private nextPositionId = 1;
  private commissionByPositionId = new Map<string, number>();
  private displayByPositionId = new Map<string, Record<string, unknown>>();
  private fundingByPositionId = new Map<string, number>();

  private balance: number;
  private tradeList: Trade[] = [];
  private equityList: EquityPoint[] = [];
  private barHistory: Bar[] = [];
  private currentBarIndex = -1;
  private currentBar: Bar | null = null;

  private pendingOrderList: PendingOrder[] = [];
  private nextOrderId = 1;
  private commission: CommissionConfig;
  private stopLossSlippagePercent: number;
  private totalCommission = 0;
  private totalFunding = 0;

  private fundingRateList: FundingRate[];
  private fundingIndex = 0;
  private applyFundingCost: boolean;

  private params: Record<string, ParamValue>;
  private rawConfig: Record<string, unknown>;
  private strategy: Strategy | null = null;
  private eventList: BacktestEvent[] = [];

  private auxSeriesData: AuxSeriesData;
  private auxHistoryByKind: Record<AuxSeriesKind, Array<number | null>> = {
    oi: [],
    liqLong: [],
    liqShort: [],
    lsr: [],
  };
  private oiOhlcHistory: Array<OiOhlc | null> = [];
  private oiOhlcByTime: Map<number, OiOhlc>;
  private readonly oiProvider: OiProvider | null;
  private frozenOiHistoryLength = 0;

  private readonly timeframeStoreByRes = new Map<string, TimeframeStore>();

  private readonly maValuesByResolution = new Map<
    string,
    Map<number, MaValues>
  >();
  private readonly volume24hByResolution = new Map<string, Map<number, number>>();
  /** resolution → indicator id → bar open time → value (host-computed, see Strategy.requiredIndicators). */
  private readonly indicatorSeriesByResolution = new Map<string, Map<string, Map<number, number>>>();
  private mainResolution: string | null = null;

  constructor(initialBalance: number, options?: BacktestContextOptions) {
    this.balance = initialBalance;
    this.commission = options?.commission ?? ZERO_COMMISSION;
    this.stopLossSlippagePercent = options?.stopLossSlippagePercent === undefined
      ? 0
      : options.stopLossSlippagePercent;

    if (
      typeof this.stopLossSlippagePercent !== "number" ||
      !Number.isFinite(this.stopLossSlippagePercent) ||
      this.stopLossSlippagePercent < 0 ||
      this.stopLossSlippagePercent > 100
    ) {
      throw new Error("stopLossSlippagePercent must be a finite number between 0 and 100");
    }

    this.fundingRateList = options?.fundingRateList ?? [];
    this.applyFundingCost = options?.applyFundingCost ?? true;
    this.params = options?.params ?? {};
    this.rawConfig = options?.rawConfig ?? {};
    this.auxSeriesData = options?.auxSeriesData ?? EMPTY_AUX_SERIES;
    this.oiOhlcByTime = new Map(options?.auxSeriesData?.oiOhlcByTime ?? []);
    this.oiProvider = options?.oiProvider ?? null;

    for (const data of options?.timeframeDataList ?? []) {
      this.timeframeStoreByRes.set(data.resolution, createTimeframeStore(data));
    }
  }

  setStrategy(strategy: Strategy): void {
    this.strategy = strategy;
  }

  setMainResolution(resolution: string): void {
    this.mainResolution = resolution;
  }

  setParams(params: Record<string, ParamValue>): void {
    this.params = params;
  }

  getSnapshot(): StrategyRuntimeSnapshot {
    const capturedOiOhlcHistory = this.barHistory.map((bar, index) => {
      if (index < this.frozenOiHistoryLength) return this.oiOhlcHistory[index] ?? null;

      return this.oiProvider?.(bar.time) ?? this.oiOhlcHistory[index] ?? null;
    });
    const capturedOiHistory = this.oiProvider === null
      ? this.auxHistoryByKind.oi
      : capturedOiOhlcHistory.map((bar) => bar?.close ?? null);
    const capturedAuxHistoryByKind = { ...this.auxHistoryByKind, oi: capturedOiHistory };

    return validateAndCloneRuntimeSnapshot({
      version: 1,
      positionList: [...this.positionById.values()],
      nextPositionId: this.nextPositionId,
      commissionByPositionId: [...this.commissionByPositionId.entries()],
      displayByPositionId: [...this.displayByPositionId.entries()],
      fundingByPositionId: [...this.fundingByPositionId.entries()],
      balance: this.balance,
      tradeList: this.tradeList,
      equityList: this.equityList,
      barHistory: this.barHistory,
      currentBarIndex: this.currentBarIndex,
      currentBar: this.currentBar,
      pendingOrderList: this.pendingOrderList,
      nextOrderId: this.nextOrderId,
      commission: this.commission,
      stopLossSlippagePercent: this.stopLossSlippagePercent,
      totalCommission: this.totalCommission,
      totalFunding: this.totalFunding,
      fundingRateList: this.fundingRateList,
      fundingIndex: this.fundingIndex,
      applyFundingCost: this.applyFundingCost,
      params: captureEnumerableParams(this.params),
      rawConfig: this.rawConfig,
      eventList: this.eventList,
      auxSeriesData: serializeAuxSeriesData(this.auxSeriesData),
      auxHistoryByKind: capturedAuxHistoryByKind,
      oiOhlcHistory: capturedOiOhlcHistory,
      oiOhlcByTime: [...this.oiOhlcByTime.entries()],
      timeframeList: [...this.timeframeStoreByRes.values()].map(snapshotTimeframeStore),
      maValuesByResolution: [...this.maValuesByResolution.entries()].map(([resolution, valuesByTime]) => [
        resolution,
        [...valuesByTime.entries()],
      ]),
      volume24hByResolution: [...this.volume24hByResolution.entries()].map(([resolution, valuesByTime]) => [
        resolution,
        [...valuesByTime.entries()],
      ]),
      mainResolution: this.mainResolution,
    });
  }

  restoreSnapshot(value: unknown): void {
    const snapshot = validateAndCloneRuntimeSnapshot(value);

    this.positionById = new Map(snapshot.positionList.map((position) => [position.id, position]));
    this.nextPositionId = snapshot.nextPositionId;
    this.commissionByPositionId = new Map(snapshot.commissionByPositionId);
    this.displayByPositionId = new Map(snapshot.displayByPositionId);
    this.fundingByPositionId = new Map(snapshot.fundingByPositionId);
    this.balance = snapshot.balance;
    this.tradeList = snapshot.tradeList;
    this.equityList = snapshot.equityList;
    this.barHistory = snapshot.barHistory;
    this.currentBarIndex = snapshot.currentBarIndex;
    this.currentBar = snapshot.currentBar;
    this.pendingOrderList = snapshot.pendingOrderList;
    this.nextOrderId = snapshot.nextOrderId;
    this.commission = snapshot.commission;
    this.stopLossSlippagePercent = snapshot.stopLossSlippagePercent ?? 0;
    this.totalCommission = snapshot.totalCommission;
    this.totalFunding = snapshot.totalFunding;
    this.fundingRateList = snapshot.fundingRateList;
    this.fundingIndex = snapshot.fundingIndex;
    this.applyFundingCost = snapshot.applyFundingCost;
    this.params = snapshot.params;
    this.rawConfig = snapshot.rawConfig;
    this.eventList = snapshot.eventList;
    this.auxSeriesData = deserializeAuxSeriesData(snapshot.auxSeriesData);
    this.auxHistoryByKind = snapshot.auxHistoryByKind;
    this.oiOhlcHistory = snapshot.oiOhlcHistory;
    this.frozenOiHistoryLength = snapshot.oiOhlcHistory.length;
    this.oiOhlcByTime = new Map(snapshot.oiOhlcByTime);
    this.timeframeStoreByRes.clear();

    for (const timeframeSnapshot of snapshot.timeframeList) {
      this.timeframeStoreByRes.set(timeframeSnapshot.resolution, restoreTimeframeStore(timeframeSnapshot));
    }

    this.maValuesByResolution.clear();

    for (const [resolution, valuesByTime] of snapshot.maValuesByResolution) {
      this.maValuesByResolution.set(resolution, new Map(valuesByTime));
    }

    this.volume24hByResolution.clear();

    for (const [resolution, valuesByTime] of snapshot.volume24hByResolution) {
      this.volume24hByResolution.set(resolution, new Map(valuesByTime));
    }

    this.mainResolution = snapshot.mainResolution;
  }

  /**
   * Inject one open-interest OHLC candle (coins) for a bar time. Used by live/paper
   * runners that receive open interest incrementally per closed bar; must be called
   * before `processBar` for that bar so `getOiOhlc()/getOiOhlcHistory()` see it.
   */
  setOiOhlc(time: number, oiBar: OiOhlc): void {
    this.oiOhlcByTime.set(time, oiBar);
  }

  setMaValuesForResolution(
    resolution: string,
    mapByTime: Map<number, MaValues>,
  ): void {
    this.maValuesByResolution.set(resolution, mapByTime);
  }

  setVolume24hForResolution(
    resolution: string,
    mapByTime: Map<number, number>,
  ): void {
    this.volume24hByResolution.set(resolution, mapByTime);
  }

  /** Register a full indicator series (backtest): bar open time → value; warm-up bars are simply absent. */
  setIndicatorSeries(resolution: string, id: string, seriesByTime: Map<number, number>): void {
    let seriesById = this.indicatorSeriesByResolution.get(resolution);

    if (!seriesById) {
      seriesById = new Map();
      this.indicatorSeriesByResolution.set(resolution, seriesById);
    }

    seriesById.set(id, seriesByTime);
  }

  /**
   * Write one indicator value (mock/paper feeds, one bar at a time). `null` stores nothing and removes a
   * previous value for that time, so a re-fed bar never keeps a stale number.
   */
  setIndicatorValue(resolution: string, id: string, time: number, value: number | null): void {
    let seriesById = this.indicatorSeriesByResolution.get(resolution);

    if (!seriesById) {
      seriesById = new Map();
      this.indicatorSeriesByResolution.set(resolution, seriesById);
    }

    let seriesByTime = seriesById.get(id);

    if (!seriesByTime) {
      seriesByTime = new Map();
      seriesById.set(id, seriesByTime);
    }

    if (value === null) {
      seriesByTime.delete(time);

      return;
    }

    seriesByTime.set(time, value);
  }

  /** Open-interest candle of a main-resolution bar time, without side effects (null when unknown). */
  peekOiOhlc(time: number): OiOhlc | null {
    if (this.oiProvider !== null) return this.oiProvider(time);

    return this.oiOhlcByTime.get(time) ?? null;
  }

  getIndicator(id: string, resolution?: string): number | null {
    const res = resolution ?? this.mainResolution;

    if (!res) return null;

    const seriesByTime = this.indicatorSeriesByResolution.get(res)?.get(id);

    if (res === this.mainResolution) {
      if (!this.currentBar || !seriesByTime) return null;

      return seriesByTime.get(this.currentBar.time) ?? null;
    }

    const store = this.requireTimeframeStore(res);

    if (store.currentIndex < 0 || !seriesByTime) return null;

    const bar = store.barList[store.currentIndex];

    if (!bar) return null;

    return seriesByTime.get(bar.time) ?? null;
  }

  getIndicatorHistory(id: string, count: number, resolution?: string): Array<number | null> {
    const res = resolution ?? this.mainResolution;

    if (!res || count <= 0) return [];

    const seriesByTime = this.indicatorSeriesByResolution.get(res)?.get(id);
    let timeList: number[];

    if (res === this.mainResolution) {
      if (!this.currentBar) return [];

      const priorCount = count - 1;
      const priorList = priorCount > 0 ? this.barHistory.slice(-priorCount) : [];

      timeList = [...priorList.map((bar) => bar.time), this.currentBar.time];
    } else {
      const store = this.requireTimeframeStore(res);

      if (store.currentIndex < 0) return [];

      timeList = store.barList
        .slice(Math.max(0, store.currentIndex + 1 - count), store.currentIndex + 1)
        .map((bar) => bar.time);
    }

    return timeList.map((time) => seriesByTime?.get(time) ?? null);
  }

  getVolume24h(resolution?: string): number | null {
    const res = resolution ?? this.mainResolution;

    if (!res) return null;

    const map = this.volume24hByResolution.get(res);

    if (!map) return null;

    if (res === this.mainResolution) {
      if (!this.currentBar) return null;

      return map.get(this.currentBar.time) ?? null;
    }

    const store = this.timeframeStoreByRes.get(res);

    if (!store || store.currentIndex < 0) return null;

    const bar = store.barList[store.currentIndex];

    if (!bar) return null;

    return map.get(bar.time) ?? null;
  }

  openLong(sizeUsd: number, options?: PositionOptions): void {
    this.openPositionAtMarket("long", sizeUsd, options);
  }

  openShort(sizeUsd: number, options?: PositionOptions): void {
    this.openPositionAtMarket("short", sizeUsd, options);
  }

  closeLong(): void {
    this.closeBySignal("long");
  }

  closeShort(): void {
    this.closeBySignal("short");
  }

  placeLimitOrder(side: "buy" | "sell", price: number, amountUsd: number): string {
    const id = `order_${this.nextOrderId++}`;
    this.pendingOrderList.push({
      id,
      side,
      type: "limit",
      price,
      amountUsd,
      createdAtBar: this.currentBarIndex,
    });
    return id;
  }

  cancelOrder(orderId: string): boolean {
    const index = this.pendingOrderList.findIndex((o) => o.id === orderId);
    if (index === -1) return false;
    this.pendingOrderList.splice(index, 1);
    return true;
  }

  cancelAllOrders(): void {
    this.pendingOrderList = [];
  }

  modifyOrderPrice(orderId: string, newPrice: number): boolean {
    const order = this.pendingOrderList.find((o) => o.id === orderId);
    if (!order) return false;
    order.price = newPrice;
    return true;
  }

  getPendingOrderList(): PendingOrder[] {
    return [...this.pendingOrderList];
  }

  getPosition(positionId?: string): Position | null {
    if (positionId) {
      return this.getPositionById(positionId);
    }

    const first = this.positionById.values().next().value;
    if (!first || !this.currentBar) return null;
    return { ...first, pnl: this.calcPnl(first, this.currentBar.close) };
  }

  getPositionList(): Position[] {
    if (!this.currentBar) return [];

    return Array.from(this.positionById.values()).map((pos) => ({
      ...pos,
      pnl: this.calcPnl(pos, this.currentBar!.close),
    }));
  }

  closePosition(positionId?: string, exitReason?: string): void {
    if (!this.currentBar) return;

    const reason = exitReason ?? "close";

    if (positionId) {
      this.closePositionById({ positionId, exitPrice: this.currentBar.close, exitReason: reason, commissionType: "taker" });
    } else {
      const first = this.positionById.values().next().value;

      if (first) this.closePositionById({ positionId: first.id, exitPrice: this.currentBar.close, exitReason: reason, commissionType: "taker" });
    }
  }

  closeAllPositions(exitReason?: string): void {
    if (!this.currentBar) return;

    const reason = exitReason ?? "close";

    for (const pos of [...this.positionById.values()]) {
      this.closePositionById({ positionId: pos.id, exitPrice: this.currentBar.close, exitReason: reason, commissionType: "taker" });
    }
  }

  setStopLoss(positionIdOrPrice: string | number, price?: number, reason?: string): void {
    if (typeof positionIdOrPrice === "number") {
      const first = this.positionById.values().next().value;

      if (first) {
        first.stopLoss = positionIdOrPrice;
        first.stopLossReason = reason;
      }
    } else {
      const pos = this.positionById.get(positionIdOrPrice);

      if (pos && price !== undefined) {
        pos.stopLoss = price;
        pos.stopLossReason = reason;
      }
    }
  }

  setTakeProfit(positionId: string, price: number, reason?: string): void {
    const pos = this.positionById.get(positionId);

    if (pos) {
      pos.takeProfit = price;
      pos.takeProfitReason = reason;
    }
  }

  getBalance(): number {
    return this.balance;
  }

  getBarIndex(): number {
    return this.currentBarIndex;
  }

  getCurrentBar(): Bar {
    if (!this.currentBar) throw new Error("No current bar");
    return this.currentBar;
  }

  getHistory(count: number, resolution?: string): Bar[] {
    if (resolution === undefined) {
      return this.barHistory.slice(-count);
    }

    const store = this.requireTimeframeStore(resolution);

    if (store.currentIndex < 0 || count <= 0) return [];

    const endExclusive = store.currentIndex + 1;
    const startInclusive = Math.max(0, endExclusive - count);

    return store.barList.slice(startInclusive, endExclusive);
  }

  getOiClose(resolution?: string): number | null {
    return this.lookupAuxForResolution("oi", resolution);
  }

  getOiOhlc(resolution?: string): OiOhlc | null {
    if (resolution === undefined) {
      if (!this.currentBar) return null;

      if (this.oiProvider !== null) return this.oiProvider(this.currentBar.time);

      return this.oiOhlcByTime.get(this.currentBar.time) ?? null;
    }

    const store = this.requireTimeframeStore(resolution);

    if (store.currentIndex < 0) return null;

    const bar = store.barList[store.currentIndex];

    return store.auxSeriesData.oiOhlcByTime?.get(bar.time) ?? null;
  }

  // With a provider the main-resolution series resolves by the price bars' times at call time —
  // index-aligned with the frozen array (barHistory never contains the current bar), late OI visible.
  getOiOhlcHistory(count: number, resolution?: string): Array<OiOhlc | null> {
    if (resolution === undefined) {
      const startIndex = Math.max(0, this.barHistory.length - count);

      return this.barHistory.slice(startIndex).map((bar, offset) => {
        const index = startIndex + offset;

        if (index < this.frozenOiHistoryLength) return this.oiOhlcHistory[index] ?? null;

        return this.oiProvider?.(bar.time) ?? this.oiOhlcHistory[index] ?? null;
      });
    }

    const store = this.requireTimeframeStore(resolution);

    return store.oiOhlcHistory.slice(-count);
  }

  getLiqLongUsd(resolution?: string): number | null {
    return this.lookupAuxForResolution("liqLong", resolution);
  }

  getLiqShortUsd(resolution?: string): number | null {
    return this.lookupAuxForResolution("liqShort", resolution);
  }

  getLongShortRatio(resolution?: string): number | null {
    return this.lookupAuxForResolution("lsr", resolution);
  }

  getCurrentFundingRate(): number | null {
    if (!this.currentBar || this.fundingRateList.length === 0) return null;
    const t = this.currentBar.time;
    let lo = 0;
    let hi = this.fundingRateList.length - 1;
    let bestIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.fundingRateList[mid].time <= t) {
        bestIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return bestIdx >= 0 ? this.fundingRateList[bestIdx].rate : null;
  }

  getRecentFundingRates(count: number): number[] {
    if (!this.currentBar || count <= 0) return [];
    const t = this.currentBar.time;
    let endIdx = -1;
    let lo = 0;
    let hi = this.fundingRateList.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.fundingRateList[mid].time <= t) {
        endIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (endIdx < 0) return [];
    const startIdx = Math.max(0, endIdx - count + 1);
    return this.fundingRateList.slice(startIdx, endIdx + 1).map((f) => f.rate);
  }

  getAuxHistory(series: AuxSeriesKind, count: number, resolution?: string): Array<number | null> {
    if (resolution === undefined) {
      if (series === "oi" && this.oiProvider !== null) {
        return this.getOiOhlcHistory(count).map((bar) => bar?.close ?? null);
      }

      return this.auxHistoryByKind[series].slice(-count);
    }

    const store = this.requireTimeframeStore(resolution);

    return store.auxHistoryByKind[series].slice(-count);
  }

  getMaValues(resolution: string): MaValues {
    const injectedMap = this.maValuesByResolution.get(resolution);

    if (injectedMap) {
      if (resolution === this.mainResolution) {
        if (!this.currentBar) return { ...ZERO_MA_VALUES };

        const injected = injectedMap.get(this.currentBar.time);

        if (injected) return injected;
      } else {
        const store = this.timeframeStoreByRes.get(resolution);

        if (store && store.currentIndex >= 0) {
          const bar = store.barList[store.currentIndex];

          if (bar) {
            const injected = injectedMap.get(bar.time);

            if (injected) return injected;
          }
        }
      }
    }

    const store = this.timeframeStoreByRes.get(resolution);

    if (!store || store.currentIndex < 0) {
      return { ...ZERO_MA_VALUES };
    }

    if (store.maCacheIndex === store.currentIndex && store.maCacheValue) {
      return store.maCacheValue;
    }

    const computed = computeMaValuesFromClosedBars(store.barList, store.currentIndex);
    store.maCacheIndex = store.currentIndex;
    store.maCacheValue = computed;

    return computed;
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
    if (!this.currentBar) return;

    this.eventList.push({ type, time: this.currentBar.time, data });
  }

  setPositionTag(positionId: string, tag: string): void {
    const position = this.positionById.get(positionId);

    if (position) position.tag = tag;
  }

  setPositionDisplay(positionId: string, data: Record<string, unknown>): void {
    this.displayByPositionId.set(positionId, data);
  }

  // `_maValues` is accepted for backward-compat with existing callers (player / MockTradingEnv /
  // PaperStrategyRunner) but is no longer used by the runtime: the main-TF MA the strategy sees comes
  // straight from `strategy.onBar(bar, maValues, env)`, and MTF MAs come via setMaValuesForResolution.
  processBar(bar: Bar, _maValues?: MaValues): void {
    if (this.currentBar) {
      this.barHistory.push(this.currentBar);
      this.pushAuxHistoryFor(this.currentBar.time);
    }
    this.currentBarIndex++;
    this.currentBar = bar;

    this.advanceTimeframeStores(bar.time);

    if (this.positionById.size > 0) {
      this.updateRunningBest(bar);
      this.checkStopLoss(bar);
    }

    this.checkPendingOrders(bar);
    this.checkEntryBarStopLoss(bar);
    this.applyFunding(bar);

    this.equityList.push({
      barIndex: this.currentBarIndex,
      timestamp: bar.time,
      balance: this.getEffectiveBalance(),
    });
  }

  private advanceTimeframeStores(mainBarTime: number): void {
    for (const store of this.timeframeStoreByRes.values()) {
      while (
        store.currentIndex + 1 < store.barList.length &&
        store.barList[store.currentIndex + 1].time + store.durationMs <= mainBarTime
      ) {
        store.currentIndex++;
        store.maCacheIndex = -2;
        store.maCacheValue = null;

        const bar = store.barList[store.currentIndex];

        for (const kind of AUX_KIND_LIST) {
          const value = getAuxMapFor(store.auxSeriesData, kind).get(bar.time);
          store.auxHistoryByKind[kind].push(value === undefined ? null : value);
        }
        store.oiOhlcHistory.push(store.auxSeriesData.oiOhlcByTime?.get(bar.time) ?? null);
      }
    }
  }

  forceCloseAll(): void {
    this.pendingOrderList = [];

    if (!this.currentBar || this.positionById.size === 0) return;

    for (const pos of [...this.positionById.values()]) {
      this.closePositionById({ positionId: pos.id, exitPrice: this.currentBar.close, exitReason: "end_of_data", commissionType: "taker" });
    }
  }

  getResult(): BacktestContextResult {
    return { tradeList: this.tradeList, equityList: this.equityList, eventList: this.eventList };
  }

  private updateRunningBest(bar: Bar): void {
    for (const position of this.positionById.values()) {
      if (position.side === "long") {
        if (bar.high > position.runningBest) position.runningBest = bar.high;
      } else {
        if (bar.low < position.runningBest) position.runningBest = bar.low;
      }
    }
  }

  private getAuxMapByKind(kind: AuxSeriesKind): Map<number, number> {
    if (kind === "oi") return this.auxSeriesData.oiByTime;
    if (kind === "liqLong") return this.auxSeriesData.liqLongByTime;
    if (kind === "liqShort") return this.auxSeriesData.liqShortByTime;
    return this.auxSeriesData.lsrByTime;
  }

  private lookupAuxOnCurrentBar(kind: AuxSeriesKind): number | null {
    if (!this.currentBar) return null;

    if (kind === "oi" && this.oiProvider !== null) return this.oiProvider(this.currentBar.time)?.close ?? null;

    const value = this.getAuxMapByKind(kind).get(this.currentBar.time);

    return value === undefined ? null : value;
  }

  private lookupAuxForResolution(kind: AuxSeriesKind, resolution?: string): number | null {
    if (resolution === undefined) {
      return this.lookupAuxOnCurrentBar(kind);
    }

    const store = this.requireTimeframeStore(resolution);

    if (store.currentIndex < 0) return null;

    const bar = store.barList[store.currentIndex];
    const value = getAuxMapFor(store.auxSeriesData, kind).get(bar.time);

    return value === undefined ? null : value;
  }

  private requireTimeframeStore(resolution: string): TimeframeStore {
    const store = this.timeframeStoreByRes.get(resolution);

    if (!store) {
      throw new Error(
        `Timeframe "${resolution}" is not loaded. Declare it in Strategy.requiredTimeframes.`,
      );
    }

    return store;
  }

  private pushAuxHistoryFor(timeMs: number): void {
    for (const kind of AUX_KIND_LIST) {
      if (kind === "oi" && this.oiProvider !== null) {
        this.auxHistoryByKind.oi.push(this.oiProvider(timeMs)?.close ?? null);
        continue;
      }

      const value = this.getAuxMapByKind(kind).get(timeMs);
      this.auxHistoryByKind[kind].push(value === undefined ? null : value);
    }

    const oiBar = this.oiProvider?.(timeMs) ?? this.oiOhlcByTime.get(timeMs) ?? null;
    this.oiOhlcHistory.push(oiBar);
  }

  private getPositionById(positionId: string): Position | null {
    const pos = this.positionById.get(positionId);

    if (!pos || !this.currentBar) return null;

    return { ...pos, pnl: this.calcPnl(pos, this.currentBar.close) };
  }

  // Evaluate one position's stop-loss against a bar and, if breached, close it at
  // the stop price (taker) and fire onOrderFill with a synthetic "stop" order.
  // Returns true if the stop fired. Shared by the start-of-bar sweep (checkStopLoss)
  // and the entry-bar sweep (checkEntryBarStopLoss).
  private tryTriggerStopLoss(position: Position, bar: Bar): boolean {
    if (position.stopLoss === undefined) return false;

    const isTriggered =
      position.side === "long"
        ? bar.low <= position.stopLoss
        : bar.high >= position.stopLoss;

    if (!isTriggered) return false;

    const entryPrice = position.entryPrice;
    const runningBest = position.runningBest;
    this.closePositionById({ positionId: position.id, exitPrice: position.stopLoss, exitReason: position.stopLossReason ?? "stop_loss", commissionType: "taker", isStopLoss: true });

    if (this.strategy?.onOrderFill) {
      this.strategy.onOrderFill(
        {
          id: `sl_${position.id}`,
          side: position.side === "long" ? "sell" : "buy",
          type: "stop",
          price: position.stopLoss,
          amountUsd: position.sizeUsd,
          fillTime: bar.time,
          positionId: position.id,
          entryPrice,
          runningBest,
        },
        this,
      );
    }

    return true;
  }

  private checkStopLoss(bar: Bar): void {
    for (const position of [...this.positionById.values()]) {
      if (this.tryTriggerStopLoss(position, bar)) continue;

      if (position.side === "long") {
        if (position.takeProfit !== undefined && bar.high >= position.takeProfit) {
          this.closePositionById({ positionId: position.id, exitPrice: position.takeProfit, exitReason: position.takeProfitReason ?? "take_profit", commissionType: "taker" });
        }
      } else {
        if (position.takeProfit !== undefined && bar.low <= position.takeProfit) {
          this.closePositionById({ positionId: position.id, exitPrice: position.takeProfit, exitReason: position.takeProfitReason ?? "take_profit", commissionType: "taker" });
        }
      }
    }
  }

  // Entry-candle stop-loss for positions opened via a LIMIT fill on THIS bar.
  // A limit fills when price reaches its level; the adverse extreme (short: bar.high,
  // long: bar.low) is a continuation AFTER the fill, so a breach is unambiguously
  // post-entry — the stop is triggered at the stop price on the same candle instead of
  // letting the position ride to a catastrophic close. Take-profit is intentionally NOT
  // checked here (the favorable extreme sits on the pre-fill side of a limit fill, so
  // counting it would be a false fill). Market entries are excluded: they open at
  // bar.close inside onBar, which runs after processBar, so no such position exists yet.
  private checkEntryBarStopLoss(bar: Bar): void {
    for (const position of [...this.positionById.values()]) {
      if (position.entryTime !== bar.time) continue;
      this.tryTriggerStopLoss(position, bar);
    }
  }

  private checkPendingOrders(bar: Bar): void {
    const filledIndexList: number[] = [];

    for (let i = 0; i < this.pendingOrderList.length; i++) {
      const order = this.pendingOrderList[i];

      if (order.type === "stop") {
        const triggered =
          order.side === "sell"
            ? bar.low <= order.price
            : bar.high >= order.price;

        if (triggered) {
          filledIndexList.push(i);
          this.fillOrder(order, bar);
        }
      } else {
        const triggered =
          order.side === "buy"
            ? bar.low <= order.price
            : bar.high >= order.price;

        if (triggered) {
          filledIndexList.push(i);
          this.fillOrder(order, bar);
        }
      }
    }

    for (let i = filledIndexList.length - 1; i >= 0; i--) {
      this.pendingOrderList.splice(filledIndexList[i], 1);
    }
  }

  private fillOrder(order: PendingOrder, bar: Bar): void {
    const fillPrice = order.price;
    const commissionRate = order.type === "limit" ? this.commission.makerRate : this.commission.takerRate;
    const fillCommission = order.amountUsd * commissionRate;
    this.totalCommission += fillCommission;
    this.balance -= fillCommission;

    const positionId = `pos_${this.nextPositionId++}`;
    const side: "long" | "short" = order.side === "buy" ? "long" : "short";

    this.positionById.set(positionId, {
      id: positionId,
      side,
      entryPrice: fillPrice,
      sizeUsd: order.amountUsd,
      entryTime: bar.time,
      pnl: 0,
      runningBest: fillPrice,
    });

    this.commissionByPositionId.set(positionId, fillCommission);
    this.fundingByPositionId.set(positionId, 0);

    const filledOrder: FilledOrder = {
      id: order.id,
      side: order.side,
      type: order.type,
      price: fillPrice,
      amountUsd: order.amountUsd,
      fillTime: bar.time,
      positionId,
    };

    if (this.strategy?.onOrderFill) {
      this.strategy.onOrderFill(filledOrder, this);
    }
  }

  private applyFunding(bar: Bar): void {
    if (!this.applyFundingCost) return;
    if (this.positionById.size === 0 || this.fundingRateList.length === 0) return;

    while (
      this.fundingIndex < this.fundingRateList.length &&
      this.fundingRateList[this.fundingIndex].time <= bar.time
    ) {
      const fundingRate = this.fundingRateList[this.fundingIndex];

      for (const position of this.positionById.values()) {
        if (fundingRate.time >= position.entryTime) {
          const sign = position.side === "long" ? -1 : 1;
          const cost = position.sizeUsd * fundingRate.rate * sign;
          this.balance += cost;
          const current = this.fundingByPositionId.get(position.id) ?? 0;
          this.fundingByPositionId.set(position.id, current + cost);
          this.totalFunding += cost;
        }
      }

      this.fundingIndex++;
    }
  }

  private openPositionAtMarket(side: "long" | "short", sizeUsd: number, options?: PositionOptions): void {
    if (!this.currentBar) {
      throw new Error(`Cannot open ${side}: no current bar`);
    }

    const positionId = `pos_${this.nextPositionId++}`;
    const entryCommission = sizeUsd * this.commission.takerRate;
    this.totalCommission += entryCommission;
    this.balance -= entryCommission;
    this.commissionByPositionId.set(positionId, entryCommission);
    this.fundingByPositionId.set(positionId, 0);

    this.positionById.set(positionId, {
      id: positionId,
      side,
      entryPrice: this.currentBar.close,
      sizeUsd,
      entryTime: this.currentBar.time,
      stopLoss: options?.stopLoss,
      takeProfit: options?.takeProfit,
      stopLossReason: options?.stopLossReason,
      takeProfitReason: options?.takeProfitReason,
      tag: options?.tag,
      pnl: 0,
      runningBest: this.currentBar.close,
    });
  }

  private closeBySignal(side: "long" | "short"): void {
    if (!this.currentBar) {
      throw new Error(`Cannot close ${side}: no current bar`);
    }

    const position = [...this.positionById.values()].find((p) => p.side === side);

    if (!position) {
      throw new Error(`Cannot close ${side}: no ${side} position open`);
    }

    this.closePositionById({ positionId: position.id, exitPrice: this.currentBar.close, exitReason: "close", commissionType: "taker" });
  }

  private calcPnl(position: Position, exitPrice: number): number {
    return position.side === "long"
      ? position.sizeUsd * (exitPrice - position.entryPrice) / position.entryPrice
      : position.sizeUsd * (position.entryPrice - exitPrice) / position.entryPrice;
  }

  private closePositionById(args: ClosePositionByIdArgs): void {
    const { positionId, exitPrice, exitReason, commissionType } = args;
    const position = this.positionById.get(positionId);

    if (!position || !this.currentBar) return;

    let exitCommission = 0;

    if (commissionType) {
      const rate = commissionType === "maker" ? this.commission.makerRate : this.commission.takerRate;
      exitCommission = position.sizeUsd * (exitPrice / position.entryPrice) * rate;
      this.totalCommission += exitCommission;
      this.balance -= exitCommission;
    }

    const entryCommission = this.commissionByPositionId.get(positionId) ?? 0;
    const totalPositionCommission = entryCommission + exitCommission;
    const positionFunding = this.fundingByPositionId.get(positionId) ?? 0;

    const rawPnl = this.calcPnl(position, exitPrice);
    const slippage = args.isStopLoss && rawPnl < 0
      ? position.sizeUsd * this.stopLossSlippagePercent / 100
      : 0;
    const slippagePercent = slippage / position.sizeUsd * 100;
    const pnl = rawPnl - slippage;
    const pnlPercent = (pnl / position.sizeUsd) * 100;

    this.tradeList.push({
      positionId,
      side: position.side,
      entryPrice: position.entryPrice,
      exitPrice,
      sizeUsd: position.sizeUsd,
      pnl,
      pnlPercent,
      entryTime: position.entryTime,
      exitTime: this.currentBar.time,
      stopLoss: position.stopLoss,
      takeProfit: position.takeProfit,
      exitReason,
      tag: position.tag,
      commission: totalPositionCommission,
      funding: positionFunding,
      slippage,
      slippagePercent,
      netPnl: pnl - totalPositionCommission + positionFunding,
      display: this.displayByPositionId.get(positionId),
    });

    this.balance += pnl;
    this.positionById.delete(positionId);
    this.commissionByPositionId.delete(positionId);
    this.fundingByPositionId.delete(positionId);
    this.displayByPositionId.delete(positionId);
  }

  private getEffectiveBalance(): number {
    if (this.positionById.size === 0 || !this.currentBar) return this.balance;

    let unrealizedPnl = 0;

    for (const pos of this.positionById.values()) {
      unrealizedPnl += this.calcPnl(pos, this.currentBar.close);
    }

    return this.balance + unrealizedPnl;
  }
}
