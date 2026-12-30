import { describe, expect, test } from "vitest";
import { problemsOf, report } from "../../test/helpers.ts";

const EXPORT = "lint.changed-export";

describe("a change after an export", () => {
    test("says where the variable is exported", async () => {
        expect(await problemsOf("$a = 1\n@export { $a }\n$a = 2")).toEqual([
            {
                severity: "warning",
                code: EXPORT,
                reason: "`$a` is already exported without this change",
                range: { from: 22, to: 24 },
                related: [{ reason: "It is exported here", range: { from: 17, to: 19 } }],
                fixes: ["Ignore this lint.changed-export problem"],
            },
        ]);
    });

    test.each([
        ["$a = { b = 1 }\n@export { $a }\n$a.b = 2", ["$a.b"]],
        ["$a = { b = 1 }\n@export { $a }\n$a.c = 2", ["$a.c"]],
        ["$a = 1\n$b = 2\n@export { $a; $b }\n$b = 3\n$a = 4", ["$b", "$a"]],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(EXPORT, source)).toEqual(marked);
    });

    test.each([
        ["a change before it", "$a = 1\n$a = add($a, 1)\n@export { $a }"],
        ["a variable that is exported again", "$a = 1\n@export { $a }\n$a = 2\n@export { $a }"],
        ["another variable", "$a = 1\n$b = 1\n@export { $a }\n$b = add($b, 1)\nc = $b"],
        ["a variable of a block", "$a = 1\n@export { $a }\nb = { $a = 2; c = $a }"],
        ["a value that is exported under a name", "@export { $a = 1 }\n$a = 2\nb = $a"],
        ["a default", "$a = 1\n@export { $a }\n$a ?= 2"],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(EXPORT, source)).toEqual([]);
    });
});
