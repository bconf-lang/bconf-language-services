// Formats every document of the spec and its test suite, which have all of the syntax in them.

import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { format } from "@bconf/formatter";
import { EVERY_OPTION, checkFormat, isValid } from "./helpers.ts";

const SPEC = new URL("../../language-service/test/spec-v0.7.1/", import.meta.url);
const read = (file: string): string => readFileSync(new URL(file, SPEC), "utf8");

type Case = { input: string; setup?: { files?: Record<string, string> } };

const META_SCHEMA = read("meta-schema.bconf");

const documents = [
    META_SCHEMA,
    ...["spec.md", "builtins.md", "types.md", "type-structure.md"].flatMap((file) =>
        Array.from(read(file).matchAll(/^```bconf\n(.*?)^```$/gms), ([, example = ""]) => example),
    ),
    ...["builtins", "types"]
        .flatMap((folder) =>
            readdirSync(new URL(`tests/${folder}`, SPEC)).map((name) => `tests/${folder}/${name}`),
        )
        .flatMap((file) => JSON.parse(read(file)) as Case[])
        .flatMap(({ input, setup }) => Object.values(setup?.files ?? {}).concat(input)),
];

test("only leaves out documents that are not valid", () => {
    expect(documents.filter(isValid).length).toBeGreaterThan(350);
    for (const document of documents) {
        expect(format(document) !== undefined, document).toBe(isValid(document));
    }
});

describe.each(EVERY_OPTION)("%j", (options) => {
    test("keeps what every document means", () => {
        for (const document of documents.filter(isValid)) {
            checkFormat(document, options);
        }
    });
});

test("the meta-schema is written the way that it is by default", () => {
    expect(format(META_SCHEMA)).toBe(META_SCHEMA);
});
