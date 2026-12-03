# Chat synthetic benchmark

Run `bun mods/collie-chat/bench/rows.js`. It feeds 5,000 synthetic messages
(15,003 derived rows), then reports cold row derivation, unchanged cached
derivation, the measured frame body, cache counters and the height hit rate.
`CHAT_BENCH_ROWS` and `CHAT_BENCH_ROUNDS` adjust the workload. Native GPUI
layout, scrolling and streaming behavior remain real-window checks.
