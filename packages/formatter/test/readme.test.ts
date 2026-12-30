import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { FORMAT_OPTIONS } from "@bconf/formatter";

const HEAD = ["Option", "Default", "Other values", "What it does"];

function code(value: unknown): string {
    return `\`${JSON.stringify(value)}\``;
}

/** `vitest run -u` writes it, so that an option only has to be described in one place. */
test("the README has every option", async () => {
    const file = "../README.md";
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    const rows = Object.entries(FORMAT_OPTIONS).map(([name, option]) => {
        const { default: standard, values = [], range, description } = option;
        const others = typeof standard === "boolean" ? [!standard] : values;
        return [
            `\`${name}\``,
            code(standard),
            [
                ...(range === undefined ? [] : [`${range.min} to ${range.max}`]),
                ...others.filter((value) => value !== standard).map(code),
            ].join(", "),
            description.replaceAll("|", "\\|"),
        ];
    });
    const widths = HEAD.map((_, column) =>
        Math.max(...[HEAD, ...rows].map((row) => row[column]!.length)),
    );
    const table = [HEAD, widths.map((width) => "-".repeat(width)), ...rows].map(
        (row) => `| ${row.map((cell, column) => cell.padEnd(widths[column]!)).join(" | ")} |`,
    );
    const known = /^\| Option .*\n(?:\|.*\n)*/m;
    expect(text).toMatch(known);
    const updated = text.replace(known, () => `${table.join("\n")}\n`);
    await expect(updated).toMatchFileSnapshot(file);
});
