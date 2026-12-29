import type { KeyComponent } from "bconfjs/tooling";
import type {
    Frame,
    Module,
    OccurrenceRecord,
    PathPart,
    Result,
    StatementRef,
    StoredValue,
    VariableRecord,
    Write,
} from "./internal.ts";
import type { Reporter } from "./report.ts";
import { rangeOf } from "./syntax.ts";
import type { Existence, Location, Segment } from "./types.ts";
import {
    ANYTHING,
    Container,
    Unknown,
    View,
    both,
    canBe,
    fits,
    join,
    knownSegments,
    lookup,
    normalizeIndex,
} from "./values.ts";

/** Changes the blocks and arrays of a file while it is evaluated. */
export class State {
    /** Goes up with every statement that writes something. */
    time = 0;
    #module: Module;
    #reporter: Reporter;

    constructor(module: Module, reporter: Reporter) {
        this.#module = module;
        this.#reporter = reporter;
    }

    /** @returns The container as it is now */
    view(container: Container): View {
        return new View(container, this.time);
    }

    /**
     * Writes a value through a key path. Missing blocks are created on the way. Even if it is not
     * certain that this sets the value, it exists afterwards, because it was already set
     * otherwise.
     */
    write(
        parts: readonly PathPart[],
        assigned: Result,
        status: Write["status"],
        frame: Frame,
    ): void {
        const { scope } = frame;
        const segments = knownSegments(parts);
        let container: Container | undefined = scope.container;

        for (const [index, { segment, node }] of parts.entries()) {
            if (segment === undefined) {
                // It can be any key. One that could not be parsed is already reported.
                if (container !== undefined && node.type !== "badExpression") {
                    this.writeUnclear(container, frame.statement);
                }
                break;
            }

            const next = parts[index + 1];
            const known = container && lookup(this.view(container), segment).slot;
            const path = segments.slice(0, index + 1);
            let role: OccurrenceRecord["role"] = "write";
            let variable: VariableRecord | undefined;
            if (container !== undefined) {
                const target = normalizeIndex(this.view(container), segment);
                const before = this.#read(container, segment);
                role = before.exists === "no" ? "declare" : "write";
                let child: Container | undefined;
                if (target === undefined) {
                    if (before.exists === "no") {
                        this.#reporter.missing(this.view(container), segment, node, frame);
                    } else {
                        this.writeUnclear(container, frame.statement);
                    }
                } else if (next === undefined) {
                    this.writeSlot(container, target, frame.statement, {
                        status,
                        assigned,
                        exists: "yes",
                    });
                } else {
                    child = this.#openChild(container, target, node, next, status, frame);
                }
                const slot = target && container.slotOf(target);
                if (slot !== undefined) {
                    slot.definition ??= known?.definition ?? {
                        file: this.#module.file,
                        range: rangeOf(node),
                    };
                }
                if (segment.type === "variable") {
                    variable = this.#identify(container, segment.name, node, path, frame);
                }
                container = child;
            }
            this.#module.occurrences.push({
                role,
                range: rangeOf(node),
                segment,
                place: { view: new View(scope.container, this.time), path },
                variable,
            });
        }
    }

    /**
     * Prepares a container in another one for a change to a part of it.
     *
     * @param node Node of the segment
     * @returns `undefined` if it cannot be changed
     */
    #openChild(
        container: Container,
        segment: Segment,
        node: KeyComponent,
        next: PathPart,
        status: Write["status"],
        frame: Frame,
    ): Container | undefined {
        const kind = next.segment?.type === "index" ? "array" : "block";
        const { exists, value } = this.#read(container, segment);
        let child: Container;
        if (exists === "no") {
            if (segment.type === "index" || kind === "array") {
                const view = this.view(container);
                this.#reporter.missing(view, segment, node, frame);
                return undefined;
            }
            child = new Container("block");
        } else if (exists === "yes" && !canBe(value, [kind])) {
            this.#reporter.mismatch(value, next, frame);
            return undefined;
        } else if (value instanceof Container && value.kind === kind) {
            child = value;
        } else {
            const isCopied = value instanceof View && value.kind === kind;
            child = Container.from(kind, isCopied ? value : undefined);
        }

        container.ensureSlot(segment).writes.push({
            time: this.time,
            statement: frame.statement,
            type: "inside",
            status,
            value: child,
            exists: "yes",
        });
        return child;
    }

    /** @param segment With a positive index */
    writeSlot(
        container: Container,
        segment: Segment,
        statement: StatementRef,
        {
            status,
            assigned,
            isDirect,
            exists,
            definition,
        }: Pick<Write, "status" | "isDirect"> & {
            assigned: Result;
            exists?: Write["exists"];
            definition?: Location | undefined;
        },
    ): void {
        let value: StoredValue = assigned.value;
        let existence: Write["exists"] = "yes";
        if (status !== "used") {
            const before = this.#read(container, segment);
            existence = exists ?? (before.exists === "yes" ? "yes" : "maybe");
            if (status === "skipped") {
                value = before.value;
            } else if (before.exists !== "no") {
                value = join([{ value: before.value }, assigned]).value;
            }
        }
        const slot = container.ensureSlot(segment);
        slot.definition ??= definition;
        slot.writes.push({
            time: this.time,
            statement,
            type: "whole",
            status,
            assigned,
            isDirect,
            value,
            exists: existence,
        });
    }

    /** Adds a write that can be of any key. */
    writeUnclear(container: Container, statement: StatementRef): void {
        container.unclear.push({
            time: this.time,
            statement,
            type: "whole",
            status: "possible",
            assigned: { value: ANYTHING },
            value: ANYTHING,
            exists: "maybe",
        });
    }

    /** Reads what a slot has now. Unlike `lookup`, a container in it can still be changed. */
    #read(container: Container, segment: Segment): { exists: Existence; value: StoredValue } {
        const { exists, value } = lookup(this.view(container), segment);
        const last = container.slotOf(segment)?.writes.at(-1);
        return { exists, value: value === ANYTHING || last === undefined ? value : last.value };
    }

    exists(container: Container, parts: readonly PathPart[]): Existence {
        let current: StoredValue = this.view(container);
        let result: Existence = "yes";
        for (const { segment } of parts) {
            if (segment === undefined || current instanceof Unknown) {
                return "maybe";
            }
            if (!(current instanceof View) || !fits(segment, current)) {
                return "no";
            }
            const { exists, value } = lookup(current, segment);
            result = both(result, exists);
            if (result === "no") {
                return "no";
            }
            current = value;
        }
        return result;
    }

    /**
     * Finds the variable that a slot is for, or creates it.
     *
     * @param path From the scope
     */
    #identify(
        container: Container,
        name: string,
        node: KeyComponent,
        path: readonly Segment[],
        { scope }: Frame,
    ): VariableRecord | undefined {
        const slot = container.variables.get(name);
        if (slot === undefined || slot.variable !== undefined) {
            return slot?.variable;
        }
        // An imported file has the variable, if the block came from one.
        const { variableBase } = container;
        const inherited = variableBase && lookup(variableBase, { type: "variable", name });
        slot.variable = inherited?.slot?.variable;
        if (slot.variable === undefined) {
            slot.variable = {
                name,
                file: this.#module.file,
                range: rangeOf(node),
                path: scope.path && [...scope.path, ...path],
                isExported: false,
                container,
                isExposed: scope.isExposed,
            };
            this.#module.variables.push(slot.variable);
        }
        return slot.variable;
    }
}
