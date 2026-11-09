import type { PaperRunnerSnapshot, StrategyRuntimeSnapshot } from "./snapshot.types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`Invalid snapshot: ${path} must be an object`);

  return value;
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Invalid snapshot: ${path} must be an array`);

  return value;
}

function requireFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid snapshot: ${path} must be a finite number`);
  }

  return value;
}

function requireInteger(value: unknown, path: string, minimum: number): number {
  const number = requireFiniteNumber(value, path);

  if (!Number.isInteger(number) || number < minimum) {
    throw new Error(`Invalid snapshot: ${path} must be an integer greater than or equal to ${minimum}`);
  }

  return number;
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string") throw new Error(`Invalid snapshot: ${path} must be a string`);

  return value;
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new Error(`Invalid snapshot: ${path} must be a boolean`);

  return value;
}

function validateSerializableValue(value: unknown, path: string): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;

  if (typeof value === "number") {
    requireFiniteNumber(value, path);

    return;
  }

  if (Array.isArray(value)) {
    value.forEach((entry, index) => validateSerializableValue(entry, `${path}[${index}]`));

    return;
  }

  const record = requireRecord(value, path);

  for (const [key, entry] of Object.entries(record)) {
    if (entry === undefined) continue;
    validateSerializableValue(entry, `${path}.${key}`);
  }
}

function validateObjectList(value: unknown, path: string): Record<string, unknown>[] {
  return requireArray(value, path).map((entry, index) => requireRecord(entry, `${path}[${index}]`));
}

function validateUniqueIds(recordList: Record<string, unknown>[], path: string): void {
  const idSet = new Set<string>();

  for (let i = 0; i < recordList.length; i++) {
    const id = requireString(recordList[i].id, `${path}[${i}].id`);

    if (idSet.has(id)) throw new Error(`Invalid snapshot: duplicate id ${id} in ${path}`);
    idSet.add(id);
  }
}

function validateTimedObjectList(value: unknown, path: string, field: string): Record<string, unknown>[] {
  const recordList = validateObjectList(value, path);
  let previousTime = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < recordList.length; i++) {
    const time = requireFiniteNumber(recordList[i][field], `${path}[${i}].${field}`);

    if (time < previousTime) throw new Error(`Invalid snapshot: ${path} is not chronological`);
    previousTime = time;
  }

  return recordList;
}

function validatePairList(value: unknown, path: string, stringKey = false): Array<string | number> {
  const pairList = requireArray(value, path);
  const keySet = new Set<string | number>();
  const keyList: Array<string | number> = [];

  for (let i = 0; i < pairList.length; i++) {
    const pair = requireArray(pairList[i], `${path}[${i}]`);

    if (pair.length !== 2) throw new Error(`Invalid snapshot: ${path}[${i}] must contain two values`);
    const key = stringKey
      ? requireString(pair[0], `${path}[${i}][0]`)
      : requireFiniteNumber(pair[0], `${path}[${i}][0]`);

    if (keySet.has(key)) throw new Error(`Invalid snapshot: duplicate key ${key} in ${path}`);
    keySet.add(key);
    keyList.push(key);
    validateSerializableValue(pair[1], `${path}[${i}][1]`);
  }

  return keyList;
}

function requirePositiveNumber(value: unknown, path: string): number {
  const number = requireFiniteNumber(value, path);

  if (number <= 0) throw new Error(`Invalid snapshot: ${path} must be positive`);

  return number;
}

function validateBar(value: unknown, path: string): Record<string, unknown> {
  const bar = requireRecord(value, path);
  requireFiniteNumber(bar.time, `${path}.time`);
  const open = requirePositiveNumber(bar.open, `${path}.open`);
  const high = requirePositiveNumber(bar.high, `${path}.high`);
  const low = requirePositiveNumber(bar.low, `${path}.low`);
  const close = requirePositiveNumber(bar.close, `${path}.close`);
  const volume = requireFiniteNumber(bar.volume, `${path}.volume`);

  if (volume < 0) throw new Error(`Invalid snapshot: ${path}.volume must be nonnegative`);
  if (high < low || high < open || high < close || low > open || low > close) {
    throw new Error(`Invalid snapshot: ${path} has inconsistent prices`);
  }

  return bar;
}

