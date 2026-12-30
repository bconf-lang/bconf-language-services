// How long the linter takes for an ordinary document, which it checks each time that somebody types.
// Compare the numbers before and after a change, on the same machine.

import { test } from "vitest";
import { LINT_RULES, lint } from "@bconf/linter";
import { CONFIG, analyze } from "../../language-service/test/helpers.ts";

/** Most rules are too fast to measure one run of them. */
const RUNS = 20;

test(`${RUNS} times a document with ${CONFIG.split("\n").length} lines`, async ({ bench }) => {
    // Each analysis keeps what was asked for, as it does while a document does not change.
    const analyses = await Promise.all(Array.from({ length: RUNS }, () => analyze(CONFIG)));
    await bench.compare(
        ...Object.entries({ "every rule": { check: lint }, ...LINT_RULES }).map(([name, rule]) =>
            bench(name, () => {
                analyses.forEach((analysis) => rule.check(analysis));
            }),
        ),
        { time: 300, warmupTime: 50 },
    );
});
