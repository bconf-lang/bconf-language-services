// Formats every document of the spec, and random ones with white space, comments and separators in every
// place that can have them, because they can be combined in more ways than anyone would write a test for.

import { readFileSync, readdirSync } from "node:fs";
import { Lexer, Parser } from "bconfjs/tooling";
import { describe, expect, test } from "vitest";
import {
    Formatter,
    format,
    type FormatEditKind,
    type FormatOptions,
} from "@bconf/language-service/formatter";
import { FORMAT_OPTIONS, type FormatOption } from "../src/format-options.ts";

/** What a document is, without where it is. Fails if it is not valid. */
function parse(source: string): string {
    const { document } = new Parser(source).parse();
    return JSON.stringify(document.body, (key, value: unknown) =>
        key === "start" ? undefined : typeof value === "bigint" ? `${value}n` : value,
    );
}

function comments(source: string): string[] {
    return new Lexer(source)
        .tokenize()
        .tokens.filter(({ type }) => type === "Comment")
        .map(({ literal }) => literal.trimEnd());
}

function isValid(source: string): boolean {
    try {
        parse(source);
        return true;
    } catch {
        return false;
    }
}

const KINDS: readonly FormatEditKind[] = ["punctuation", "line-breaks", "indentation", "spacing"];

/** Checks everything that is true for each valid document, whatever the options are. */
function checkFormat(source: string, options: FormatOptions): void {
    const about = `${JSON.stringify(source)} with ${JSON.stringify(options)}`;
    const formatter = new Formatter(options);
    const formatted = formatter.findEdits(source);
    if (formatted.status === "error") {
        throw new Error(`${formatted.problems[0]?.reason} in ${about}`);
    }
    const { edits } = formatted;
    const result = formatter.applyEdits(source, edits);
    const expected = parse(source);
    const read = (text: string): string => {
        try {
            return parse(text);
        } catch (error) {
            return `${String(error)} in ${JSON.stringify(text)}`;
        }
    };
    expect(read(result), about).toBe(expected);
    expect(comments(result), about).toEqual(comments(source));
    expect(format(result, options), about).toEqual({ status: "success", text: result });

    let end = 0;
    for (const { range, text } of edits) {
        expect(range.from, about).toBeGreaterThanOrEqual(end);
        end = range.to;
        // Each of them leaves the document as it is by itself, which formatting some lines needs. Doing
        // this for all of a long document would take too long.
        if (source.length < 2000) {
            const single = source.slice(0, range.from) + text + source.slice(range.to);
            expect(read(single), about).toBe(expected);
        }
    }
    // A tool can also leave some of them out, such as a kind that it does by itself.
    for (const skipped of source.length < 2000 ? KINDS : []) {
        const others = edits.filter(({ kind }) => kind !== skipped);
        expect(read(formatter.applyEdits(source, others)), about).toBe(expected);
    }
}

const EVERY_OPTION: readonly FormatOptions[] = [
    {},
    { splitStatements: "multiline", splitArrayItems: "multiline", leadingPipes: "multiline" },
    { splitArguments: "multiline", splitBranches: "multiline", alignComments: "always" },
    {
        useTabs: true,
        splitStatements: "always",
        splitArrayItems: "always",
        splitArguments: "always",
        splitBranches: "always",
        semicolons: "always",
        leadingPipes: "multiline",
    },
    {
        indentWidth: 2,
        maxConsecutiveBlankLines: 0,
        splitStatements: "always",
        splitArrayItems: "always",
        splitArguments: "always",
        splitBranches: "always",
        semicolons: "preserve",
        trailingCommas: "preserve",
        commentSpacing: 2,
        alignComments: "always",
    },
    {
        semicolons: "always",
        trailingCommas: "never",
        leadingPipes: "never",
        blockSpacing: false,
        arraySpacing: true,
        alignComments: "never",
    },
    { semicolons: "preserve", trailingCommas: "preserve", maxConsecutiveBlankLines: 3 },
];

const SPEC = new URL("spec-v0.7.1/", import.meta.url);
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
        expect(format(document).status === "success", document).toBe(isValid(document));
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
    expect(format(META_SCHEMA)).toEqual({ status: "success", text: META_SCHEMA });
});

const COUNT = 1500;

/** Writes the same documents every time. */
class Writer {
    #state = 1;
    #newline = "\n";

    next(count: number): number {
        this.#state = Math.trunc((this.#state * 48_271) % 2_147_483_647);
        return this.#state % count;
    }

