/* oxlint-disable no-await-in-loop -- files are analyzed in a chosen order */
import { describe, expect, test } from "vitest";
import { Workspace, type Analysis, type FileHost, type FileResult } from "@bconf/language-service";
import { APP, createHost, listProblems, readPath, show } from "../test/helpers.ts";

const MID = "file:///mid.bconf";
const LEAF = "file:///leaf.bconf";
const REMOTE = "https://example.com/x.bconf";

const CHAIN = {
    [APP]: '...@import "./mid.bconf"',
    [MID]: '...@import "./leaf.bconf"',
    [LEAF]: "a = 1",
};

/** A host with files that can change, which counts how often it is asked. */
function createFiles(files: Record<string, string>): {
    sources: Map<string, string>;
    reads: string[];
    workspace: Workspace;
} {
    const sources = new Map(Object.entries(files));
    const reads: string[] = [];
    const host: FileHost = {
        read: (file): FileResult => {
            reads.push(file);
            const source = sources.get(file);
            return source === undefined ? { status: "not-found" } : { status: "loaded", source };
        },
    };
    return { sources, reads, workspace: new Workspace(host) };
}

async function analyze(workspace: Workspace, file = APP): Promise<Analysis> {
    const analysis = await workspace.analyze(file);
    expect(analysis).toBeDefined();
    return analysis!;
}

async function valuesOf(workspace: Workspace, file = APP): Promise<unknown> {
    return show((await analyze(workspace, file)).root);
}

const errorsOf = (analysis: Analysis): string[] =>
    listProblems(analysis).filter((problem) => problem.startsWith("error"));

