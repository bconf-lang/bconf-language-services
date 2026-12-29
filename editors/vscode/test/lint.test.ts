import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { LINT_RULES } from "../../../packages/bconf-lsp/src/service/index.ts";

test("the setting has every lint rule, with its default", () => {
    const { contributes } = JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { contributes: { configuration: { properties: Record<string, object> } } };
    const rules = Object.entries(LINT_RULES);
    const setting = contributes.configuration.properties["bconf.lint"] as {
        default: object;
        properties: object;
    };
    // VS Code adds what is listed here to the values of the user, which would hide `all`.
    expect(setting.default).toEqual({});
    expect(setting).toMatchObject({
        properties: Object.fromEntries(
            rules.map(([code, { severity, description }]) => [
                code,
                { default: severity, markdownDescription: description },
            ]),
        ),
    });
    expect(new Set(Object.keys(setting.properties))).toEqual(
        new Set(["all", ...Object.keys(LINT_RULES)]),
    );
});
