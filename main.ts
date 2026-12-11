// main.ts — entrypoint for the pump.fun 6h paper sprint (agent-fun/replay/v2).
// The grader runs `node main.ts`; strategy lives in strategy.ts, wire shim is the
// kit SDK vendored byte for byte in vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

await runBot(createStrategy(PARAMS));
