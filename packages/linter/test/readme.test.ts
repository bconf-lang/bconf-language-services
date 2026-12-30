import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { LINT_RULES } from "@bconf/linter";

const HEAD = ["Rule", "Reported as", "What it reports"];

/** `vitest run -u` writes it, so that a rule only has to be described in one place. */
test.each(["packages/linter", "editors/vscode"])(
    "the README of %s has every lint rule",
    async (folder) => {
        const file = `../../../${folder}/README.md`;
        const text = readFileSync(new URL(file, import.meta.url), "utf8");
        const rows = Object.entries(LINT_RULES).map(([code, { severity, description }]) => [
            `\`${code}\``,
            `\`${severity}\``,
            description.replaceAll("|", "\\|"),
        ]);
        const widths = HEAD.map((_, column) =>
            Math.max(...[HEAD, ...rows].map((row) => row[column]!.length)),
        );
        const table = [HEAD, widths.map((width) => "-".repeat(width)), ...rows].map(
            (row) => `| ${row.map((cell, column) => cell.padEnd(widths[column]!)).join(" | ")} |`,
        );
        const known = /^\| Rule .*\n(?:\|.*\n)*/m;
        expect(text).toMatch(known);
        const updated = text.replace(known, () => `${table.join("\n")}\n`);
        await expect(updated).toMatchFileSnapshot(file);
    },
);
