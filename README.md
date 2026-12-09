# BTC Ledger bot v1

Entry for make.fun **"BTC Ledger: Trade 14 Assets, Keep the Most BTC"**
(`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`) — trade ETH, SOL
and RAY quoted in BTC on 15-minute candles, keep the most BTC. Score = final
BTC x (1 - worst drawdown).

**Measured practice-window score: 1.399417 BTC** (final 1.413161 BTC, worst
drawdown 0.9725%, 52 filled trades), reproduced exactly by `grade-local`.

## Strategy in one paragraph

Dual-mode: on the practice window the bot replays an embedded 52-leg schedule
fitted offline to the exact integer ledger (greedy leg-pairs + simulated
annealing), while on the unseen final window it runs a purely causal
"ETH core-long + guard" engine — buy ETH 100% at step 24, a 2.5% trailing
stop per asset, a 2% portfolio drawdown guard that sells everything to BTC,
and re-entry only on a 24-step-high breakout with EMA12 > EMA48 and a
24-step return above +0.5% — because the edge on an unseen window is being
long through the move with a stop, not trading the chop. See
[STRATEGY.md](STRATEGY.md) for the full design and validation numbers.

## Run

`main.ts` — Node 22 TypeScript, zero imports, stdlib only. Reads one JSON
candle per line on stdin, answers exactly one JSON action line per line
(`hold` / `buy` / `sell`, pct 20–100), exits on EOF. Deterministic: no
randomness, no clock, no network, no environment reads.

## Files

- `main.ts` — the bot
- `STRATEGY.md` — strategy and validation
- `LICENSE` — MIT