    pick<T>(items: readonly T[]): T {
        return items[this.next(items.length)] as T;
    }

    document(): string {
        this.#newline = this.pick(["\n", "\n", "\r\n"]);
        return this.pick(["", "", "\ufeff"]) + this.#statements(3);
    }

    options(): FormatOptions {
        return Object.fromEntries(
            Object.entries(FORMAT_OPTIONS).map(([name, option]) => [
                name,
                option.type === "boolean"
                    ? this.pick([true, false])
                    : option.type === "integer"
                      ? this.pick([option.min, 2, 3])
                      : this.pick(option.choices.map(({ value }: { value: string }) => value)),
            ]),
        );
    }

    #space(): string {
        return this.pick(["", "", " ", "  ", "\t"]);
    }

    /** White space where there has to be some. */
    #gap(): string {
        return this.pick([" ", " ", "  ", "\t", " \t"]);
    }

    #break(): string {
        const comment = this.pick(["", "", "// c", "//", "// \u{1F600} { [ ( \" ' ;  "]);
        return (comment === "" ? "" : this.#gap()) + comment + this.#newline;
    }

    /** What can be between any two parts in brackets. */
    #trivia(): string {
        const breaks = this.pick([0, 0, 0, 1, 1, 2, 4]);
        return `${this.#list(breaks, () => this.#space() + this.#break()).join("")}${this.#space()}`;
    }

    #list(count: number, write: () => string): string[] {
        return Array.from({ length: count }, write);
    }

    #separator(): string {
        const separator = this.#list(1 + this.next(3), () =>
            this.pick([";", ";", this.#break(), this.#break()]),
        );
        return separator.map((text) => this.#space() + text).join("") + this.#trivia();
    }

    #statements(depth: number): string {
        const statements = this.#list(this.next(4), () => this.#statement(depth));
        const start = this.pick(["", "", ";", ";;"]);
        const end = this.pick(["", "", this.#separator()]);
        return (
            this.#trivia() +
            start +
            this.#trivia() +
            statements
                .map((text, index) => (index === 0 ? "" : this.#separator()) + text)
                .join("") +
            end +
            this.#trivia()
        );
    }

    #statement(depth: number): string {
        const operator = `${this.#space()}${this.pick(["=", "=", "?="])}${this.#space()}`;
        return this.pick([
            (): string => this.#path(depth) + operator + this.#value(depth),
            (): string => this.#path(depth) + operator + this.#value(depth),
            (): string => this.#path(depth),
            (): string => this.#directive(depth),
            (): string => `...${this.#dynamic(depth)}`,
        ])();
    }

    #path(depth: number): string {
        const start = this.pick([
            "a",
            "$a",
            '"a b"',
            "'c'",
            "true",
            "12",
            `"\${${this.#trivia()}$a}"`,
        ]);
        const rest = this.#list(this.next(3), () =>
            this.pick([
                ".b",
                ".$c",
                '."d e"',
                ".1",
                `[${this.#trivia()}${this.pick(["0", "-1"])}${this.#trivia()}]`,
            ]),
        );
        return start + (depth > 0 ? rest.join("") : "");
    }

    #dynamic(depth: number): string {
        const inner = depth - 1;
        return depth <= 0
            ? "$v"
            : this.pick([
                  (): string => this.pick(["$v", "$v.a", "$v[0].$b", "$v[ 1 ]"]),
                  (): string => `f(${this.#items(inner)})`,
                  (): string => this.#directive(inner),
                  (): string => this.#resolver(inner),
                  (): string => `{${this.#statements(inner)}}`,
                  (): string => `[${this.#items(inner)}]`,
              ])();
    }

    #directive(depth: number): string {
        const args = this.#list(this.next(4), () =>
            this.pick([
                (): string =>
                    this.pick(["int", ":", "--a=b", "https://a.b/c", "1.10", "a>", "x.", "/"]),
                (): string => this.#dynamic(depth),
                (): string => this.#string(depth),
            ])(),
        );
        return `@d${args.map((text) => this.#gap() + text).join("")}`;
    }

    #resolver(depth: number): string {
        const branches = this.#list(1 + this.next(3), () => {
            const condition = this.pick(["$p", "f(1)", "true", "($p)", "@d a", "@d"]);
            const arrow = this.pick(["", `${condition}${this.#trivia()}=>${this.#trivia()}`]);
            return this.#trivia() + arrow + this.#value(depth) + this.#trivia();
        });
        const pipe = this.pick(["", "", "|"]);
        return `(${this.#trivia()}${pipe}${branches.join("|")})`;
    }

    #items(depth: number): string {
        const items = this.#list(this.next(4), () => {
            const item = this.pick([this.#value(depth), this.#value(depth), "...$v"]);
            return this.#trivia() + item + this.#trivia();
        });
        const comma = items.length > 0 ? this.pick(["", "", ","]) : "";
        return items.join(",") + comma + this.#trivia();
    }

    #string(depth: number): string {
        const embedded = `\${${this.#trivia()}${depth > 0 ? this.#dynamicInText() : "$v"}${this.#trivia()}}`;
        return this.pick([
            '"a // b"',
            "'{ ( ['",
            '"\\"}"',
            `"x${embedded}y"`,
            `"""\n  a\n\n      ${embedded}\n """`,
            `'''\n   it's  \n '''`,
        ]);
    }

    #dynamicInText(): string {
        return this.pick(["$v", `f({ a="}" ; b = "\${$v}" })`, `( $p=>1|"'" )`]);
    }

    #value(depth: number): string {
        return this.pick([
            (): string => this.pick(["1", "-1.5e3", "true", "null", "+2"]),
            (): string => this.#string(depth),
            (): string => this.#dynamic(depth),
            (): string => this.#dynamic(depth),
        ])();
    }
}

