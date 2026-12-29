// How the values and names of a document look to other code. Reading them only does work for what
// is asked for.

import { FloatValue } from "bconfjs";
import type { VariableRecord } from "./state.ts";
import { TypeData } from "./type-info.ts";
import type {
    ArrayInfo,
    BlockInfo,
    Entry,
    Location,
    Occurrence,
    Range,
    Segment,
    TypeInfo,
    Value,
} from "./types.ts";
import {
    Container,
    Unknown,
    View,
    findAssigned,
    findDefinitions,
    isComplete,
    namesIn,
    resolvePlace,
    type Place,
    type StoredValue,
} from "./values.ts";

/** The evaluation creates one for every part of every path, so it only keeps what it has already. */
export class OccurrenceRecord implements Occurrence {
    readonly role: Occurrence["role"];
    readonly range: Range;
    readonly segment: Segment;
    readonly place: Place;
    readonly variable: VariableRecord | undefined;

    constructor(
        role: Occurrence["role"],
        range: Range,
        segment: Segment,
        place: Place,
        variable: VariableRecord | undefined,
    ) {
        this.role = role;
        this.range = range;
        this.segment = segment;
        this.place = place;
        this.variable = variable;
    }

    get definition(): Location | undefined {
        const { place, variable } = this;
        return variable === undefined
            ? resolvePlace(place).slot?.definition
            : { file: variable.file, range: variable.range };
    }

    get definitions(): Location[] {
        const { place, role, variable } = this;
        if (variable !== undefined) {
            return [{ file: variable.file, range: variable.range }];
        }
        const assigned = role === "declare" || role === "write" ? findAssigned(place) : undefined;
        return assigned === undefined ? findDefinitions(place) : [assigned];
    }

    get entry(): Entry {
        return find(this.place);
    }

    get before(): Entry {
        const { role, place } = this;
        if (role === "read" || role === "export") {
            return this.entry;
        }
        // Every statement has a time of its own.
        const { container, time } = place.view;
        return find({ view: new View(container, time - 1), path: place.path });
    }
}

export class ViewInfo implements BlockInfo {
    readonly kind = "block";
    #view: View;

    constructor(view: View) {
        this.#view = view;
    }

    get isComplete(): boolean {
        return isComplete(this.#view);
    }

    get type(): TypeInfo | undefined {
        const { type } = this.#view.container;
        return type && new TypeData(type.data, type.isComplete);
    }

    keys(): string[] {
        return namesIn(this.#view, "key");
    }

    variables(): string[] {
        return namesIn(this.#view, "variable");
    }

    get(segment: Segment): Entry {
        return find({ view: this.#view, path: [segment] });
    }
}

class ArrayViewInfo implements ArrayInfo {
    readonly kind = "array";
    #view: View;

    constructor(view: View) {
        this.#view = view;
    }

    get length(): number | undefined {
        return this.#view.container.length;
    }

    get(index: number): Entry {
        return find({ view: this.#view, path: [{ type: "index", index }] });
    }
}

/** @param time When to read a block or array that is not a view yet */
export function present(value: StoredValue, time: number = Infinity): Value {
    if (value instanceof Unknown) {
        return { kind: "unknown", kinds: value.kinds, types: value.types };
    }
    if (value instanceof Container) {
        return present(new View(value, time));
    }
    if (value instanceof View) {
        return value.kind === "block" ? new ViewInfo(value) : new ArrayViewInfo(value);
    }
    if (value === null) {
        return { kind: "null", value };
    }
    if (value instanceof FloatValue) {
        return { kind: "float", value };
    }
    switch (typeof value) {
        case "string":
            return { kind: "string", value };
        case "boolean":
            return { kind: "boolean", value };
        default:
            return { kind: "int", value };
    }
}

export function find(place: Place): Entry {
    const { exists, value } = resolvePlace(place);
    return { exists, value: present(value) };
}
