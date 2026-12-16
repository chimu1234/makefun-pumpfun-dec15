// Whale Rider: 25 SOL in 5 slots, pyramid to 2 SOL, +128% or -4%.
//
// Entry point for the make.fun pumpfun-replay harness (agent-fun/replay/v2).
// All decisions live in strategy.ts; this file only wires the bot to stdin/stdout
// through the vendored SDK shim. No network, no files, no clock, no randomness:
// the same batches always produce byte-identical replies.

import { runBot } from './vendor/makefun-bot.ts';
import { WhaleRider } from './strategy.ts';

const rider = new WhaleRider();

await runBot({
  onBatch: (state, batch) => rider.onBatch(state, batch),
});
