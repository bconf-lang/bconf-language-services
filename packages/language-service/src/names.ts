// Finds which parts of a document are the same name.
//
// A name that is read can stand for more than one key, because a resolver can result in one of a few
// blocks. All of them are the same name here, because the one that reads them can only have one name.

import type { Analysis, Location, Occurrence, Segment, Variable } from "./types.ts";
import { writeKeyPath } from "./syntax.ts";
import { OccurrenceRecord } from "./present.ts";
import { findDefinitions } from "./values.ts";

/** A key or variable, but not an item. */
export type Name = Exclude<Segment, { type: "index" }>;

/** Puts the definitions that belong to the same name together. */
export class NameGroups {
    #parents = new Map<string, string>();

    /** Adds the names of a file that have a name. */
    add({ name, type }: Name, { occurrences }: Analysis): void {
        for (const occurrence of occurrences) {
            const { segment } = occurrence;
            if (segment.type === type && segment.name === name) {
                const [first, ...others] = identify(occurrence);
                others.forEach((other) => this.#join(first as string, other));
            }
        }
    }

    /** @returns The same text for everything that is the same name */
    find(id: string): string {
        let current = id;
        let parent = this.#parents.get(current);
        while (parent !== undefined) {
            current = parent;
            parent = this.#parents.get(current);
        }
        return current;
    }

    /** @returns `undefined` if nothing is known about what it refers to */
    of(occurrence: Occurrence): string | undefined {
        const [id] = identify(occurrence);
        return id === undefined ? undefined : this.find(id);
    }

    #join(left: string, right: string): void {
        const from = this.find(left);
        const to = this.find(right);
        if (from !== to) {
            this.#parents.set(from, to);
        }
    }
}

/**
 * What a name refers to. One that is read from something unknown, such as `$config.$host` with an
 * import that could not be loaded, is at least the same as others that are read from there.
 */
function identify(occurrence: Occurrence): string[] {
    const { definitions } = occurrence;
    if (definitions.length > 0) {
        return definitions.map(toLocationId);
    }
    if (occurrence instanceof OccurrenceRecord) {
        const { view, path } = occurrence.place;
        for (let length = path.length - 1; length > 0; length -= 1) {
            const found = findDefinitions({ view, path: path.slice(0, length) });
            if (found.length > 0) {
                const rest = writeKeyPath(path.slice(length));
                return found.map((location) => `${toLocationId(location)} ${rest}`);
            }
        }
    }
    return [];
}

/** @returns The same text for the same place */
export function toLocationId({ file, range }: Location): string {
    return `${file} ${range.from}`;
}

export function isNamed(
    occurrence: Occurrence,
    { type, name }: Name,
): occurrence is Occurrence & { segment: Name } {
    return occurrence.segment.type === type && occurrence.segment.name === name;
}

/** Finds every use in one file, as far as the file itself shows that they are the same name. */
export function findOccurrences(
    analysis: Analysis,
    target: Variable | Location | Occurrence,
): Occurrence[] {
    const isOccurrence = "segment" in target;
    const id = isOccurrence ? undefined : toLocationId(target);
    const known = isOccurrence
        ? target
        : analysis.occurrences.find(({ definitions }) =>
              definitions.some((definition) => toLocationId(definition) === id),
          );
    if (known === undefined || known.segment.type === "index") {
        return [];
    }
    const name = known.segment;
    const groups = new NameGroups();
    groups.add(name, analysis);
    const group = groups.of(known);
    return group === undefined
        ? []
        : analysis.occurrences.filter(
              (other) => isNamed(other, name) && groups.of(other) === group,
          );
}