function validateBarList(value: unknown, path: string): Record<string, unknown>[] {
  const valueList = requireArray(value, path);
  const barList = valueList.map((bar, index) => validateBar(bar, `${path}[${index}]`));
  let previousTime = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < barList.length; i++) {
    const time = requireFiniteNumber(barList[i].time, `${path}[${i}].time`);

    if (time <= previousTime) throw new Error(`Invalid snapshot: ${path} is not strictly chronological`);
    previousTime = time;
  }

  return barList;
}

function validatePosition(position: Record<string, unknown>, path: string): void {
  const side = requireString(position.side, `${path}.side`);

  if (side !== "long" && side !== "short") throw new Error(`Invalid snapshot: ${path}.side is invalid`);
  requirePositiveNumber(position.entryPrice, `${path}.entryPrice`);
  requirePositiveNumber(position.sizeUsd, `${path}.sizeUsd`);
  requireFiniteNumber(position.entryTime, `${path}.entryTime`);
  requireFiniteNumber(position.pnl, `${path}.pnl`);
  requirePositiveNumber(position.runningBest, `${path}.runningBest`);

  if (position.stopLoss !== undefined) requirePositiveNumber(position.stopLoss, `${path}.stopLoss`);
  if (position.takeProfit !== undefined) requirePositiveNumber(position.takeProfit, `${path}.takeProfit`);
  if (position.stopLossReason !== undefined) requireString(position.stopLossReason, `${path}.stopLossReason`);
  if (position.takeProfitReason !== undefined) requireString(position.takeProfitReason, `${path}.takeProfitReason`);
  if (position.tag !== undefined) requireString(position.tag, `${path}.tag`);
}

function validatePendingOrder(order: Record<string, unknown>, path: string): void {
  const side = requireString(order.side, `${path}.side`);
  const type = requireString(order.type, `${path}.type`);

  if (side !== "buy" && side !== "sell") throw new Error(`Invalid snapshot: ${path}.side is invalid`);
  if (type !== "limit" && type !== "stop") throw new Error(`Invalid snapshot: ${path}.type is invalid`);
  requirePositiveNumber(order.price, `${path}.price`);
  requirePositiveNumber(order.amountUsd, `${path}.amountUsd`);
}

function validateTrade(trade: Record<string, unknown>, path: string): void {
  requireString(trade.positionId, `${path}.positionId`);
  const side = requireString(trade.side, `${path}.side`);

  if (side !== "long" && side !== "short") throw new Error(`Invalid snapshot: ${path}.side is invalid`);
  requirePositiveNumber(trade.entryPrice, `${path}.entryPrice`);
  requirePositiveNumber(trade.exitPrice, `${path}.exitPrice`);
  requirePositiveNumber(trade.sizeUsd, `${path}.sizeUsd`);
  requireFiniteNumber(trade.pnl, `${path}.pnl`);
  requireFiniteNumber(trade.pnlPercent, `${path}.pnlPercent`);
  requireFiniteNumber(trade.entryTime, `${path}.entryTime`);
  requireFiniteNumber(trade.exitTime, `${path}.exitTime`);
  requireString(trade.exitReason, `${path}.exitReason`);
  requireFiniteNumber(trade.commission, `${path}.commission`);
  requireFiniteNumber(trade.funding, `${path}.funding`);
  requireFiniteNumber(trade.netPnl, `${path}.netPnl`);

  for (const field of ["slippage", "slippagePercent"]) {
    if (trade[field] === undefined) continue;

    const cost = requireFiniteNumber(trade[field], `${path}.${field}`);

    if (cost < 0) throw new Error(`Invalid snapshot: ${path}.${field} must be nonnegative`);
  }
}

function validateNumericPairValues(value: unknown, path: string): void {
  const pairList = requireArray(value, path);

  for (let i = 0; i < pairList.length; i++) {
    const pair = requireArray(pairList[i], `${path}[${i}]`);
    requireFiniteNumber(pair[1], `${path}[${i}][1]`);
  }
}

