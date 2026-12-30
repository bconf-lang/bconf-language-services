// How long the linter takes for an ordinary document, which it checks each time that somebody types.
// Compare the numbers before and after a change, on the same machine.

import { test } from "vitest";
import { LINT_RULES, lint } from "@bconf/linter";
import { CONFIG, analyze } from "../../language-service/test/helpers.ts";

test(`a document with ${CONFIG.split("\n").length} lines`, async ({ bench }) => {
    // An analysis keeps what was asked for, so a new one is needed for each run.
    const analyses = await Promise.all(Array.from({ length: 200 }, () => analyze(CONFIG)));
    let next = 0;
    await bench.compare(
        ...Object.entries({ "every rule": { check: lint }, ...LINT_RULES }).map(([name, rule]) =>
            bench(name, () => {
                rule.check(analyses[(next += 1) % analyses.length]!);
            }),
        ),
    );
});
