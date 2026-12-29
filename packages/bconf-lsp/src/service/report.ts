import type { KeyComponent, Severity } from "bconfjs/tooling";
import { describe } from "./builtins.ts";
import type { Frame, Module, PathPart, StoredValue } from "./internal.ts";
import { quote, rangeOf } from "./syntax.ts";
import type { ProblemCode, Range, Segment } from "./types.ts";
import { knownSegments, type View } from "./values.ts";

/** The problems that mean the same in a type as they do elsewhere. */
const NAME_PROBLEMS = new Set(["eval.undefined-variable", "eval.undefined-key"]);

/** Collects the problems of a file, with the same messages as `bconfjs`. */
export class Reporter {
    #module: Module;

    constructor(module: Module) {
        this.#module = module;
    }

    report(
        frame: Frame,
        code: ProblemCode,
        reason: string,
        node: { start: number },
        severity: Severity = "error",
    ): void {
        // It is only a problem if the document always gets there.
        if (frame.isReached !== "yes" || (frame.isType && !NAME_PROBLEMS.has(code))) {
            return;
        }
        this.#module.problems.push({
            severity,
            code,
            reason,
            range: this.#shorten(node),
            related: [],
        });
    }

    /** The part of a node to mark, because one that has many lines hides everything else in it. */
    #shorten(node: { start: number; end?: number }): Range {
        const { from, to } = rangeOf(node);
        const { type, name = "" } = node as { type?: string; name?: string };
        if (type === "modifier" || type === "directive") {
            return { from, to: from + name.length };
        }
        const [line = ""] = this.#module.syntax.source.slice(from, to).split(/\r?\n/, 1);
        return { from, to: from + line.length };
    }

    /**
     * Reports a name that does not exist, unless a later check finds that it can.
     *
     * @param parts The path that it is in, or only the name itself
     */
    undefinedName(
        frame: Frame,
        code: "eval.undefined-variable" | "eval.undefined-key",
        name: string,
        node: { start: number },
        parts: readonly PathPart[],
    ): void {
        const count = this.#module.problems.length;
        const kind = code === "eval.undefined-variable" ? "variable" : "key";
        this.report(frame, code, `Undefined ${kind} ${quote(name)}`, node);
        const problem = this.#module.problems[count];
        if (problem !== undefined) {
            const names = knownSegments(parts).flatMap((segment) =>
                segment.type === "index" ? [] : segment.name,
            );
            this.#module.undefinedNames.push({ problem, names, scope: frame.scope });
        }
    }

    /** Reports that a container does not have something. */
    missing(view: View, segment: Segment, node: KeyComponent, frame: Frame): void {
        if (segment.type === "index") {
            const reason = `Array index ${segment.index} is out of bounds for an array of length ${view.container.length}`;
            this.report(frame, "eval.undefined-key", reason, node);
            return;
        }
        const code = segment.type === "variable" ? "eval.undefined-variable" : "eval.undefined-key";
        this.undefinedName(frame, code, segment.name, node, [{ segment, node }]);
    }

    /** Reports that something cannot be read from a value. */
    mismatch(value: StoredValue, { segment, node }: PathPart, frame: Frame): void {
        if (segment === undefined) {
            this.wrongType(node, "Value accessed with a key", "a block", value, frame);
        } else if (segment.type === "index") {
            const subject = `Value indexed with ${quote(segment.index)}`;
            this.wrongType(node, subject, "an array", value, frame);
        } else {
            const subject = `Value accessed with ${quote(segment.name)}`;
            this.wrongType(node, subject, "a block", value, frame);
        }
    }

    wrongType(
        node: { start: number },
        subject: string,
        expected: string,
        actual: StoredValue,
        frame: Frame,
    ): void {
        const reason = `${subject} must be ${expected} but found ${describe(actual)}`;
        this.report(frame, "eval.type-mismatch", reason, node);
    }
}
