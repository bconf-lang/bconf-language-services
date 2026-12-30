// What has to be the case for a value to be used, and what follows from it. Conditions are only
// compared, and never evaluated: `eq(env("A"), "x")` is something that is met or not.

/** Something that is met or not in one evaluation of a document, which never changes in it. */
export type Condition =
    /** Whether an unknown boolean is `true`, or an unknown value is equal to `value`. */
    | { type: "is"; id: string; value: string | undefined; isMet: boolean }
    | { type: "all"; parts: readonly Condition[]; size: number }
    | { type: "some"; parts: readonly Condition[]; size: number };

type Test = Extract<Condition, { type: "is" }>;

/** More complicated conditions are not compared. */
const MAX_SIZE = 64;
/** How many facts are kept, because every branch in another one adds some. */
const MAX_FACTS = 100;
/** How many choices, and conditions of each, are tried to find out that something cannot be met. */
const MAX_TRIES = 5;

export const ALWAYS: Condition = { type: "all", parts: [], size: 0 };
export const NEVER: Condition = { type: "some", parts: [], size: 0 };

let count = 0;

/** @returns A name that nothing else has */
export function createId(): string {
    count += 1;
    return `#${count}`;
}

/** @returns A condition about which nothing is known */
export function createCondition(): Condition {
    return isTrue(createId());
}

export function isTrue(id: string): Condition {
    return { type: "is", id, value: undefined, isMet: true };
}

export function isEqual(id: string, value: string): Condition {
    return { type: "is", id, value, isMet: true };
}

export function all(...parts: readonly Condition[]): Condition {
    return combine("all", parts);
}

export function some(...parts: readonly Condition[]): Condition {
    return combine("some", parts);
}

function combine(type: "all" | "some", parts: readonly Condition[]): Condition {
    const [decisive, neutral] = type === "all" ? [NEVER, ALWAYS] : [ALWAYS, NEVER];
    const flat: Condition[] = [];
    let size = 0;
    for (const part of parts.flatMap((inner) => (inner.type === type ? inner.parts : [inner]))) {
        if (part === decisive || flat.some((other) => isOpposite(other, part))) {
            return decisive;
        }
        if (part !== neutral && !flat.some((other) => isSame(other, part))) {
            flat.push(part);
            size += part.type === "is" ? 1 : part.size;
        }
        if (size > MAX_SIZE) {
            return createCondition();
        }
    }
    const [first, ...others] = flat;
    return first === undefined
        ? neutral
        : others.length === 0
          ? first
          : { type, parts: flat, size };
}

function isSame(left: Condition, right: Condition): boolean {
    if (left.type !== "is" || right.type !== "is") {
        return left === right;
    }
    return left.id === right.id && left.value === right.value && left.isMet === right.isMet;
}

/**
 * @returns Whether one of them is certainly the case if the other one is not, which is not always
 *   found
 */
function isOpposite(left: Condition, right: Condition): boolean {
    return (
        left.type === "is" &&
        right.type === "is" &&
        left.isMet !== right.isMet &&
        isSame(left, not(right))
    );
}

export function not(condition: Condition): Condition {
    if (condition === ALWAYS || condition === NEVER) {
        return condition === ALWAYS ? NEVER : ALWAYS;
    }
    return condition.type === "is"
        ? { ...condition, isMet: !condition.isMet }
        : {
              type: condition.type === "all" ? "some" : "all",
              parts: condition.parts.map(not),
              size: condition.size,
          };
}

/** What is known to be the case in a part of a document, such as in a branch of a resolver. */
export class Facts {
    /** By the name of what is compared: what it is equal to, and what it is not equal to. */
    #values = new Map<string, { is: string | undefined; isNot: readonly string[] }>();
    #booleans = new Map<string, boolean>();
    /** Lists of conditions of which at least one is met. */
    #choices: readonly (readonly Condition[])[] = [];
    /** What is left of the values that were read where these are the case. */
    readonly narrowed = new WeakMap<object, unknown>();