function validateOiOhlc(value: unknown, path: string): void {
  const bar = requireRecord(value, path);
  requireFiniteNumber(bar.time, `${path}.time`);
  requireFiniteNumber(bar.open, `${path}.open`);
  requireFiniteNumber(bar.high, `${path}.high`);
  requireFiniteNumber(bar.low, `${path}.low`);
  requireFiniteNumber(bar.close, `${path}.close`);
}

function validateSerializedAuxSeries(value: unknown, path: string): void {
  const series = requireRecord(value, path);

  for (const key of ["oiByTime", "liqLongByTime", "liqShortByTime", "lsrByTime"]) {
    validatePairList(series[key], `${path}.${key}`);
    validateNumericPairValues(series[key], `${path}.${key}`);
  }

  validatePairList(series.oiOhlcByTime, `${path}.oiOhlcByTime`);
  const oiPairList = requireArray(series.oiOhlcByTime, `${path}.oiOhlcByTime`);

  for (let i = 0; i < oiPairList.length; i++) {
    const pair = requireArray(oiPairList[i], `${path}.oiOhlcByTime[${i}]`);
    validateOiOhlc(pair[1], `${path}.oiOhlcByTime[${i}][1]`);
  }
}

function validateNullableNumberList(value: unknown, path: string): void {
  const valueList = requireArray(value, path);

  for (let i = 0; i < valueList.length; i++) {
    if (valueList[i] !== null) requireFiniteNumber(valueList[i], `${path}[${i}]`);
  }
}

function validateAuxHistory(value: unknown, path: string): void {
  const history = requireRecord(value, path);

  for (const key of ["oi", "liqLong", "liqShort", "lsr"]) {
    validateNullableNumberList(history[key], `${path}.${key}`);
  }
}

function validateTimeframeList(value: unknown, path: string): void {
  const timeframeList = validateObjectList(value, path);
  const resolutionSet = new Set<string>();

  for (let i = 0; i < timeframeList.length; i++) {
    const timeframe = timeframeList[i];
    const itemPath = `${path}[${i}]`;
    const resolution = requireString(timeframe.resolution, `${itemPath}.resolution`);

    if (resolutionSet.has(resolution)) throw new Error(`Invalid snapshot: duplicate timeframe ${resolution}`);
    resolutionSet.add(resolution);
    const barList = validateBarList(timeframe.barList, `${itemPath}.barList`);
    const currentIndex = requireInteger(timeframe.currentIndex, `${itemPath}.currentIndex`, -1);

    if (currentIndex >= barList.length) throw new Error(`Invalid snapshot: ${itemPath}.currentIndex exceeds bars`);
    requirePositiveNumber(timeframe.durationMs, `${itemPath}.durationMs`);
    requireInteger(timeframe.maCacheIndex, `${itemPath}.maCacheIndex`, -2);
    validateSerializedAuxSeries(timeframe.auxSeriesData, `${itemPath}.auxSeriesData`);
    validateAuxHistory(timeframe.auxHistoryByKind, `${itemPath}.auxHistoryByKind`);
    requireArray(timeframe.oiOhlcHistory, `${itemPath}.oiOhlcHistory`).forEach((entry, index) => {
      if (entry !== null) validateOiOhlc(entry, `${itemPath}.oiOhlcHistory[${index}]`);
    });
  }
}

function validateMaValues(value: unknown, path: string): void {
  const maValues = requireRecord(value, path);

  for (const key of ["ma25", "ma50", "ma100", "ma200"]) {
    requireFiniteNumber(maValues[key], `${path}.${key}`);
  }

  for (const key of ["ma99", "ma1000"]) {
    if (maValues[key] !== undefined && maValues[key] !== null) {
      requireFiniteNumber(maValues[key], `${path}.${key}`);
    }
  }
}