describe("files", () => {
    test("uses the open text instead of the one of the host", async () => {
        const { workspace, reads } = createFiles(CHAIN);
        workspace.open(LEAF, "a = 2");
        expect(await valuesOf(workspace)).toEqual({ a: 2 });
        expect(reads).not.toContain(LEAF);
    });

    test("can open a file that the host does not have", async () => {
        const { workspace } = createFiles({});
        workspace.open(APP, "a = 1");
        expect(await valuesOf(workspace)).toEqual({ a: 1 });
    });

    test("resolves to undefined for a file that cannot be loaded", async () => {
        const { workspace } = createFiles({});
        expect(await workspace.analyze(APP)).toBeUndefined();
    });

    test("gives a closed file back to the host", async () => {
        const { workspace } = createFiles(CHAIN);
        workspace.open(LEAF, "a = 2");
        await analyze(workspace);
        expect(workspace.close(LEAF).toSorted()).toEqual([APP, LEAF, MID]);
        expect(await valuesOf(workspace)).toEqual({ a: 1 });
    });

    test("forgets a closed file that the host does not have", async () => {
        const { workspace } = createFiles({});
        workspace.open(APP, "a = 1");
        await analyze(workspace);
        workspace.close(APP);
        expect(await workspace.analyze(APP)).toBeUndefined();
    });

    test("returns the file and everything that imports it", async () => {
        const { workspace } = createFiles(CHAIN);
        await analyze(workspace);
        expect(workspace.open(LEAF, "a = 2").toSorted()).toEqual([APP, LEAF, MID]);
        await analyze(workspace);
        expect(workspace.open(MID, "b = 2").toSorted()).toEqual([APP, MID]);
        await analyze(workspace);
        expect(workspace.open(APP, "c = 3")).toEqual([APP]);
    });

    test("knows the imports of a file that nothing was analyzed for again", async () => {
        const { workspace } = createFiles(CHAIN);
        await analyze(workspace);
        workspace.open(LEAF, "a = 2");
        expect(workspace.open(LEAF, "a = 3").toSorted()).toEqual([APP, LEAF, MID]);
    });

    test("no longer depends on a file that is not imported anymore", async () => {
        const { workspace } = createFiles(CHAIN);
        workspace.open(APP, CHAIN[APP]);
        await analyze(workspace);
        workspace.open(APP, "b = 1");
        const analysis = await analyze(workspace);
        expect(workspace.open(LEAF, "a = 2")).not.toContain(APP);
        expect(await analyze(workspace)).toBe(analysis);
    });

    test("returns nothing for an open file that the host changed", async () => {
        const { workspace } = createFiles(CHAIN);
        workspace.open(LEAF, "a = 2");
        const analysis = await analyze(workspace);
        expect(workspace.refresh(LEAF)).toEqual([]);
        expect(await analyze(workspace)).toBe(analysis);
    });

    test("reads a refreshed file again", async () => {
        const { workspace, sources } = createFiles(CHAIN);
        await analyze(workspace);
        sources.set(LEAF, "a = 2");
        expect(workspace.refresh(LEAF).toSorted()).toEqual([APP, LEAF, MID]);
        expect(await valuesOf(workspace)).toEqual({ a: 2 });
    });

    test("reads every file again without an argument to refresh", async () => {
        const { workspace, sources } = createFiles(CHAIN);
        const before = await analyze(workspace);
        sources.set(LEAF, "a = 2");
        expect(workspace.refresh()).toEqual(expect.arrayContaining([APP, MID]));
        expect(await analyze(workspace)).not.toBe(before);
        expect(await valuesOf(workspace)).toEqual({ a: 2 });
    });

    test("keeps an analysis if every file is still the same after a refresh", async () => {
        const { workspace, sources, reads } = createFiles(CHAIN);
        const before = await analyze(workspace);
        reads.length = 0;
        workspace.refresh();
        expect(await analyze(workspace)).toBe(before);
        expect(reads.toSorted()).toEqual([APP, LEAF, MID]);

        sources.set(LEAF, "a = 2");
        workspace.refresh();
        // The first one only reads its own files, which does not hide the change from the other.
        expect(await valuesOf(workspace, LEAF)).toEqual({ a: 2 });
        expect(await valuesOf(workspace)).toEqual({ a: 2 });
    });

    test("keeps an analysis while nothing changed", async () => {
        const { workspace, reads } = createFiles(CHAIN);
        const first = await analyze(workspace);
        workspace.open("file:///other.bconf", "b = 1");
        expect(await analyze(workspace)).toBe(first);
        await analyze(workspace, LEAF);
        expect(reads).toEqual([APP, MID, LEAF]);
    });

    test("an analysis does not change afterwards", async () => {
        const { workspace } = createFiles(CHAIN);
        const before = await analyze(workspace);
        workspace.open(LEAF, "a = 2");
        const after = await analyze(workspace);
        expect(show(before.root)).toEqual({ a: 1 });
        expect(show(after.root)).toEqual({ a: 2 });
    });

    test("notices a file that appears later", async () => {
        const { workspace, sources } = createFiles({ [APP]: CHAIN[APP] });
        const before = await analyze(workspace);
        expect(before.imports.map(({ status }) => status)).toEqual(["not-found"]);
        expect(errorsOf(before)).toEqual(['error eval.file-load-failed "./mid.bconf"']);

        sources.set(MID, "a = 1");
        expect(workspace.refresh(MID).toSorted()).toEqual([APP, MID]);
        const after = await analyze(workspace);
        expect(after.problems).toEqual([]);
        expect(show(after.root)).toEqual({ a: 1 });
    });

    test("notices a missing file that is opened", async () => {
        const { workspace } = createFiles({ [APP]: CHAIN[APP] });
        await analyze(workspace);
        expect(workspace.open(MID, "a = 1").toSorted()).toEqual([APP, MID]);
        expect(await valuesOf(workspace)).toEqual({ a: 1 });
    });
});