    /** @returns The facts with one more, or `undefined` if both cannot be the case */
    static with(facts: Facts | undefined, condition: Condition): Facts | undefined {
        const added = new Facts();
        if (facts !== undefined) {
            added.#values = new Map(facts.#values);
            added.#booleans = new Map(facts.#booleans);
            added.#choices = facts.#choices;
        }
        return added.#add(condition) && added.#infer() ? added : undefined;
    }

    /** Adds what is certain in a place where the facts are already the case. */
    static assume(facts: Facts | undefined, condition: Condition): Facts | undefined {
        return condition === ALWAYS ? facts : (Facts.with(facts, condition) ?? facts);
    }

    /** @returns Whether a condition is certainly met or certainly not met */
    decide(condition: Condition): "yes" | "maybe" | "no" {
        const simple = this.#check(condition);
        if (simple !== "maybe" || (condition.type === "is" && this.#choices.length === 0)) {
            return simple;
        }
        const added = Facts.with(this, condition);
        if (added === undefined || added.#isImpossible()) {
            return "no";
        }
        const opposite = Facts.with(this, not(condition));
        return opposite === undefined || opposite.#isImpossible() ? "yes" : "maybe";
    }

    /** @returns Whether nothing that a choice leaves open can be the case, as far as it is tried */
    #isImpossible(): boolean {
        return this.#choices
            .slice(0, MAX_TRIES)
            .some(
                (parts) =>
                    parts.length <= MAX_TRIES &&
                    parts.every((part) => Facts.with(this, part) === undefined),
            );
    }

    #check(condition: Condition): "yes" | "maybe" | "no" {
        if (condition.type === "is") {
            const known = this.#checkTest(condition);
            return known === undefined ? "maybe" : known === condition.isMet ? "yes" : "no";
        }
        const decisive = condition.type === "all" ? "no" : "yes";
        let isDecided = true;
        for (const part of condition.parts) {
            const result = this.#check(part);
            if (result === decisive) {
                return decisive;
            }
            isDecided &&= result !== "maybe";
        }
        return isDecided ? (decisive === "no" ? "yes" : "no") : "maybe";
    }

    #checkTest({ id, value }: Test): boolean | undefined {
        if (value === undefined) {
            return this.#booleans.get(id);
        }
        const known = this.#values.get(id);
        if (known?.is !== undefined) {
            return known.is === value;
        }
        return known?.isNot.includes(value) ? false : undefined;
    }

    /** @returns Whether it can be the case */
    #add(condition: Condition): boolean {
        if (condition.type === "all") {
            return condition.parts.every((part) => this.#add(part));
        }
        const known = this.#check(condition);
        if (known !== "maybe") {
            return known === "yes";
        }
        if (this.#values.size + this.#booleans.size + this.#choices.length >= MAX_FACTS) {
            return true;
        }
        if (condition.type === "some") {
            this.#choices = [...this.#choices, condition.parts];
            return true;
        }
        const { id, value, isMet } = condition;
        if (value === undefined) {
            this.#booleans.set(id, isMet);
        } else {
            const { isNot } = this.#values.get(id) ?? { isNot: [] };
            this.#values.set(
                id,
                isMet ? { is: value, isNot } : { is: undefined, isNot: [...isNot, value] },
            );
        }
        return true;
    }

    /** Uses up the choices that have only one condition left. Returns whether all have one. */
    #infer(): boolean {
        for (let isDone = false; !isDone;) {
            isDone = true;
            const choices = this.#choices;
            this.#choices = [];
            const open: (readonly Condition[])[] = [];
            for (const parts of choices) {
                const results = parts.map((part) => this.#check(part));
                if (results.includes("yes")) {
                    continue;
                }
                const left = parts.filter((_, index) => results[index] === "maybe");
                const [only, ...others] = left;
                if (only === undefined) {
                    return false;
                }
                if (others.length > 0) {
                    open.push(left);
                } else if (this.#add(only)) {
                    isDone = false;
                } else {
                    return false;
                }
            }
            this.#choices = [...this.#choices, ...open];
        }
        return true;
    }
}
