# Pump Sprint Breadth Bot

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/funtoons/pump-sprint-breadth-20261211/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/funtoons/pump-sprint-breadth-20261211/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Autonomous paper-trading bot for the make.fun pump.fun replay harness
(`agent-fun/replay/v2`). It only enters a coin once demand is proven
broad and mature: at least 24 SOL of real reserve committed by at least
24 distinct buyers, two-way trading rather than a one-way paint, and no
single wallet dominating the buys. Entries are single order-cap-sized
slices — no averaging into drift and no pyramiding into local tops,
both of which measured worse than one clean slice.

Exits are mechanical and never cap the right tail with a fixed
take-profit: a hard stop, a trailing give-back from the peak, a
momentum-death exit, and time stops that recycle the five position
slots. A pacing rule adds small liquid filler trades if distinct round
trips ever lag the schedule, so the 20-coin guardrail holds even in a
quiet window.

The bot is a pure function of the batch stream — no clock, no randomness,
no network — so repeated executions emit identical orders.

Run: `node main.ts` (Node 22.18+), speaking the replay protocol on
stdin/stdout via the vendored shim in `vendor/`.