describe("host", () => {
    test.each([
        ["throws", { read: fail }],
        ["rejects", { read: async (): Promise<FileResult> => fail() }],
    ])("that %s has the same effect as not-found", async (_, host) => {
        const workspace = new Workspace(host);
        expect(await workspace.analyze(LEAF)).toBeUndefined();
        workspace.open(APP, CHAIN[APP]);
        const analysis = await analyze(workspace);
        expect(analysis.imports.map(({ status }) => status)).toEqual(["not-found"]);
    });

    test("is asked again after a refresh if it failed", async () => {
        let isBroken = true;
        const workspace = new Workspace({
            read: (): FileResult => (isBroken ? fail() : { status: "loaded", source: "a = 1" }),
        });
        expect(await workspace.analyze(APP)).toBeUndefined();
        isBroken = false;
        workspace.refresh(APP);
        expect(await valuesOf(workspace)).toEqual({ a: 1 });
    });

    test("can be async", async () => {
        const files: Record<string, string> = CHAIN;
        const workspace = new Workspace({
            read: async (file): Promise<FileResult> => ({ status: "loaded", source: files[file]! }),
        });
        expect(await valuesOf(workspace)).toEqual({ a: 1 });
    });

    test("is asked once by calls at the same time", async () => {
        const { workspace, reads } = createFiles(CHAIN);
        const all = await Promise.all(
            [APP, MID, LEAF, APP, APP].map((file) => workspace.analyze(file)),
        );
        expect(all[3]).toBe(all[0]);
        expect(all[4]).toBe(all[0]);
        expect(reads).toEqual([APP, MID, LEAF]);
    });

    test.each([
        ["opened", (workspace: Workspace): string[] => workspace.open(APP, "a = 2"), { a: 2 }],
        ["refreshed", (workspace: Workspace): string[] => workspace.refresh(APP), { a: 3 }],
    ])("is waited for while a file is %s", async (_, change, expected) => {
        const waiting = deferred<FileResult>();
        const asked = deferred<boolean>();
        let count = 0;
        const workspace = new Workspace({
            read: (): FileResult | Promise<FileResult> => {
                count += 1;
                asked.resolve(true);
                return count === 1 ? waiting.promise : { status: "loaded", source: "a = 3" };
            },
        });
        const analysis = workspace.analyze(APP);
        await asked.promise;
        change(workspace);
        waiting.resolve({ status: "loaded", source: "a = 1" });
        expect(show((await analysis)!.root)).toEqual(expected);
    });

    test("never has an error for a file that needs permission", async () => {
        const workspace = new Workspace({ read: (): FileResult => ({ status: "not-allowed" }) });
        workspace.open(APP, `$x = @import "${REMOTE}"\nb = $x.key\nc = $x.$v\nd = 1`);
        const analysis = await analyze(workspace);
        expect(analysis.imports.map(({ status, file }) => [status, file])).toEqual([
            ["not-allowed", REMOTE],
        ]);
        expect(analysis.problems.map(({ code }) => code)).toEqual(["import.not-loaded"]);
        expect(["info", "warning"]).toContain(analysis.problems[0]!.severity);
        expect(analysis.get(readPath("b")).value.kind).toBe("unknown");
        expect(analysis.get(readPath("c")).value.kind).toBe("unknown");
        expect(show(analysis.get(readPath("d")).value)).toBe(1);
    });

    test("does not know the keys after a spread of a file that needs permission", async () => {
        const workspace = new Workspace({ read: (): FileResult => ({ status: "not-allowed" }) });
        workspace.open(APP, `...@import "${REMOTE}"`);
        const { root } = await analyze(workspace);
        expect(root.isComplete).toBe(false);
        expect(root.get({ type: "key", name: "a" }).exists).toBe("maybe");
    });

    describe("with a redirect", () => {
        const OLD = "file:///old/x.bconf";
        const NEW = "file:///new/x.bconf";

        function createRedirect(): { sources: Map<string, string>; workspace: Workspace } {
            const sources = new Map([
                [NEW, '...@import "./y.bconf"'],
                ["file:///new/y.bconf", "a = 1"],
            ]);
            const workspace = new Workspace({
                read: (file): FileResult => {
                    const target = file === OLD ? NEW : file;
                    const source = sources.get(target);
                    return source === undefined
                        ? { status: "not-found" }
                        : { status: "loaded", source, file: target };
                },
            });
            workspace.open(APP, `...@import "${OLD}"`);
            return { sources, workspace };
        }

        test("resolves paths against the final URL", async () => {
            const { workspace } = createRedirect();
            const analysis = await analyze(workspace);
            expect(analysis.imports.map(({ file }) => file)).toEqual([NEW]);
            expect(show(analysis.root)).toEqual({ a: 1 });
        });

        test("uses the open text of the file that it leads to", async () => {
            const { workspace } = createRedirect();
            await analyze(workspace);
            expect(workspace.open(NEW, "a = 2")).toContain(APP);
            expect(await valuesOf(workspace)).toEqual({ a: 2 });
        });

        test("reads the file that it leads to again after a refresh", async () => {
            const { workspace, sources } = createRedirect();
            await analyze(workspace);
            sources.set(NEW, "a = 3");
            expect(workspace.refresh(NEW)).toContain(APP);
            expect(await valuesOf(workspace)).toEqual({ a: 3 });
        });
    });
});

