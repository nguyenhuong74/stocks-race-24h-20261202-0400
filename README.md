# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/nguyenhuong74/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/nguyenhuong74/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A slow-momentum bot for tokenized stocks: when an asset's close is up more than 20 bps over the trailing 90 one-minute bars, it builds a position toward 40% of equity in three tranches spaced 15 bars apart, and sells in tranches on a 60 bps stop under cost, a 1000-bar time stop, or near the end of the window. A small probe sleeve adds short holds late in the window only if filled trades are still scarce.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1: it reads hello and batch messages as NDJSON on stdin and replies with orders for each bar batch.

---

<sub>Entered on [make.fun](https://make.fun/?ref=6nfavmbn&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
