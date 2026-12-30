// Finds every use of a name, in one file or in all of them.
//
// A name that is read can stand for more than one key, because a resolver can result in one of a few
// blocks. All of them are the same name here, because the one that reads them can only have one name.

import type { Analysis, Location, Occurrence, Reference, Segment, Variable } from "./types.ts";
import { writeKeyPath } from "./syntax.ts";
import { OccurrenceRecord } from "./present.ts";
import { findDefinitions } from "./values.ts";
import type { Snapshot } from "./workspace.ts";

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
        return definitions.map(idOf);
    }
    if (occurrence instanceof OccurrenceRecord) {
        const { view, path } = occurrence.place;
        for (let length = path.length - 1; length > 0; length -= 1) {
            const found = findDefinitions({ view, path: path.slice(0, length) });
            if (found.length > 0) {
                const rest = writeKeyPath(path.slice(length));
                return found.map((location) => `${idOf(location)} ${rest}`);
            }
        }
    }
    return [];
}

function idOf({ file, range }: Location): string {
    return `${file} ${range.from}`;
}

export function isNamed(
    occurrence: Occurrence,
    { type, name }: Name,
): occurrence is Occurrence & { segment: Name } {
    return occurrence.segment.type === type && occurrence.segment.name === name;
}

/** Finds the uses in one file, as far as the file itself shows that they are the same name. */
export function findOccurrences(
    analysis: Analysis,
    target: Variable | Location | Occurrence,
): Occurrence[] {
    const isOccurrence = "segment" in target;
    const id = isOccurrence ? undefined : idOf(target);
    const known = isOccurrence
        ? target
        : analysis.occurrences.find(({ definitions }) =>
              definitions.some((definition) => idOf(definition) === id),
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

/** The uses of a name in every file. */
export type Uses = {
    name: Name;
    /** By file, only for the ones that have any. */
    occurrences: Map<string, Occurrence[]>;
    /** Every file that was looked at. */
    analyses: Map<string, Analysis>;
};

/**
 * @param newName What it will be renamed to, to also look at the files that already use that
 * @returns `undefined` if there is no name at the offset, or nothing is known about it
 */
export async function findUses(
    snapshot: Snapshot,
    file: string,
    offset: number,
    newName?: string,
): Promise<Uses | undefined> {
    const analysis = await snapshot.analyze(file);
    const target = analysis?.occurrenceAt(offset);
    if (analysis === undefined || target === undefined || target.segment.type === "index") {
        return undefined;
    }
    const name = target.segment;
    const analyses = new Map([[analysis.file, analysis]]);
    if (!isLocal(target, analysis)) {
        await loadProject(snapshot, name, newName, target.definitions, analyses);
    }

    const groups = new NameGroups();
    for (const other of analyses.values()) {
        groups.add(name, other);
    }
    const group = groups.of(target);
    if (group === undefined) {
        return undefined;
    }
    const occurrences = new Map<string, Occurrence[]>();
    for (const [id, other] of analyses) {
        const found = other.occurrences.filter(
            (occurrence) => isNamed(occurrence, name) && groups.of(occurrence) === group,
        );
        if (found.length > 0) {
            occurrences.set(id, found);
        }
    }
    return { name, occurrences, analyses };
}

/** @returns Whether it is a variable that no other file can use, because it is not exported */
function isLocal({ segment, definitions }: Occurrence, { file, variables }: Analysis): boolean {
    return (
        segment.type === "variable" &&
        definitions.every(
            (definition) =>
                definition.file === file &&
                variables.some(
                    ({ range, isExported }) => range.from === definition.range.from && !isExported,
                ),
        )
    );
}

/** Analyzes every file that could have the name. */
async function loadProject(
    snapshot: Snapshot,
    { type, name }: Name,
    newName: string | undefined,
    definitions: readonly Location[],
    analyses: Map<string, Analysis>,
): Promise<void> {
    const sources = await snapshot.list();
    // A file has nothing to do with the others unless it imports one or is imported. The name of a key
    // can be written in several ways, but the one of a variable cannot.
    const queue = sources
        .filter(
            ([, text]) =>
                text.includes("@import") &&
                (type === "key" ||
                    text.includes(name) ||
                    (newName !== undefined && text.includes(newName))),
        )
        .map(([file]) => file);
    queue.push(...definitions.map(({ file }) => file));
    for (const { imports } of analyses.values()) {
        queue.push(...importedFiles(imports));
    }
    const seen = new Set(analyses.keys());
    // This also goes through the ones that are added on the way.
    for (const file of queue) {
        if (seen.has(file)) {
            continue;
        }
        seen.add(file);
        // Each one is kept as soon as it was analyzed, so they do not have to wait for each other.
        // oxlint-disable-next-line no-await-in-loop
        const analysis = await snapshot.analyze(file);
        if (analysis !== undefined) {
            analyses.set(analysis.file, analysis);
            queue.push(...importedFiles(analysis.imports));
        }
    }
}

function importedFiles(imports: Analysis["imports"]): string[] {
    return imports.flatMap(({ file, status }) =>
        file !== undefined && (status === "loaded" || status === "circular") ? file : [],
    );
}

export function toReferences({ occurrences }: Uses): Reference[] {
    return [...occurrences].flatMap(([file, found]) => {
        // Something can be evaluated more than once.
        const references = new Map<number, Reference>();
        for (const { role, range, definitions } of found) {
            if (!references.has(range.from)) {
                const isDefinition = definitions.some(
                    (definition) => idOf(definition) === idOf({ file, range }),
                );
                references.set(range.from, { file, range, role, isDefinition });
            }
        }
        return Array.from(references.values());
    });
}
