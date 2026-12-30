// Compares what is known about random documents with what `bconfjs` evaluates them to, because
// conditions can depend on each other in more ways than anyone would write a test for.

/* oxlint-disable no-await-in-loop -- there are too many documents for one time */

import { expect, test } from "vitest";
import { compare, evaluate } from "./compare.ts";
import { analyze } from "./helpers.ts";

const COUNT = 300;
const KEYS = ["a", "b", "c"];
const VARIABLES = ["$x", "$y", "$z"];
const LITERALS = ["1", "2", '"s"', "null", "true", "$m", "$n"];
const START = `$p = eq(env("B"), "0")
$m = ($p => "u" | eq(env("A"), "1") => "v" | null)
$n = ($p => 1 | 2)`;

const ENVIRONMENTS = [
    ["0", "0"],
    ["0", "1"],
    ["1", "0"],
    ["1", "1"],
] as const;

/** Writes the same documents every time. */
class Writer {
    #state = 1;

    /** @returns A number from 0 to `count - 1` */
    #next(count: number): number {
        this.#state = Math.trunc((this.#state * 48_271) % 2_147_483_647);
        return this.#state % count;
    }

    #pick<T>(items: readonly T[]): T {
        return items[this.#next(items.length)] as T;
    }

    #list(count: number, write: () => string): string[] {
        return Array.from({ length: count }, write);
    }

    #condition(depth: number): string {
        const inner = (): string => this.#condition(depth - 1);
        const simple = [
            (): string => `eq(env("${this.#pick(["A", "B"])}"), "${this.#pick(["0", "1"])}")`,
            (): string => "$p",
        ];
        const nested = [
            (): string => `not(${inner()})`,
            (): string => `all(${inner()}, ${inner()})`,
            (): string => `some(${inner()}, ${inner()})`,
            (): string => `defined("${this.#pick(["r", "s"])}.${this.#pick(KEYS)}")`,
            (): string => `eq($m, ${this.#pick(['"u"', '"v"', "null"])})`,
            (): string => `contains(["u", "w"], $m)`,
            (): string => `eq($n, ${this.#next(3)})`,
        ];
        return this.#pick(depth > 0 ? [...simple, ...nested] : simple)();
    }

    #resolver(depth: number, write: () => string): string {
        const branches = this.#list(
            1 + this.#next(3),
            (): string => `${this.#condition(depth)} => ${write()}`,
        );
        // Without the last one, it fails if nothing matches.
        return `(${[...branches, ...(this.#next(8) === 0 ? [] : [write()])].join(" | ")})`;
    }

    #value(depth: number): string {
        if (depth <= 0) {
            return this.#pick(LITERALS);
        }
        const inner = (): string => this.#value(depth - 1);
        const key = this.#pick(KEYS);
        return this.#pick([
            (): string => this.#resolver(1, inner),
            (): string => this.#resolver(1, inner),
            (): string => this.#block(depth - 1),
            (): string => this.#pick(VARIABLES),
            (): string => `${this.#pick(VARIABLES)}.${key}`,
            (): string => `ref("${this.#pick(["r", "s"])}.${key}")`,
            (): string =>
                `[${inner()}, ...(${this.#condition(0)} => [1] | [2, ${this.#pick(LITERALS)}])]`,
            (): string => `coalesce(${inner()}, ${inner()})`,
            (): string => this.#pick(LITERALS),
        ])();
    }

    #block(depth: number): string {
        const inner = (): string => this.#block(depth - 1);
        const statements = this.#list(this.#next(4), () =>
            this.#pick([
                (): string => `${this.#pick(KEYS)} = ${this.#value(depth - 1)}`,
                (): string => `${this.#pick(KEYS)} ?= ${this.#value(depth - 1)}`,
                (): string => `...${this.#pick(["$x", "$y"])}`,
                (): string => `...(${this.#condition(0)} => ${inner()} | ${inner()})`,
            ])(),
        );
        return `{ ${statements.join("; ")} }`;
    }

    document(): string {
        const block = (): string => this.#block(1);
        const statements = this.#list(2 + this.#next(5), () =>
            this.#pick([
                (): string => `${this.#pick(VARIABLES)} = ${this.#value(2)}`,
                (): string =>
                    `${this.#pick([...VARIABLES, "r"])}.${this.#pick(KEYS)} = ${this.#value(2)}`,
                (): string =>
                    `${this.#pick([...VARIABLES, "s"])}.${this.#pick(KEYS)} ?= ${this.#value(2)}`,
                (): string => `t = ${this.#value(3)}`,
                (): string => `u = (defined("s.a") => ref("s.a") | 0)`,
                (): string => `...(${this.#condition(1)} => ${block()} | {})`,
            ])(),
        );
        return [
            START,
            `$x = ${block()}`,
            `$y = ${this.#resolver(1, block)}`,
            `$z = ${this.#value(2)}`,
            `r = ${block()}`,
            `s = ${this.#resolver(1, block)}`,
            ...statements,
        ].join("\n");
    }
}

test("knows nothing that is wrong about random documents", async () => {
    const writer = new Writer();
    let valid = 0;
    for (let index = 0; index < COUNT; index += 1) {
        const source = writer.document();
        const analysis = await analyze(source);
        const isInvalid = analysis.problems.some(
            ({ severity, isConditional = false }) => severity === "error" && !isConditional,
        );
        for (const [A, B] of ENVIRONMENTS) {
            const actual = await evaluate(source, {}, { env: { A, B } });
            if ("root" in actual) {
                valid += 1;
                const { wrong } = compare(analysis, actual);
                expect({ source, A, B, wrong, isInvalid }).toMatchObject({
                    wrong: [],
                    isInvalid: false,
                });
            }
        }
    }
    // Most of them read a key that does not exist, but enough have to be compared.
    expect(valid).toBeGreaterThan(COUNT / 4);
}, 30_000);
