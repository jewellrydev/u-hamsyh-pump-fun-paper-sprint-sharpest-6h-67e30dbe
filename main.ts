// Dip Ladder: crowd-scout + dip-pyramid pump.fun replay bot.
// The grader runs `node main.ts`; strategy lives in strategy.ts and the
// wire shim is the kit SDK vendored unchanged in vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