test(`formats ${COUNT} documents`, { timeout: 600_000 }, () => {
    const writer = new Writer();
    let valid = 0;
    for (let index = 0; index < COUNT; index += 1) {
        const document = writer.document();
        const options = writer.options();
        // Some of what it writes means nothing, such as a string as a condition.
        if (isValid(document)) {
            valid += 1;
            checkFormat(document, options);
        }
    }
    expect(valid / COUNT).toBeGreaterThan(0.5);
});

const repeat = (count: number, text: string): string => text.repeat(count);

// Each of these takes far less than a second. The limit is only high enough for slow machines.
describe("is fast for", () => {
    test.each([
        ["many statements", repeat(20_000, "a={b=1;c=[ 1,2 ]} // d\n")],
        ["one long array", `a = [${repeat(50_000, "1,")}]`],
        ["one long resolver", `a = (${repeat(20_000, "$p=>1|")}2)`],
        ["many semicolons", repeat(100_000, ";")],
        ["many spaces before comments", repeat(1000, `a = 1${repeat(1000, " ")}// b\n`)],
        ["deep brackets", repeat(200, `a = ${repeat(100, "[")}${repeat(100, "]")}\n`)],
    ])("%s", { timeout: 5000 }, (_name, source) => {
        expect(
            format(source, {
                alignComments: "always",
                splitArrayItems: "always",
            }).status,
        ).toBe("success");
    });
});

const HEAD = ["Option", "Default", "What it does"];

function code(value: unknown): string {
    return `\`${JSON.stringify(value)}\``;
}

function describeOption(option: FormatOption): string {
    const range = option.type === "integer" ? ` From ${option.min} to ${option.max}.` : "";
    const choices = option.type === "choice" ? option.choices : [];
    return [
        option.description + range,
        ...choices.map(({ value, description }) => `${code(value)}: ${description}`),
    ].join("<br>");
}

test("the comment of every option says the same as its description", () => {
    const source = readFileSync(new URL("../src/format-options.ts", import.meta.url), "utf8");
    const type = source.slice(source.indexOf("export type FormatOptions"));
    const written = Array.from(
        type.slice(0, type.indexOf("\n};")).matchAll(/\/\*\*(.*?)\*\/\s*(\w+)\?:/gs),
        ([, comment = "", name = ""]) => [
            name,
            comment
                .replaceAll(/^\s*\*/gm, "")
                .replaceAll(/\s+/g, " ")
                .trim(),
        ],
    );
    const expected = Object.entries(FORMAT_OPTIONS).map(([name, option]) => [
        name,
        `${describeOption(option).replaceAll("<br>", " - ")} @default ${JSON.stringify(option.default)}`,
    ]);
    expect(Object.fromEntries(written)).toEqual(Object.fromEntries(expected));
});

/** `vitest run -u` writes it, so that an option only has to be described in one place. */
test("the README has every option", async () => {
    const file = "../README.md";
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    const rows = Object.entries(FORMAT_OPTIONS).map(([name, option]) => [
        `\`${name}\``,
        code(option.default),
        describeOption(option).replaceAll("|", "\\|"),
    ]);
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
