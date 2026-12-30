// Finds what somebody may have meant with a name that does not exist.

import { BUILTIN_MODIFIERS } from "./builtins.ts";
import { BUILTIN_DIRECTIVES } from "./directives.ts";
import { declareFix, type Usage } from "./fixes.ts";
import type { Module, Scope, UndefinedName } from "./state.ts";
import { quoteForMessage } from "./syntax.ts";
import type { Fix, Problem, Range, Segment } from "./types.ts";
import { View, lookup, namesIn } from "./values.ts";

/** How many names are compared with one that does not exist. */
const MAX_CANDIDATES = 1000;

/** How many problems of a file get a suggestion. */
export const MAX_SUGGESTIONS = 100;

/** @returns The name that is the most similar, if one is similar enough to be a typing mistake */
export function findIntendedName(name: string, candidates: Iterable<string>): string | undefined {
    const wanted = name.toLowerCase();
    const { length } = wanted.replace(/^[$@]/, "");
    // Short names have few letters that could be wrong.
    let limit = length < 3 ? 0 : length < 6 ? 1 : 2;
    let best: string | undefined;
    let count = 0;
    for (const candidate of candidates) {
        count += 1;
        if (count > MAX_CANDIDATES) {
            break;
        }
        if (candidate === name || Math.abs(candidate.length - name.length) > limit) {
            continue;
        }
        const distance = distanceBetween(wanted, candidate.toLowerCase());
        if (distance < limit || (distance === limit && best === undefined)) {
            best = candidate;
            limit = distance;
        }
    }
    return best;
}

/** @returns How many letters have to be added, removed, changed or swapped with the next one */
function distanceBetween(left: string, right: string): number {
    let beforeLast: number[] = [];
    let last = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let row = 1; row <= left.length; row += 1) {
        const current = [row];
        for (let column = 1; column <= right.length; column += 1) {
            const isSame = left[row - 1] === right[column - 1];
            let distance = Math.min(
                (last[column] as number) + 1,
                (current[column - 1] as number) + 1,
                (last[column - 1] as number) + (isSame ? 0 : 1),
            );
            if (left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]) {
                distance = Math.min(distance, (beforeLast[column - 2] ?? Infinity) + 1);
            }
            current.push(distance);
        }
        beforeLast = last;
        last = current;
    }
    return last[right.length] as number;
}

/** A fix that writes something else in one place. */
export function changeTo(text: string, range: Range): Fix {
    return { title: `Change to ${text}`, edits: [{ range, text }] };
}

/** Adds the name that was probably meant to a problem. */
export function suggest(
    problem: Pick<Problem, "advice" | "range" | "fixes">,
    name: string,
    range = problem.range,
): void {
    problem.advice = `Did you mean ${quoteForMessage(name)}?`;
    problem.fixes = [changeTo(name, range)];
}

/**
 * Says what was probably meant with each name that does not exist, or why it cannot be used. This
 * is only done for a document whose problems somebody asks for, and not for the files that it
 * imports.
 */
export function explainNames(module: Module): readonly Problem[] {
    const { problems, undefinedNames } = module;
    if (undefinedNames.length === 0 && !problems.some(isUnknownFunction)) {
        return problems;
    }
    const byProblem = new Map(undefinedNames.map((name) => [name.problem, name]));
    const functions = findFunctions(module);
    let count = 0;
    return problems.map((problem) => {
        const undefinedName = byProblem.get(problem);
        if (undefinedName === undefined && !isUnknownFunction(problem)) {
            return problem;
        }
        count += 1;
        if (count > MAX_SUGGESTIONS) {
            return problem;
        }
        const explained = Object.assign({}, problem, { related: [...problem.related] });
        if (undefinedName === undefined) {
            explainFunction(explained, functions, module);
        } else {
            explainName({ ...undefinedName, problem: explained }, module);
        }
        return explained;
    });
}

function isUnknownFunction({ code }: Problem): boolean {
    return code === "eval.unknown-directive" || code === "eval.unknown-modifier";
}

/** @returns The names of all functions. The ones of directives start with `@`. */
function findFunctions({ declared }: Module): string[] {
    return [
        ...BUILTIN_MODIFIERS.keys(),
        ...BUILTIN_DIRECTIVES.map((name) => `@${name}`),
        ...Array.from(declared.values(), ({ type, name }) =>
            type === "directive" ? `@${name}` : name,
        ),
    ];
}

function explainFunction(problem: Problem, functions: readonly string[], module: Module): void {
    const { from, to } = problem.range;
    const { source, document } = module.syntax;
    const name = source.slice(from, to);
    const similar = findIntendedName(
        name,
        functions.filter((other) => other.startsWith("@") === name.startsWith("@")),
    );
    if (similar !== undefined) {
        suggest(problem, similar);
    }
    const type = name.startsWith("@") ? "directive" : "modifier";
    const bare = type === "directive" ? name.slice(1) : name;
    if (isPlain(bare)) {
        const fix = declareFix(source, document, type, bare, usageOf(name, module));
        problem.fixes = [...(problem.fixes ?? []), fix];
    }
}

