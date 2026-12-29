// Compares values with types. `bconfjs` does the comparing.

import type { BlockValue } from "bconfjs";
import { findMismatches, type Mismatch } from "bconfjs/tooling";
import { toSegment, type Path } from "./locate.ts";
import { describeKinds } from "./problems.ts";
import { TypeData, typesInside } from "./type-info.ts";
import type { Kind, TypeInfo } from "./types.ts";
import { KIND_SAMPLES } from "./values.ts";

function typesAlong(type: BlockValue, path: Path): readonly TypeInfo[] {
    return path.reduce<readonly TypeInfo[]>(
        (types, part) => types.flatMap((inner) => typesInside(inner, toSegment(part))),
        [new TypeData(type, true)],
    );
}

/** Checks a value of which only the kind is known, such as the result of `env()`. */
export function checkKinds(type: BlockValue, path: Path, kinds: readonly Kind[]): Mismatch[] {
    const [first = "null"] = kinds;
    return typesAlong(type, path)
        .filter((inner) => !inner.kinds.some((kind) => kinds.includes(kind)))
        .flatMap(({ data }) => findMismatches(KIND_SAMPLES[first], data).slice(0, 1))
        .map(({ expected }) => ({ path: [...path], expected, found: describeKinds(kinds) }));
}
