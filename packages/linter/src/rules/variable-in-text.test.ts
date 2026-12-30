import { describe, expect, test } from "vitest";
import { check, report } from "../../test/helpers.ts";

const TEXT = "lint.variable-in-text";

/** Each problem as its message and the title of its first fix. */
async function explain(source: string): Promise<unknown> {
    const problems = await check(source);
    return problems.map((problem) => [problem.reason, problem.fixes?.[0]?.title]);
}

describe("a variable in text", () => {
    test("says how to insert the value", async () => {
        expect(await explain('$n = 1\na = "hi $n"\nb = $n')).toEqual([
            ["`$n` is text here, not the variable", "Change to ${$n}"],
        ]);
        expect(await explain("$n = 1\na = 'hi ${$n}'\nb = $n")).toEqual([
            ["`$n` is text here, not the variable", "Use double quotes"],
        ]);
    });

    test.each([
        ['$n = 1\na = "$n, $n and ${$n}"', ["$n", "$n"]],
        ['$n = { p = 1 }\na = "http://x:$n.p"\nb = $n', ["$n"]],
        ['$n = 1\na = { b = ["x-$n"] }\nc = $n', ["$n"]],
        ['$n = 1\na = """\n  $n\n"""\nb = $n', ["$n"]],
        ["$n = 1\na = 'x ${ $n } ${$n.b}'\nb = $n", ["${ $n", "${$n"]],
        ['$n = 1\na = lower("$n")\nb = $n', ["$n"]],
    ])("is reported in %j", async (source, marked) => {
        expect(await report(TEXT, source)).toEqual(marked);
    });

    test.each([
        ["a value that is inserted", '$n = 1\na = "${$n}"'],
        ["a name that is not a variable", '$n = 1\na = "$name $5 $"\nb = $n'],
        ["a variable of another block", 'a = { $n = 1; b = $n }\nc = "$n"'],
        ["a variable that is declared later", 'a = "$n"\n$n = 1\nb = $n'],
        ["text that is escaped", '$n = 1\na = "\\${$n} \\$n $$n"\nb = $n'],
        ["a name in single quotes", "$n = 1\na = 'hi $n'\nb = $n"],
        ["the syntax of something else", "$n = 1\na = 'echo ${HOME}'\nb = $n"],
        ["a path", '$n = 1\na = ref("$n")\nb = defined("$n.x")'],
        ["a key", '$n = 1\n"$n" = $n\na."x$n" = 1'],
        ["an argument of an unknown function", '$n = 1\na = sql("id = $n")\n@run "$n"\nb = $n'],
        [
            "a type",
            '$n = 1\na = @type int : { desc = "Like $n" }\n@schema { a ?= @type int : { desc = "$n" } }\n@declare modifier f : { desc = "$n" }\nb = $n',
        ],
        ["a comment", "$n = 1 // $n\nb = $n"],
        ["a file with a syntax error", '$n = 1\na = "$n\nb = $n'],
    ])("is not reported for %s", async (_name, source) => {
        expect(await report(TEXT, source)).toEqual([]);
    });
});
