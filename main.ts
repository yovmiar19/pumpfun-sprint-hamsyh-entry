// main.ts — entrypoint for the pump.fun 6h paper sprint (agent-fun/replay/v2).
// The grader runs `node main.ts`; strategy lives in strategy.ts, wire shim is the
// kit SDK vendored byte for byte in vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS, type Params } from './strategy.ts';

// Fail fast on a mis-tuned parameter set instead of trading on it: the exit
// ladder must be ordered, sizes positive, and the drawdown brake must resume
// strictly inside its trigger band (otherwise it would latch on forever).
function assertParams(p: Params): void {
  const bad: string[] = [];
  if (!(p.stopLoss > 0 && p.stopLoss < p.tp1 && p.tp1 < p.tp2)) bad.push('exit ladder');
  if (!(p.firstSol > 0 && p.addSol > 0 && p.maxStakeSol >= p.firstSol)) bad.push('stake sizes');
  if (!(p.brakeResume > 0 && p.brakeResume < p.brakeDd)) bad.push('brake band');
  if (!(p.minAge >= 0 && p.minAge < p.maxAge)) bad.push('age window');
  if (bad.length > 0) throw new Error(`invalid PARAMS: ${bad.join(', ')}`);
}

assertParams(PARAMS);
// Hand the strategy a frozen copy: the shared PARAMS object stays pristine
// for the whole replay, so no code path can drift the tuning mid-run.
const strategy = createStrategy(Object.freeze({ ...PARAMS }));
await runBot(strategy);
