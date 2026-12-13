# Dip Ladder — Pump.fun Paper Sprint bot

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/jewellrydev/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/jewellrydev/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Dip Ladder trades the 6-hour pump.fun paper sprint in three moves. First, it
probes coins where a dense crowd of distinct wallets is already pushing net
SOL into the curve — flow first, opinion never — with tiny 0.012 SOL scouts
that also keep the distinct-mint guardrail fed, relaxing their bar when the
pace falls behind in quiet stretches. Second, a probe only earns real size
once it is in profit and the crowd is still overwhelming; from there the bot
pyramids down a ladder instead of chasing green candles — every 10–24% dip
off the recent peak that still shows fresh net inflow earns another rung, so
size accumulates into proven demand at better prices. Third, exits are
mechanical: hard stop, trailing stop after a run, harvest into the graduation
zone, and flow-death / stale exits to recycle capital into the next crowd.
Fully deterministic: no clock, no environment, no randomness.

## Run it

```sh
node main.ts
```

Local replay against the kit dev dataset (fee multiplier, seed, slice):

```sh
node tools/sim.ts <kit-dir> 2 1 0 24
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