function validateResolutionSeries(value: unknown, path: string, maValues: boolean): void {
  validatePairList(value, path, true);
  const resolutionPairList = requireArray(value, path);

  for (let i = 0; i < resolutionPairList.length; i++) {
    const resolutionPair = requireArray(resolutionPairList[i], `${path}[${i}]`);
    const valuePairList = requireArray(resolutionPair[1], `${path}[${i}][1]`);
    const timeSet = new Set<number>();

    for (let j = 0; j < valuePairList.length; j++) {
      const valuePair = requireArray(valuePairList[j], `${path}[${i}][1][${j}]`);

      if (valuePair.length !== 2) throw new Error(`Invalid snapshot: ${path}[${i}][1][${j}] must contain two values`);
      const time = requireFiniteNumber(valuePair[0], `${path}[${i}][1][${j}][0]`);

      if (timeSet.has(time)) throw new Error(`Invalid snapshot: duplicate time ${time} in ${path}`);
      timeSet.add(time);

      if (maValues) validateMaValues(valuePair[1], `${path}[${i}][1][${j}][1]`);
      else requireFiniteNumber(valuePair[1], `${path}[${i}][1][${j}][1]`);
    }
  }
}

function validateRuntimeSnapshotRecord(snapshot: Record<string, unknown>): void {
  if (snapshot.version !== 1) throw new Error("Invalid snapshot: unsupported runtime version");

  const positionList = validateObjectList(snapshot.positionList, "runtime.positionList");
  const pendingOrderList = validateObjectList(snapshot.pendingOrderList, "runtime.pendingOrderList");
  validateUniqueIds(positionList, "runtime.positionList");
  validateUniqueIds(pendingOrderList, "runtime.pendingOrderList");

  positionList.forEach((position, index) => validatePosition(position, `runtime.positionList[${index}]`));
  pendingOrderList.forEach((order, index) => validatePendingOrder(order, `runtime.pendingOrderList[${index}]`));
  requireInteger(snapshot.nextPositionId, "runtime.nextPositionId", 1);
  requireInteger(snapshot.nextOrderId, "runtime.nextOrderId", 1);
  requireInteger(snapshot.currentBarIndex, "runtime.currentBarIndex", -1);
  requireInteger(snapshot.fundingIndex, "runtime.fundingIndex", 0);
  requireBoolean(snapshot.applyFundingCost, "runtime.applyFundingCost");
  requireFiniteNumber(snapshot.balance, "runtime.balance");
  requireFiniteNumber(snapshot.totalCommission, "runtime.totalCommission");
  requireFiniteNumber(snapshot.totalFunding, "runtime.totalFunding");

  if (snapshot.stopLossSlippagePercent !== undefined) {
    const stopLossSlippagePercent = requireFiniteNumber(
      snapshot.stopLossSlippagePercent,
      "runtime.stopLossSlippagePercent",
    );

    if (stopLossSlippagePercent < 0 || stopLossSlippagePercent > 100) {
      throw new Error("Invalid snapshot: runtime.stopLossSlippagePercent must be between 0 and 100");
    }
  }

  const barHistory = validateBarList(snapshot.barHistory, "runtime.barHistory");
  const currentBar = snapshot.currentBar === null
    ? null
    : validateBar(snapshot.currentBar, "runtime.currentBar");

  if (currentBar) {
    const currentTime = requireFiniteNumber(currentBar.time, "runtime.currentBar.time");
    const lastHistory = barHistory[barHistory.length - 1];

    if (lastHistory && requireFiniteNumber(lastHistory.time, "runtime.barHistory.last.time") >= currentTime) {
      throw new Error("Invalid snapshot: current bar must be newer than bar history");
    }

    for (let i = 0; i < positionList.length; i++) {
      const entryTime = requireFiniteNumber(positionList[i].entryTime, `runtime.positionList[${i}].entryTime`);

      if (entryTime > currentTime) throw new Error("Invalid snapshot: position entry is newer than current bar");
    }
  }

  const expectedCurrentBarIndex = currentBar === null ? -1 : barHistory.length;

  if (snapshot.currentBarIndex !== expectedCurrentBarIndex) {
    throw new Error("Invalid snapshot: currentBarIndex does not match bar history");
  }

  if ((currentBar === null) !== (snapshot.currentBarIndex === -1)) {
    throw new Error("Invalid snapshot: current bar presence does not match currentBarIndex");
  }

  for (let i = 0; i < pendingOrderList.length; i++) {
    const createdAtBar = requireInteger(
      pendingOrderList[i].createdAtBar,
      `runtime.pendingOrderList[${i}].createdAtBar`,
      -1,
    );

    if (createdAtBar > snapshot.currentBarIndex) {
      throw new Error("Invalid snapshot: pending order was created after current bar");
    }
  }

  const nextPositionId = requireInteger(snapshot.nextPositionId, "runtime.nextPositionId", 1);
  const nextOrderId = requireInteger(snapshot.nextOrderId, "runtime.nextOrderId", 1);

  for (const position of positionList) {
    const id = requireString(position.id, "runtime.positionList.id");
    const number = Number(id.replace(/^pos_/, ""));

    if (!Number.isInteger(number) || number < 1 || number >= nextPositionId) {
      throw new Error(`Invalid snapshot: position id ${id} conflicts with nextPositionId`);
    }
  }

  for (const order of pendingOrderList) {
    const id = requireString(order.id, "runtime.pendingOrderList.id");
    const number = Number(id.replace(/^order_/, ""));

    if (!Number.isInteger(number) || number < 1 || number >= nextOrderId) {
      throw new Error(`Invalid snapshot: order id ${id} conflicts with nextOrderId`);
    }
  }

  const tradeList = validateTimedObjectList(snapshot.tradeList, "runtime.tradeList", "exitTime");
  tradeList.forEach((trade, index) => validateTrade(trade, `runtime.tradeList[${index}]`));
  const equityList = validateTimedObjectList(snapshot.equityList, "runtime.equityList", "timestamp");
  equityList.forEach((point, index) => {
    requireInteger(point.barIndex, `runtime.equityList[${index}].barIndex`, 0);
    requireFiniteNumber(point.balance, `runtime.equityList[${index}].balance`);
  });
  validateTimedObjectList(snapshot.eventList, "runtime.eventList", "time");
  const fundingRateList = validateTimedObjectList(snapshot.fundingRateList, "runtime.fundingRateList", "time");
  fundingRateList.forEach((rate, index) => requireFiniteNumber(rate.rate, `runtime.fundingRateList[${index}].rate`));

  if (requireInteger(snapshot.fundingIndex, "runtime.fundingIndex", 0) > fundingRateList.length) {
    throw new Error("Invalid snapshot: fundingIndex exceeds funding rate count");
  }

  const positionIdSet = new Set(positionList.map((position) => requireString(position.id, "runtime.positionList.id")));
  const commissionPositionIdList = validatePairList(snapshot.commissionByPositionId, "runtime.commissionByPositionId", true);
  const displayPositionIdList = validatePairList(snapshot.displayByPositionId, "runtime.displayByPositionId", true);
  const fundingPositionIdList = validatePairList(snapshot.fundingByPositionId, "runtime.fundingByPositionId", true);

  for (const id of [...commissionPositionIdList, ...displayPositionIdList, ...fundingPositionIdList]) {
    if (typeof id !== "string" || !positionIdSet.has(id)) {
      throw new Error(`Invalid snapshot: position bookkeeping refers to unknown id ${id}`);
    }
  }

  if (commissionPositionIdList.length !== positionIdSet.size || fundingPositionIdList.length !== positionIdSet.size) {
    throw new Error("Invalid snapshot: position commission or funding bookkeeping is incomplete");
  }

  validateNumericPairValues(snapshot.commissionByPositionId, "runtime.commissionByPositionId");
  validateNumericPairValues(snapshot.fundingByPositionId, "runtime.fundingByPositionId");

  validatePairList(snapshot.oiOhlcByTime, "runtime.oiOhlcByTime");
  validateResolutionSeries(snapshot.maValuesByResolution, "runtime.maValuesByResolution", true);
  validateResolutionSeries(snapshot.volume24hByResolution, "runtime.volume24hByResolution", false);
  validateTimeframeList(snapshot.timeframeList, "runtime.timeframeList");
  const params = requireRecord(snapshot.params, "runtime.params");

  for (const [key, value] of Object.entries(params)) {
    if (typeof value !== "string" && typeof value !== "boolean" && typeof value !== "number") {
      throw new Error(`Invalid snapshot: runtime.params.${key} has invalid value`);
    }

    if (typeof value === "number") requireFiniteNumber(value, `runtime.params.${key}`);
  }

  requireRecord(snapshot.rawConfig, "runtime.rawConfig");
  const commission = requireRecord(snapshot.commission, "runtime.commission");
  const makerRate = requireFiniteNumber(commission.makerRate, "runtime.commission.makerRate");
  const takerRate = requireFiniteNumber(commission.takerRate, "runtime.commission.takerRate");

  if (makerRate < 0 || takerRate < 0) throw new Error("Invalid snapshot: commission rates must be nonnegative");
  if (snapshot.mainResolution !== null) requireString(snapshot.mainResolution, "runtime.mainResolution");
  validateSerializedAuxSeries(snapshot.auxSeriesData, "runtime.auxSeriesData");
  validateAuxHistory(snapshot.auxHistoryByKind, "runtime.auxHistoryByKind");
  requireArray(snapshot.oiOhlcHistory, "runtime.oiOhlcHistory").forEach((entry, index) => {
    if (entry !== null) validateOiOhlc(entry, `runtime.oiOhlcHistory[${index}]`);
  });
  validateSerializableValue(snapshot, "runtime");
}

