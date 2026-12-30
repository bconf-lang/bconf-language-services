// What follows from conditions that are known to be met.

import { describe, expect, test } from "vitest";
import {
    ALWAYS,
    Facts,
    NEVER,
    all,
    createCondition,
    isEqual,
    isTrue,
    not,
    some,
    type Condition,
} from "./conditions.ts";

const a = isTrue("a");
const b = isTrue("b");
const c = isTrue("c");
const prod = isEqual("env", '"prod"');
const dev = isEqual("env", '"dev"');

function decide(facts: readonly Condition[], condition: Condition): string {
    let known: Facts | undefined;
    for (const fact of facts) {
        known = Facts.with(known, fact);
        if (known === undefined) {
            return "impossible";
        }
    }
    return (known ?? Facts.with(undefined, ALWAYS))?.decide(condition) ?? "impossible";
}

describe("facts", () => {
    test.each<[string, Condition[], Condition, string]>([
        ["nothing", [], a, "maybe"],
        ["the same condition", [a], a, "yes"],
        ["the opposite", [a], not(a), "no"],
        ["another one", [a], b, "maybe"],
        ["a part of it", [all(a, b)], b, "yes"],
        ["one of two", [a], some(a, b), "yes"],
        ["neither of two", [not(some(a, b))], b, "no"],
        ["the other one of two", [some(a, b), not(a)], b, "yes"],
        ["the last one of three", [some(a, b, c), not(a), not(c)], b, "yes"],
        ["what both of two have", [some(all(a, b), all(a, c))], not(a), "no"],
        ["the same one twice", [some(a, a)], a, "yes"],
        ["one or its opposite", [], some(a, not(a)), "yes"],
        ["one and its opposite", [], all(a, not(a)), "no"],
        ["each of two", [some(all(a, b), all(b, c))], b, "yes"],
        ["another value", [prod], dev, "no"],
        ["the same value", [prod], prod, "yes"],
        ["not being another value", [not(dev)], prod, "maybe"],
        ["not being the same value", [not(prod)], prod, "no"],
        ["two values", [prod, dev], a, "impossible"],
        ["both", [a, not(a)], b, "impossible"],
        ["always", [], ALWAYS, "yes"],
        ["never", [], NEVER, "no"],
    ])("knows what follows from %s", (_, facts, condition, expected) => {
        expect(decide(facts, condition)).toBe(expected);
    });

    test("knows nothing about a condition that is too long, or not known", () => {
        const long = all(...Array.from({ length: 1000 }, (_, index) => isTrue(`x${index}`)));
        expect(decide([isTrue("x1")], long)).toBe("maybe");
        expect(decide([long], isTrue("x1"))).toBe("maybe");
        expect(decide([createCondition()], createCondition())).toBe("maybe");
    });
});