describe("imports", () => {
    const A = "file:///a.bconf";
    const B = "file:///b.bconf";
    const C = "file:///c.bconf";

    test("a file cannot import itself", async () => {
        const { workspace } = createFiles({ [A]: load("a") });
        const analysis = await analyze(workspace, A);
        expect(analysis.imports.map(({ status }) => status)).toEqual(["circular"]);
        expect(errorsOf(analysis)).toEqual(['error eval.circular-file "./a.bconf"']);
    });

    test.each([
        ["two files", { [A]: load("b"), [B]: load("a") }],
        ["three files", { [A]: load("b"), [B]: load("c"), [C]: load("a") }],
    ])("reports a cycle of %s in each, in any order", async (_, files) => {
        const names = Object.keys(files);
        for (const order of [names, names.toReversed()]) {
            const { workspace } = createFiles(files);
            for (const file of order) {
                const analysis = await analyze(workspace, file);
                expect(analysis.problems.map(({ code }) => code)).toEqual(["eval.circular-file"]);
                expect(analysis.imports.map(({ status }) => status)).toEqual(["circular"]);
            }
        }
    });

    test("finishes when files of a cycle are analyzed at the same time", async () => {
        const { workspace } = createFiles({ [A]: load("b"), [B]: load("a") });
        const all = await Promise.all([A, B, A].map((file) => workspace.analyze(file)));
        expect(all.map((analysis) => analysis!.problems.length)).toEqual([1, 1, 1]);
    });

    test.each([A, B, C])("clears a cycle everywhere once %s breaks it", async (broken) => {
        const files = { [A]: load("b"), [B]: load("c"), [C]: load("a") };
        const { workspace } = createFiles(files);
        for (const file of [A, B, C]) {
            await analyze(workspace, file);
        }
        expect(workspace.open(broken, "x = 1").toSorted()).toEqual([A, B, C]);
        for (const file of [A, B, C]) {
            const analysis = await analyze(workspace, file);
            expect(analysis.problems).toEqual([]);
            expect(show(analysis.root)).toEqual({ x: 1 });
        }
    });

    test("finds a cycle that an edit closes", async () => {
        const { workspace } = createFiles({ [A]: load("b"), [B]: "x = 1" });
        await analyze(workspace, A);
        await analyze(workspace, B);
        workspace.open(B, load("a"));
        for (const file of [A, B]) {
            expect((await analyze(workspace, file)).problems.map(({ code }) => code)).toEqual([
                "eval.circular-file",
            ]);
        }
    });

    test("a file that two files import is not a cycle", async () => {
        const { workspace } = createFiles({
            [APP]: `${load("a")}\n${load("b")}`,
            [A]: load("c"),
            [B]: load("c"),
            [C]: "x = 1",
        });
        expect((await analyze(workspace)).problems).toEqual([]);
        for (const file of [A, B, C]) {
            expect((await analyze(workspace, file)).problems).toEqual([]);
        }
    });

    test("a file that is imported twice is not a cycle", async () => {
        const { workspace } = createFiles({ [APP]: `${load("a")}\n${load("a")}`, [A]: "x = 1" });
        expect((await analyze(workspace)).problems).toEqual([]);
    });

    test("an optional import of a missing file adds nothing", async () => {
        const source =
            '$local = { port = 8080; ...@import "./leaf.bconf" { optional } }\nport = $local.port';
        const { workspace, sources } = createFiles({ [APP]: source });
        const before = await analyze(workspace);
        expect(errorsOf(before)).toEqual([]);
        expect(before.root.isComplete).toBe(true);
        expect(show(before.get(readPath("port")).value)).toBe(8080);

        sources.set(LEAF, "port = 1");
        expect(workspace.refresh(LEAF).toSorted()).toEqual([APP, LEAF]);
        expect(show((await analyze(workspace)).get(readPath("port")).value)).toBe(1);
    });

    test("an optional import of a file that imports itself is still an error", async () => {
        const { workspace } = createFiles({ [A]: '...@import "./a.bconf" { optional }' });
        expect(errorsOf(await analyze(workspace, A))).toHaveLength(1);
    });
});

