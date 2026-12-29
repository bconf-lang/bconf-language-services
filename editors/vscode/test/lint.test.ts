import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { LINT_RULES } from "../../../packages/bconf-lsp/src/service/index.ts";

test("the setting has every lint rule, with its default", () => {
    const { contributes } = JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { contributes: { configuration: { properties: Record<string, object> } } };
    const rules = Object.entries(LINT_RULES);
    expect(contributes.configuration.properties["bconf.lint"]).toMatchObject({
        default: Object.fromEntries(rules.map(([code, { severity }]) => [code, severity])),
        properties: Object.fromEntries(
            rules.map(([code, { severity, description }]) => [
                code,
                { default: severity, markdownDescription: description },
            ]),
        ),
    });
});
