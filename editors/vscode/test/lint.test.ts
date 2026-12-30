import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { LINT_RULES } from "../../../packages/language-service/src/index.ts";

const LEVELS = ["off", "hint", "info", "warning", "error"];

/** `vitest run -u` writes it, so that a rule only has to be described in one place. */
test("the setting has every lint rule, with its default", async () => {
    const file = "../package.json";
    const manifest = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")) as {
        contributes: { configuration: { properties: Record<string, object> } };
    };
    const { properties } = manifest.contributes.configuration;
    const rules = Object.entries(LINT_RULES).toSorted(([a], [b]) => (a < b ? -1 : 1));
    properties["bconf.lint"] = {
        type: "object",
        scope: "window",
        additionalProperties: false,
        properties: {
            all: {
                type: "string",
                enum: LEVELS,
                markdownDescription:
                    "What to report the problems of every rule as that is not listed here. `off` turns all of them off.",
            },
            ...Object.fromEntries(
                rules.map(([code, { severity, description }]) => [
                    code,
                    {
                        type: "string",
                        enum: LEVELS,
                        default: severity,
                        markdownDescription: description,
                    },
                ]),
            ),
        },
        // VS Code adds what is listed here to the values of the user, which would hide `all`.
        default: {},
        markdownDescription:
            "What to report the problems of each lint rule as, or `off` to not look for them. A rule that is not listed has its default, or the level of `all`.",
    };
    await expect(`${JSON.stringify(manifest, null, 4)}\n`).toMatchFileSnapshot(file);
});
