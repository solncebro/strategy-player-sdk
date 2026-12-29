# strategy-player-sdk

Stable contract between [strategy-player](https://github.com/solncebro/strategy-player) backtest engine and external strategy repositories.

> **Single source of truth** for `TradingEnv` types and runtime behavior. Same code path runs in backtest and in live trading. Strategies depend only on this SDK.

## Install

```bash
yarn add @solncebro/strategy-player-sdk@^2.7.0
```

Для местной разработки библиотеки:

```bash
yarn build
cp -R dist/. ../strategy-player/node_modules/@solncebro/strategy-player-sdk/dist/
cp package.json ../strategy-player/node_modules/@solncebro/strategy-player-sdk/package.json
```

Настройка проскальзывания стопа, снимки бумажного исполнителя и `raiseHistoryLimit` появились в 2.5.0; версия 2.4.0 и более ранние их не поддерживают.

## Quick start

```typescript
// my-strategy/src/index.ts
import { defineStrategy } from "@solncebro/strategy-player-sdk";

export default defineStrategy({
  name: "My Strategy",
  version: "1.0",
  params: {
    fastPeriod: 9,
    slowPeriod: 21,
    positionSize: 100,
  },
  init(env) {
    /* one-time setup before the first bar */
  },
  onBar(bar, maValues, env) {
    const fastPeriod = env.getParam("fastPeriod", 9);
    const slowPeriod = env.getParam("slowPeriod", 21);

    const history = env.getHistory(slowPeriod);
    if (history.length < slowPeriod) return;

    /* ... your trading logic ... */
  },
  onOrderFill(filledOrder, env) {
    /* react to limit/stop fills */
  },
  onEnd(env) {
    /* cleanup at the end of the run */
  },
});
```

Compile your strategy with `tsc` (or via esbuild bundling, which the player does at upload time), then upload through the strategy-player UI or pass the entry path to the backtest API.

## Public surface

- **`TradingEnv`** — the interface every strategy interacts with. Methods for opening/closing positions, placing limit orders, reading history and aux series, configuring stop loss, emitting events, and querying parameters. See `src/types.ts`.
- **`Strategy`** — the contract your default export must satisfy.
- **`defineStrategy<TParams>(spec)`** — type-safe declarative helper. Narrows `env.getParam("key", default)` to the parameter's actual type.
- **`Bar`, `MaValues`, `Position`, `FilledOrder`, `PendingOrder`, `Trade`, `EquityPoint`, `BacktestEvent`, `BacktestColumnSpec`, `BacktestTooltip`** and other domain types.
- **`Strategy.backtestColumns`** — optional extra columns for the backtest trades table; values via `env.setPositionDisplay()` → `Trade.display`.
- **`API_VERSION`** — the SDK version your bundle was built against.
- **`stopLossSlippagePercent`** — необязательная настройка исполнения и `MockTradingEnv`: от 0 до 100 процентов размера позиции, по умолчанию 0. Дополнительный расход возникает только при фактическом убыточном стопе и уже входит в прибыль сделки; положительные составляющие доступны через `Trade.slippage` и `Trade.slippagePercent`. Цены исполнения и комиссии не меняются. Старые снимки без настройки восстанавливаются с нулём; подробности — §5.1 в `behavior.md`.

- **v2.7 (необязательные добавления, по умолчанию поведение прежнее):** поля свечи `closeTime` (настоящее время закрытия — учитывается в защите от заглядывания вперёд при чтении других таймфреймов), `session`, `adjustmentFactor`; настройка `gapFillMode` (`"exact"` по умолчанию или `"open"` — исполнение по цене открытия, если свеча открылась за уровнем стопа, цели или лимитной заявки; `behavior.md` §4); календарь `tradingDayList` и метод `TradingEnv.getTradingDay()` (`behavior.md` §22); интервалы `"1W"` и `"1M"`.

- **`Strategy.requiredIndicators`** — market series the host computes with the shared indicator library; the strategy only reads them (v2.6, `behavior.md` §20):

  ```typescript
  export default defineStrategy({
    name: "My Strategy",
    version: "1.0.0",
    params: { averagePeriod: 20 },
    requiredIndicators: [
      { id: "trend", kind: "sma", period: 200 },
      { id: "range", kind: "avgRangePercent", period: { param: "averagePeriod", default: 20 } },
    ],
    onBar(bar, _ma, env) {
      const trend = env.getIndicator?.("trend"); // value on the current bar, null while warming up
      if (trend === null || trend === undefined) return;
      // ...
    },
  });
  ```

## Subpath exports

| Import path | Use for |
|---|---|
| `@solncebro/strategy-player-sdk` | Strategy code (types + `defineStrategy`) |
| `@solncebro/strategy-player-sdk/runtime` | Backtest runner (player only — `StrategyRuntimeContext`) |
| `@solncebro/strategy-player-sdk/indicators` | Shared indicator formulas (`computeIndicatorSeries`, `createRollingIndicator`, `evaluateIndicatorWindow`) used by the host to serve `Strategy.requiredIndicators` |
| `@solncebro/strategy-player-sdk/testing` | Unit tests for strategies (`MockTradingEnv`) |
| `@solncebro/strategy-player-sdk/live` | Live and paper runners, including durable paper snapshots |

`PaperStrategyRunner.getSnapshot()` returns a versioned `PaperRunnerSnapshot`. Its runner-owned
fields are JSON-serializable; the strategy's optional state snapshot is copied as is, so keeping it
JSON-serializable is the strategy's responsibility. It includes the complete paper runtime, the
strategy state, event-drain position, resolution, initialization state, and incremental 24-hour
volume series. Persist it only after the bar and its host-side effects have completed. A fresh runner
can resume with `restoreSnapshot(snapshot)`. Restore validates the complete value before changing
runner state and rejects unsupported versions, a different resolution, non-finite numbers in the
runner-owned fields, duplicate identifiers, and inconsistent time or counter state. The external
open-interest provider is intentionally not serialized; already observed open-interest history is
stored in the snapshot. After restoring and replaying missed bars, a live host can call
`setParams(params)` to reconnect its mutable shared parameter source. `StrategyRuntimeContext` offers
the same `getSnapshot()` / `restoreSnapshot()` / `setParams()` for its own state
(`StrategyRuntimeSnapshot`). Details — §3.1 in `behavior.md`.

`LiveStrategyRunner.raiseHistoryLimit(count)` increases the retained price and open-interest history capacity without resetting existing history. The count must be a positive safe integer; a smaller count leaves the current capacity unchanged. Call it before processing additional bars when management needs a longer history.

## Behavior specification

Read [`behavior.md`](./behavior.md) for the canonical runtime semantics — fill priority, commission split, funding signs, sandbox limits, time invariants, nullability rules. **The contract is the types plus this document.**

## Examples

See [`examples/`](./examples/):
- [`sma-crossover.ts`](./examples/sma-crossover.ts) — minimal SMA crossover strategy.
- [`breakout-sl.ts`](./examples/breakout-sl.ts) — breakout with stop loss and `onOrderFill` event emission.

## Testing your strategy

```typescript
import { describe, it, expect } from "vitest";
import { MockTradingEnv } from "@solncebro/strategy-player-sdk/testing";
import strategy from "./my-strategy";

describe("my strategy", () => {
  it("opens long on golden cross", () => {
    const mock = new MockTradingEnv(strategy);
    mock.feedBars([
      /* ... synthetic bars + maValues ... */
    ]);

    expect(mock.getOpenPositionList()).toHaveLength(1);
    expect(mock.getOpenPositionList()[0].side).toBe("long");
  });
});
```

## Versioning

Текущий выпуск — `2.7.0`. Выпуски `2.x` добавляют необязательные методы и поля; несовместимые изменения требуют следующей основной версии и руководства по переходу. Первый выпуск ветки `2.x` — `2.1.0` (`2.0.0` не выпускалась); изменения и переход с `1.8.0` описаны в [`CHANGELOG.md`](./CHANGELOG.md).
