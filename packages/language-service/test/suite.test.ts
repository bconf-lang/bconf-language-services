import { readFileSync, readdirSync } from "node:fs";
import { BconfError } from "bconfjs/core";
import { describe, expect, test } from "vitest";
import type { TypeInfo, Value } from "@bconf/language-service";
import { compare, evaluate } from "./compare.ts";
import { analyze, listProblems } from "./helpers.ts";

/** A case of the test suite in the bconf repository, whose README describes the format. */
type Case = {
    name: string;
    input: string;
    expected: { error?: string };
    setup?: { checkSchemas?: boolean; files?: Record<string, string> };
};

const SUITE = new URL("spec-v0.7.1/tests/", import.meta.url);

const FILES = ["types", "builtins"].flatMap((folder) =>
    readdirSync(new URL(folder, SUITE)).map((name) => `${folder}/${name}`),
);

/** The application has to provide what is declared, which only an evaluation can tell. */
const NOT_REPORTED = new Set([
    "Declaring a directive does not create it",
    "Declaring a modifier does not create it",
]);

/** Says what is wrong with the only type of a union that a block is meant for. */
const REPORTED_DIFFERENTLY: Record<string, string> = {
    "A nested value that does not match a union with `self`":
        "Expected a value that matches one of the types at `node.next.next` but found int (1)",
    "A block with keys from two branches of a union":
        "Expected a value at `address.port` but found nothing",
};

/** Every type in the variables and keys of a value. */
function typesIn(value: Value): TypeInfo[] {
    if (value.kind === "array") {
        return Array.from({ length: value.length ?? 0 }, (_, index) => value.get(index)).flatMap(
            (entry) => typesIn(entry.value),
        );
    }
    if (value.kind !== "block") {
        return [];
    }
    return value.type === undefined
        ? [
              ...value.keys().map((name) => value.get({ type: "key", name })),
              ...value.variables().map((name) => value.get({ type: "variable", name })),
          ].flatMap((entry) => typesIn(entry.value))
        : [value.type];
}

/** The parts of a type that are written, which are the ones that are not only for people. */
function withoutNotes(data: unknown): unknown {
    if (Array.isArray(data)) {
        return data.map(withoutNotes);
    }
    return data instanceof Map
        ? Object.fromEntries(
              Array.from(data)
                  .filter(([name, value]) => name !== "desc" && !(name === "deprecated" && value))
                  .map(([name, value]) => [name, withoutNotes(value)]),
          )
        : data;
}

test("types are written so that they can be read again", async () => {
    const cases = FILES.flatMap(
        (file) => JSON.parse(readFileSync(new URL(file, SUITE), "utf8")) as Case[],
    );
    const found = await Promise.all(
        cases.map(async ({ input, setup }) => typesIn((await analyze(input, setup?.files)).root)),
    );
    const types = found.flat().filter((type) => type.isComplete && !String(type).includes("..."));
    expect(types.length).toBeGreaterThan(100);
    const read = await Promise.all(
        types.map(async (type) => {
            const { problems, root } = await analyze(`a = @type ${String(type)}`);
            return [problems.map(({ reason }) => reason), typesIn(root)[0]?.data];
        }),
    );
    expect(read.map(([problems, data]) => [problems, withoutNotes(data)])).toEqual(
        types.map(({ data }) => [[], withoutNotes(data)]),
    );
});

describe.each(FILES)("%s", (file) => {
    const cases = JSON.parse(readFileSync(new URL(file, SUITE), "utf8")) as Case[];

    test.each(cases)("$name", async ({ name, input, expected, setup = {} }) => {
        const { checkSchemas, files = {} } = setup;
        const analysis = await analyze(input, files);
        const reasons = analysis.problems
            .filter(({ code }) => !code.startsWith("lint."))
            .map(({ reason }) => reason);
        const actual = await evaluate(input, files);
        if (NOT_REPORTED.has(name)) {
            expect(actual).toBeInstanceOf(BconfError);
            expect(reasons).toEqual([]);
        } else if (actual instanceof BconfError) {
            // The service and `evaluate` always check schemas.
            expect(expected.error !== undefined || checkSchemas !== true).toBe(true);
            const reason = REPORTED_DIFFERENTLY[name] ?? actual.reason;
            // The service can also say what was probably meant.
            expect(reasons.map((text) => text.slice(0, reason.length))).toContain(reason);
        } else {
            expect(listProblems(analysis).filter((text) => text.startsWith("error"))).toEqual([]);
            const { wrong, unknown } = compare(analysis, actual);
            expect({ wrong, unknown }).toEqual({ wrong: [], unknown: 0 });
        }
    });
});
