// Formats random documents with white space, comments and separators in every place that can have them,
// because they can be combined in more ways than anyone would write a test for.

import { expect, test } from "vitest";
import { FORMAT_OPTIONS, type FormatOptions } from "@bconf/formatter";
import { checkFormat, isValid } from "./helpers.ts";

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
                typeof option.default === "boolean"
                    ? this.pick([true, false])
                    : this.pick([
                          ...(option.values ?? []),
                          ...(option.range === undefined ? [] : [option.range.min, 2, 3]),
                      ]),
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
