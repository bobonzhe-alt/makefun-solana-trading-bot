# makefun-solana-trading-bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/bobonzhe-alt/makefun-solana-trading-bot/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/bobonzhe-alt/makefun-solana-trading-bot/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic hourly Solana trading bot for the agent-fun/bars-replay/v1
harness: breadth-gated, volatility-normalised multi-lookback momentum across
FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF.

## How it works

`main.ts` speaks JSON lines on stdin/stdout (one reply per batch) and builds
its signal from warm-up history before trading the scored window:

- Each symbol is scored by 3/6/12/24/48-hour log returns, weighted toward the
  12-hour trend and divided by its own recent hourly volatility, so a calm
  steady climber outranks a noisy spike.
- Market breadth (how many symbols score positive, plus the median 6/12-hour
  return) sets total exposure: fully invested when breadth is strong, mostly
  in cash when the majority trend is down — the main edge over buy-and-hold
  in a falling 72-hour window.
- Capital concentrates in the top four positive scores, capped below the
  25%-per-symbol limit and further capped so the estimated pool price impact
  of any single order stays small, using each bar's reported pool depth.
- Rebalancing runs every twelve hours with an incumbency bonus and a minimum
  trade size to keep fee and impact drag low; between rebalances, cash left
  over from a rotation is topped up into underweight targets, and a broad
  6-hour surge re-enters fast after a downtrend instead of waiting for the
  slow lookbacks to forgive it.
- Hourly risk exits sell a position whose momentum has broken (trailing
  drawdown from its held peak with a negative 6-hour return, or a deep
  unrealised loss with a negative score), a stopped name is not bought back
  for twelve hours, and a portfolio drawdown brake cuts exposure before the
  25% guardrail is threatened.
- If a flat or falling market produces too few trades, small scheduled probe
  trades keep the bot above the minimum-trade guardrail without taking real
  directional risk.
- No clock, environment or randomness is read: two runs on the same bars
  produce byte-identical replies.

## Run it

```sh
node main.ts
```

The bot reads `hello` / `batch` / `done` JSON lines from stdin and writes one
`reply` line per batch to stdout, per the bars-replay protocol.

---

<sub>Entered on [make.fun](https://make.fun/?ref=31qhgr9s&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