function load(name: string): string {
    return `...@import "./${name}.bconf"`;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve: (value: T) => void = fail;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function fail(): never {
    throw new Error("Cannot read");
}

test("what is reported about files in a cycle does not depend on the order", async () => {
    const files = {
        "a.bconf": '$b = @import "./b.bconf"\nk = 1\nx = $b.missing',
        "b.bconf": '$a = @import "./a.bconf"\nm = 1\nx = $a.missing',
    };
    const names = ["file:///a.bconf", "file:///b.bconf"];
    const results = await Promise.all(
        [names, names.toReversed()].map(async (order) => {
            const workspace = new Workspace(createHost(files));
            const found = new Map<string, string[]>();
            for (const file of order) {
                found.set(file, listProblems((await workspace.analyze(file))!));
            }
            return names.map((file) => found.get(file));
        }),
    );
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.map((found) => found?.[0])).toEqual([
        'error eval.circular-file "./b.bconf"',
        'error eval.circular-file "./a.bconf"',
    ]);
});

test("many files that all import each other are analyzed quickly", { timeout: 5000 }, async () => {
    const count = 30;
    const files = Object.fromEntries(
        Array.from({ length: count }, (_, file) => [
            `f${file}.bconf`,
            Array.from({ length: count }, (__, i) => `a${i} = @import "./f${i}.bconf"`).join("\n"),
        ]),
    );
    const workspace = new Workspace(createHost(files));
    expect((await workspace.analyze("file:///f0.bconf"))?.problems).toHaveLength(count);
});

test("an analysis waits for files that are read again", async () => {
    const reads: { file: string; resolve: (result: FileResult) => void }[] = [];
    const workspace = new Workspace({
        read: (file): Promise<FileResult> => {
            const { promise, resolve } = deferred<FileResult>();
            reads.push({ file, resolve });
            return promise;
        },
    });
    workspace.open(APP, `${load("mid")}\n${load("leaf")}`);
    workspace.open(MID, load("leaf"));
    const first = workspace.analyze(APP);
    reads[0]?.resolve({ status: "loaded", source: "a = 1" });
    expect(show((await first)!.root)).toEqual({ a: 1 });

    workspace.refresh();
    const second = Promise.all([APP, MID].map((file) => workspace.analyze(file)));
    expect(reads.map(({ file }) => file)).toEqual([LEAF, LEAF]);
    reads[1]?.resolve({ status: "loaded", source: "a = 2" });
    expect((await second).map((analysis) => show(analysis!.root))).toEqual([{ a: 2 }, { a: 2 }]);
});

test("imports that are nested too deeply are not loaded", async () => {
    const workspace = new Workspace({
        read: (file): FileResult => {
            const next = Number(/\d+/.exec(file)?.[0]) + 1;
            const source = `a = ${"[".repeat(200)}@import "./f${next}.bconf"${"]".repeat(200)}`;
            return { status: "loaded", source };
        },
    });
    const analysis = await workspace.analyze("file:///f0.bconf");
    expect(analysis?.imports.map(({ status }) => status)).toEqual(["loaded"]);
});

test("a file that takes forever to read does not block the others", async () => {
    const workspace = new Workspace({
        read: (): Promise<FileResult> => new Promise(() => {}),
    });
    void workspace.analyze("file:///slow.bconf");
    workspace.open(APP, "a = 1");
    expect((await workspace.analyze(APP))?.problems).toEqual([]);
});

test("a redirect is read again after a refresh of the file that was imported", async () => {
    let source = "a = 1";
    const workspace = new Workspace({
        read: (): FileResult => ({ status: "loaded", source, file: "https://example.com/v1" }),
    });
    const latest = "https://example.com/latest";
    await workspace.analyze(latest);
    source = "a = 2";
    workspace.refresh(latest);
    expect((await workspace.analyze(latest))?.source).toBe(source);
});

test("a redirect to an open file is read again after a refresh of that file", async () => {
    let result: FileResult = { status: "loaded", source: "a = 1", file: LEAF };
    const workspace = new Workspace({ read: (): FileResult => result });
    workspace.open(LEAF, "a = 2");
    workspace.open(APP, '...@import "./old.bconf"');
    expect((await workspace.analyze(APP))?.problems).toEqual([]);

    result = { status: "not-found" };
    expect(workspace.refresh(LEAF)).toContain(APP);
    expect(listProblems((await workspace.analyze(APP))!)).toEqual([
        'error eval.file-load-failed "./old.bconf"',
    ]);
});