function cloneSerializable<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value));
}

export function validateAndCloneRuntimeSnapshot(value: unknown): StrategyRuntimeSnapshot {
  const snapshot = requireRecord(value, "runtime");
  validateRuntimeSnapshotRecord(snapshot);

  return cloneSerializable<StrategyRuntimeSnapshot>(snapshot);
}

/**
 * Strategy state belongs to the strategy, not to the runner: it is deep-copied as is, without checking
 * its numbers, so a non-finite value inside it cannot break taking or restoring a snapshot.
 */
function cloneOpaqueValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneOpaqueValue);

  return isRecord(value) ? cloneOpaqueRecord(value) : value;
}

function cloneOpaqueRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, cloneOpaqueValue(entry)]));
}

/**
 * Checks and copies only the paper runner's own fields; `runtimeSnapshot` must come already validated
 * and copied, so the runtime part is walked once instead of once per wrapping layer.
 */
export function assemblePaperSnapshot(snapshot: Record<string, unknown>, runtimeSnapshot: StrategyRuntimeSnapshot): PaperRunnerSnapshot {
  if (snapshot.version !== 1) throw new Error("Invalid snapshot: unsupported paper runner version");

  const resolution = requireString(snapshot.resolution, "paper.resolution");
  const initialized = requireBoolean(snapshot.initialized, "paper.initialized");
  const drainedEventCount = requireInteger(snapshot.drainedEventCount, "paper.drainedEventCount", 0);

  if (drainedEventCount > runtimeSnapshot.eventList.length) {
    throw new Error("Invalid snapshot: drainedEventCount exceeds event count");
  }

  validatePairList(snapshot.volume24hByTime, "paper.volume24hByTime");
  const strategySnapshot = snapshot.strategySnapshot === null
    ? null
    : cloneOpaqueRecord(requireRecord(snapshot.strategySnapshot, "paper.strategySnapshot"));

  return {
    version: 1,
    resolution,
    initialized,
    runtimeSnapshot,
    strategySnapshot,
    drainedEventCount,
    volume24hByTime: cloneSerializable<Array<[number, number]>>(snapshot.volume24hByTime),
  };
}

export function validateAndClonePaperSnapshot(value: unknown): PaperRunnerSnapshot {
  const snapshot = requireRecord(value, "paper");

  return assemblePaperSnapshot(snapshot, validateAndCloneRuntimeSnapshot(snapshot.runtimeSnapshot));
}
