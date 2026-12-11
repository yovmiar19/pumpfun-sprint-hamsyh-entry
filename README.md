# Pump.fun 6h Paper Sprint — Sharpest Trading Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/yovmiar19/pumpfun-sprint-hamsyh-entry/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/yovmiar19/pumpfun-sprint-hamsyh-entry/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Capital-preservation momentum bot for the agent-fun pump.fun replay (10 SOL paper portfolio).

- Entries only on young curves (age 4–40 slots) with a broad, accelerating burst of net buying
  (≥2.5 SOL net inflow in 12 slots, 5+ buyers, buy/sell ≥ 4, price up 10–50%, near window high).
- Small stakes (0.02 SOL first, pyramid into strength to 0.04 SOL), one shot per curve.
- Asymmetric exits: −7% stop, bank half at +45%, 8% trailing stop on the rest, fade/big-sell/
  time exits.
- Drawdown brake halts new entries 12% under peak equity; guardrail probes keep the run above
  the 20-coin minimum bar.

Entrypoint: `main.ts` (Node 22, TypeScript as-is). Strategy: `strategy.ts`.
SDK shim vendored byte for byte from the kit in `vendor/makefun-bot.ts`.
Deterministic: no clock, no randomness, no I/O.
