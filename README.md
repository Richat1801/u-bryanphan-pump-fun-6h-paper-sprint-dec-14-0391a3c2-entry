# Fresh-Momentum Scalper — Pump.fun 6H Paper Sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Richat1801/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Richat1801/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper money, at most 5 open positions,
orders capped at 1% of a curve's real SOL reserve, ranked by net PnL after
fees. Paper money only — no real funds are traded.

## Strategy

Broad momentum entries lose after the ~1.25%-per-side curve fees, so this
bot is narrow and fast. It enters only a coin first seen within the last
~1500 slots (~10 minutes) whose price is already up at least 10% over the
last ~150 slots (~60 seconds), with at least 80% of that window's volume on
the buy side, at least 5 distinct buyers, and a real SOL reserve between
2 and 45 SOL. One entry per mint, sized at min(0.35 SOL, 0.9% of real
reserve) so orders stay under the size cap and above the 0.01 SOL
round-trip minimum.

Exits are quick because the edge decays in minutes: a -12% stop, a +80%
take-profit, a 12% trailing stop once the position is up 10%, and a hard
375-slot (~2.5 minute) time exit.

Guardrail insurance: the minimum bar needs round trips on at least 20
coins. If late in the run fewer than 24 mints have been entered, the entry
filters loosen and size drops to 0.05 SOL, trading a little expected value
for qualifying breadth.

Parameters were chosen with a local bonding-curve simulator over the kit's
frozen dev window (24 h sampled replay), iterating from a losing broad
momentum baseline (-1.18 SOL over 120 trades) through shorter lookbacks,
tighter stops and buy-ratio filters to the shipped configuration
(+0.96 SOL over 110 trades in simulation, 38% win rate, ~1.5% max
drawdown, still positive at double fees). Simulation is an approximation
of the harness, not a forecast.

## Run

Node 22.18 or later, no dependencies to install:

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout: it reads `hello`,
`batch` and `done` JSON lines and replies to each batch with its orders.
`vendor/makefun-bot.ts` is the kit's unmodified SDK shim; all strategy
logic is in `main.ts`. The bot is deterministic — no clock, no randomness,
no environment or network access.

## License

MIT — see [LICENSE](LICENSE).
