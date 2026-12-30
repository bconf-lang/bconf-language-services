import { analyze } from "../../language-service/test/helpers.ts";
import { lint, type LintCode, type LintOptions, type LintProblem } from "@bconf/linter";

type Files = Record<string, string>;

/** Files that a document can import. */
export const FILES: Files = {
    "base.bconf": 'port = 80\nname = "a"\nserver.host = "h"\nserver.port = 1',
};

/** What the linter finds in a document. */
export async function check(
    source: string,
    files?: Files,
    options?: LintOptions,
): Promise<LintProblem[]> {
    return lint(await analyze(source, files), options);
}

/** The text that a rule marks in a document. */
export async function report(code: LintCode, source: string, files?: Files): Promise<string[]> {
    const problems = await check(source, files);
    return problems
        .filter((problem) => problem.code === code)
        .map(({ range }) => source.slice(range.from, range.to));
}

/** The problems of a document, with only the titles of their fixes. */
export async function problemsOf(source: string): Promise<unknown[]> {
    const problems = await check(source);
    return problems.map((problem) =>
        Object.assign({}, problem, { fixes: problem.fixes?.map(({ title }) => title) }),
    );
}

/** What a rule says about a document that it reports one thing in. */
export async function reason(code: LintCode, source: string): Promise<string | undefined> {
    return (await check(source)).find((problem) => problem.code === code)?.reason;
}