/** @returns How all the calls of a function that is not built in are written */
function usageOf(name: string, { customCalls }: Module): Usage {
    const calls = customCalls.filter(({ node }) => node.name === name);
    const args = calls.flatMap<{ type: string; value?: unknown }>(({ node }) => node.args);
    const hasWords = args.some((arg) => arg.type === "word" && arg.value === null);
    return {
        arguments: args.length === 0 ? "none" : hasWords ? "words" : "values",
        isStatement: calls.some(({ isStatement }) => isStatement),
        isValue: calls.some(({ isStatement }) => !isStatement),
    };
}

function explainName(undefinedName: UndefinedName, module: Module): void {
    const { problem, missing, scope } = undefinedName;
    const { view, segment } = missing ?? {};
    if (view === undefined || segment === undefined || segment.type === "index") {
        return;
    }
    const isScoped = segment.type === "variable" && view.container === scope.container;
    if (isScoped) {
        explainVariable(problem, segment.name, view.time, scope, module);
        return;
    }
    const other = otherType(segment);
    const name =
        lookup(view, other).exists === "yes"
            ? other.name
            : findIntendedName(segment.name, namesIn(view, segment.type));
    if (name !== undefined && isPlain(name)) {
        suggest(problem, name);
    }
}

function explainVariable(
    problem: Problem,
    name: string,
    time: number,
    scope: Scope,
    module: Module,
): void {
    const scopes: Scope[] = [];
    for (let current: Scope | undefined = scope; current; current = current.parent) {
        scopes.push(current);
    }
    for (const { container } of scopes) {
        const variable = container.variables.get(name)?.variable;
        if (variable !== undefined && variable.range.from >= problem.range.from) {
            const reason = `${quoteForMessage(name)} is declared later`;
            problem.related.push({ reason, range: variable.range });
            return;
        }
    }

    const key = name.slice(1);
    const owner = scopes.find(
        ({ container }) =>
            lookup(new View(container, time), { type: "key", name: key }).exists === "yes",
    );
    if (owner !== undefined && owner.parent === undefined) {
        suggestReference(problem, key, module);
        return;
    }
    if (owner !== undefined) {
        // `ref()` cannot read a block before all of it was evaluated.
        const view = new View(owner.container, time);
        const definition = lookup(view, { type: "key", name: key }).slot?.definition;
        if (definition !== undefined) {
            problem.related.push({
                reason: `${quoteForMessage(key)} is a key, not a variable`,
                range: definition.range,
                ...(definition.file !== module.file && { file: definition.file }),
            });
        }
        return;
    }

    const names = scopes.flatMap(({ container }) => namesIn(new View(container, time), "variable"));
    const similar = findIntendedName(name, names);
    if (similar !== undefined) {
        suggest(problem, similar);
        const slots = scopes.map(({ container }) => container.variables.get(similar));
        const variable = slots.find((slot) => slot !== undefined)?.variable;
        if (variable?.file === module.file) {
            const reason = `${quoteForMessage(similar)} is declared here`;
            problem.related.push({ reason, range: variable.range });
        }
        return;
    }

    const hidden = module.variables.find((variable) => variable.name === name);
    if (hidden !== undefined) {
        const reason = `${quoteForMessage(name)} only exists in this block`;
        problem.related.push({ reason, range: hidden.range });
    }
}

/** Says how to read a key that is used like a variable. */
function suggestReference(problem: Problem, name: string, { syntax }: Module): void {
    const { from, to } = problem.range;
    const [rest = ""] = /^(?:\.[\p{L}\p{N}_-]+)*/u.exec(syntax.source.slice(to, to + 1000)) ?? [];
    const target = name + rest;
    const call = `ref("${target}")`;
    problem.advice = `Did you mean ${quoteForMessage(call)}?`;
    // `ref()` cannot be a part of a longer path.
    if (!/[.[]/.test(syntax.source[to + rest.length] ?? "")) {
        problem.fixes = [changeTo(call, { from, to: to + rest.length })];
    }
}

function otherType(segment: Extract<Segment, { name: string }>): typeof segment {
    return segment.type === "variable"
        ? { type: "key", name: segment.name.slice(1) }
        : { type: "variable", name: `$${segment.name}` };
}

/** @returns Whether a name can be written without quotes or escapes, wherever it is */
export function isPlain(name: string): boolean {
    return /^\$?[\p{L}\p{N}_-]+$/u.test(name);
}
