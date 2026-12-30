/* oxlint-disable no-await-in-loop -- every version of an example depends on the one before */
import { readFileSync } from "node:fs";
import { BconfError, type DirectiveDefinition, type ModifierFn } from "bconfjs/core";
import { Parser } from "bconfjs/tooling";
import { describe, expect, test } from "vitest";
import { compare, evaluate, type Actual } from "./compare.ts";
import { Workspace, type Analysis } from "@bconf/language-service";
import { applyEdits, findRenameEdits } from "@bconf/language-service/editor";
import { APP, analyze, createHost, listProblems, show } from "./helpers.ts";

type Example = { name: string; source: string; files: Record<string, string> };

/** The functions that examples expect the application to have. */
const modifiers: Record<string, ModifierFn> = {
    date: () => "2025-10-09",
    getNumActiveConnections: () => 3,
    getHost: (args) => args.length,
    getPorts: () => [8000, 8001],
    secret: () => "secret",
};
const doNothing = (): undefined => undefined;
const directives: Record<string, DirectiveDefinition> = {
    exec: () => "/srv",
    retry: () => ({ limit: 3 }),
    ...Object.fromEntries(
        ["emit", "directive", "deny", "run", "fetch", "allow"].map((name) => [name, doNothing]),
    ),
};
const env = { APP_ENV: "test", PORT: "3000" };

/** Reads every example, with the files that it has other than the first one. */
function readExamples(file: string): Example[] {
    const text = readFileSync(new URL(`spec-v0.7.1/${file}`, import.meta.url), "utf8");
    return [...text.matchAll(/^```bconf\n(.*?)^```$/gms)].map(({ 1: example = "", index }) => {
        const line = text.slice(0, index).split("\n").length;
        // Examples with more than one file have a header before each of them, and import from the
        // last one.
        const parts = example.split(/^\/\/ --- (\S+).*\n/m);
        const files: Record<string, string> = {};
        for (let part = 1; part < parts.length; part += 2) {
            files[(parts[part] ?? "").replace(/^\//, "")] = parts[part + 1] ?? "";
        }
        return {
            name: `${file}:${line}`,
            source: parts.length > 1 ? (parts.at(-1) ?? "") : example,
            files,
        };
    });
}

/** Removes the statement at the top level that an error is in, or the line if there is none. */
function removeStatement(source: string, { loc }: BconfError): string {
    const offset = loc?.offset ?? 0;
    const { document } = new Parser(source, { recover: true, endPositions: true }).parse();
    const statement = document.body.find(
        ({ start, end = start }) => start <= offset && offset < end,
    );
    const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
    const lineEnd = source.indexOf("\n", offset);
    const from = statement?.start ?? lineStart;
    const to = statement?.end ?? (lineEnd === -1 ? source.length : lineEnd);
    return source.slice(0, from) + source.slice(to);
}

const EXAMPLES = ["spec.md", "builtins.md", "types.md", "type-structure.md"].flatMap(readExamples);

describe("the examples of the spec", () => {
    test("are all found", () => {
        expect(EXAMPLES).toHaveLength(100);
    });

    const totals = { known: 0, unknown: 0 };
    const unreported: string[] = [];

    test.each(EXAMPLES)("$name", async ({ source: example, files }) => {
        let source = example;
        let actual: Actual | BconfError;
        // Most examples also show what is not valid, so those statements are removed one by one.
        while (
            (actual = await evaluate(source, files, { env, modifiers, directives })) instanceof
            BconfError
        ) {
            const problems = listProblems(await analyze(source, files));
            if (!problems.some((problem) => problem.startsWith("error "))) {
                unreported.push(actual.message);
            }
            const shorter = removeStatement(source, actual);
            expect(shorter.length, actual.message).toBeLessThan(source.length);
            source = shorter;
        }

        const analysis = await analyze(source, files);
        expect(listProblems(analysis).filter((problem) => problem.startsWith("error "))).toEqual(
            [],
        );
        const { wrong, known, unknown } = compare(analysis, actual);
        expect(wrong).toEqual([]);
        totals.known += known;
        totals.unknown += unknown;
    });

    // Without claims there would be nothing to compare. What is not known are the results of functions
    // and variables of the environment.
    test("are mostly known", () => {
        expect(totals.known).toBeGreaterThan(totals.unknown * 10);
    });

    test("have no mistake that is not reported, unless it depends on the application", () => {
        expect(unreported).toEqual([
            expect.stringContaining("Directive `@retry` must produce no result as a statement"),
            expect.stringContaining("Environment variable `INVALID_NAME` is not set"),
        ]);
    });
});

const writeInteger = (_: string, value: unknown): unknown =>
    typeof value === "bigint" ? String(value) : value;

/** What a file evaluates to, with another name for one of its variables. */
function showKeys({ root }: Analysis, from: string, to: string): string {
    const entries = root.keys().map((name) => [name, show(root.get({ type: "key", name }).value)]);
    return JSON.stringify(entries, writeInteger).replaceAll(`"${from}"`, `"${to}"`);
}

test("renaming a variable of an example does not change what it means", async () => {
    let count = 0;
    for (const { source, files } of ["spec.md", "builtins.md", "types.md"].flatMap(readExamples)) {
        const workspace = new Workspace({
            ...createHost(files),
            list: (): string[] => Object.keys(files).map((name) => `file:///${name}`),
        });
        workspace.open(APP, source);
        const before = (await workspace.analyze(APP))!;
        for (const { segment, range, definitions } of before.occurrences) {
            if (segment.type !== "variable" || definitions.length === 0) {
                continue;
            }
            const result = await findRenameEdits(workspace, APP, range.from, "$renamed");
            if (result.status === "refused") {
                throw new Error(`${result.reason}\n${source}`);
            }
            const edits = result.files.find(({ file }) => file === APP)?.edits ?? [];
            const after = await analyze(applyEdits(source, edits), {
                ...files,
                ...Object.fromEntries(
                    result.files.map((changed) => [
                        changed.file.slice("file:///".length),
                        applyEdits(changed.source, changed.edits),
                    ]),
                ),
            });
            const actual = showKeys(after, "$renamed", segment.name);
            expect(actual, source).toBe(showKeys(before, "$renamed", segment.name));
            expect(
                after.problems.map(({ code }) => code),
                source,
            ).toEqual(before.problems.map(({ code }) => code));
            count += 1;
        }
    }
    expect(count).toBeGreaterThan(200);
});
