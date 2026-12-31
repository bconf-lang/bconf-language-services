import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { FORMAT_OPTIONS } from "../../../packages/language-service/src/formatter.ts";
import { LINT_LEVELS, LINT_RULES } from "../../../packages/linter/src/index.ts";

type Option = {
    default: unknown;
    values?: readonly unknown[];
    range?: { min: number; max: number };
};

/** What an option can be, as a JSON schema. */
function writeSchema({ default: standard, values, range }: Option): object {
    if (typeof standard === "boolean") {
        return { type: "boolean" };
    }
    const number = range && { type: "integer", minimum: range.min, maximum: range.max };
    const text = values && { type: "string", enum: values };
    return number && text ? { anyOf: [number, text] } : { ...number, ...text };
}

/** `vitest run -u` writes them, so that a rule or an option only has to be described in one place. */
test("the settings have every lint rule and format option, with its default", async () => {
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
                enum: LINT_LEVELS,
                markdownDescription:
                    "What to report the problems of every rule as that is not listed here. `off` turns all of them off.",
            },
            ...Object.fromEntries(
                rules.map(([code, { severity, description }]) => [
                    code,
                    {
                        type: "string",
                        enum: LINT_LEVELS,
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
    // VS Code tells the server how to indent, from its own settings.
    const { indent: _, ...options } = FORMAT_OPTIONS;
    properties["bconf.format"] = {
        type: "object",
        scope: "window",
        additionalProperties: false,
        properties: Object.fromEntries(
            Object.entries(options).map(([name, option]) => [
                name,
                {
                    ...writeSchema(option),
                    default: option.default,
                    markdownDescription: option.description,
                },
            ]),
        ),
        default: {},
        markdownDescription:
            "How to format documents. An option that is not listed has its default. The indentation comes from `#editor.tabSize#` and `#editor.insertSpaces#`.",
    };
    await expect(`${JSON.stringify(manifest, null, 4)}\n`).toMatchFileSnapshot(file);
});
