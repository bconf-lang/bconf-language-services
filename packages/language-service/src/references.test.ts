import { describe, expect, test } from "vitest";
import { Workspace, type FileHost, type FileResult, type Location } from "@bconf/language-service";
import {
    applyEdits,
    findReferences,
    findRenameEdits,
    type RenameResult,
} from "@bconf/language-service/editor";
import { createHost } from "../test/helpers.ts";

type Files = Record<string, string>;

const ROOT = "file:///";

/** @returns The files without the mark, and where it was. It is `‸` in one of the files. */
function readMark(marked: Files): { files: Files; file: string; offset: number } {
    const [name, text] = Object.entries(marked).find(([, source]) => source.includes("‸"))!;
    const offset = text.indexOf("‸");
    return { files: { ...marked, [name]: text.replace("‸", "") }, file: ROOT + name, offset };
}

function createProject(files: Files, host: Partial<FileHost> = {}): Workspace {
    return new Workspace({
        ...createHost(files),
        list: () => Object.keys(files).map((name) => ROOT + name),
        ...host,
    });
}

/** @returns The files with every use in brackets */
async function findAll(marked: Files | string, host?: Partial<FileHost>): Promise<unknown> {
    const isOne = typeof marked === "string";
    const { files, file, offset } = readMark(isOne ? { "a.bconf": marked } : marked);
    const references = await findReferences(createProject(files, host), file, offset);
    if (references === undefined) {
        return undefined;
    }
    const result = Object.fromEntries(
        Object.entries(files).map(([name, source]) => [
            name,
            applyEdits(
                source,
                references
                    .filter((reference) => reference.file === ROOT + name)
                    .toSorted((left, right) => left.range.from - right.range.from)
                    .map(({ range }) => ({
                        range,
                        text: `<${source.slice(range.from, range.to)}>`,
                    })),
            ),
        ]),
    );
    return isOne ? result["a.bconf"] : result;
}

/** @returns The files afterwards, or why it was refused */
async function rename(
    marked: Files | string,
    to: string,
    host?: Partial<FileHost>,
): Promise<unknown> {
    const isOne = typeof marked === "string";
    const { files, file, offset } = readMark(isOne ? { "a.bconf": marked } : marked);
    const result = await findRenameEdits(createProject(files, host), file, offset, to);
    if (result.status === "refused") {
        return describeRefusal(result, files);
    }
    const after = { ...files };
    for (const { file: changed, source, edits } of result.files) {
        after[changed.slice(ROOT.length)] = applyEdits(source, edits);
    }
    return isOne ? after["a.bconf"] : after;
}

function describeRefusal(
    { reason, place }: Extract<RenameResult, { status: "refused" }>,
    files: Files,
): string {
    const show = ({ file, range }: Location): string => {
        const before = files[file.slice(ROOT.length)]!.slice(0, range.from);
        return ` ${file.slice(ROOT.length)}:${before.split("\n").length}`;
    };
    return `refused: ${reason}${place ? show(place) : ""}`;
}

const LIB = '$host = "a"\n@export { $host }';

describe("references in one file", () => {
    test("finds a variable, but not one that shadows it", async () => {
        expect(await findAll("$p = 1\ns = {\n    $p = $‸p\n    x = $p\n}\ny = $p")).toBe(
            "<$p> = 1\ns = {\n    $p = <$p>\n    x = $p\n}\ny = <$p>",
        );
    });

    test("finds a key in paths, strings and copies", async () => {
        const source = '$b = { "port" = 1 }\nc = { ...$b }\nd = ref("c.‸port")\ne = $b.port';
        expect(await findAll(source)).toBe(
            '$b = { <"port"> = 1 }\nc = { ...$b }\nd = ref("c.<port>")\ne = $b.<port>',
        );
    });

    test("does not mix up a key with one that a spread brings", async () => {
        const read = '\nx = ref("c.port")\ny = $b.port';
        const [before, after] = ["c = { port = 2; ...$b }", "c = { ...$b; port = 2 }"];
        // A key that is read is the one that has the value.
        expect(await findAll(`$b = { ‸port = 1 }\n${before}${read}`)).toBe(
            `$b = { <port> = 1 }\n${before}\nx = ref("c.<port>")\ny = $b.<port>`,
        );
        expect(await findAll(`$b = { port = 1 }\n${before.replace("p", "‸p")}${read}`)).toBe(
            `$b = { port = 1 }\n${before.replace("port", "<port>")}${read}`,
        );
        expect(await findAll(`$b = { ‸port = 1 }\n${after}${read}`)).toBe(
            `$b = { <port> = 1 }\n${after}\nx = ref("c.port")\ny = $b.<port>`,
        );
        expect(await findAll(`$b = { port = 1 }\n${after.replace("port", "‸port")}${read}`)).toBe(
            `$b = { port = 1 }\n${after.replace("port", "<port>")}\nx = ref("c.<port>")\ny = $b.port`,
        );
    });

    test("does not mix up a key of a copy that is set again", async () => {
        const source =
            '$b = { l = { cpu = 1 } }\nc = $b\nc.l.cpu = 2\nx = ref("c.l.cpu")\ny = $b.l.cpu';
        expect(await findAll(source.replace("cpu = 2", "‸cpu = 2"))).toBe(
            source.replace("cpu = 2", "<cpu> = 2").replace('c.l.cpu"', 'c.l.<cpu>"'),
        );
        // The statement uses the block that is already there, and does not set it.
        expect(await findAll(source.replace("{ l", "{ ‸l"))).toBe(
            source.replace("{ l =", "{ <l> =").replaceAll(/([cb])\.l\./g, "$1.<l>."),
        );
    });

    test("finds a key that is set more than once in a block", async () => {
        expect(await findAll('‸p = 1\np = 2\np ?= 3\nx = ref("p")')).toBe(
            '<p> = 1\n<p> = 2\n<p> ?= 3\nx = ref("<p>")',
        );
        expect(await findAll('$b = { p = 1 }\nc = { ...$b; ‸p ?= 3 }\nx = ref("c.p")')).toBe(
            '$b = { p = 1 }\nc = { ...$b; <p> ?= 3 }\nx = ref("c.p")',
        );
    });

    test("does not mix up keys of other blocks", async () => {
        expect(await findAll('a.‸port = 1\nb.port = 2\nc = ref("a.port")')).toBe(
            'a.<port> = 1\nb.port = 2\nc = ref("a.<port>")',
        );
    });

    test("finds the keys in every branch of a resolver", async () => {
        const expected =
            '$c = (eq(env("E"), "p") => { <port> = 1 } | { <port> = 2 })\nx = $c.<port>';
        const source = expected.replaceAll(/[<>](?=port| =|$)/g, "");
        for (const index of [...source.matchAll(/port/g)].map((match) => match.index)) {
            // oxlint-disable-next-line no-await-in-loop
            expect(await findAll(`${source.slice(0, index)}‸${source.slice(index)}`)).toBe(
                expected,
            );
        }
    });

    test("follows what may be one of a few blocks", async () => {
        const c = '$c = (eq(env("E"), "p") => { port = 1 } | { port = 2 })';
        const found = c.replaceAll("port", "<port>");
        expect(await findAll(`${c}\n$c.‸port = 3\nx = $c.port`)).toBe(
            `${c}\n$c.<port> = 3\nx = $c.<port>`,
        );
        expect(await findAll(`${c}\na = { ...$c }\nx = ref("a.‸port")`)).toBe(
            `${found}\na = { ...$c }\nx = ref("a.<port>")`,
        );
        expect(await findAll(`${c}\na = { ...$c; port = 4 }\nx = ref("a.‸port")`)).toBe(
            `${c}\na = { ...$c; <port> = 4 }\nx = ref("a.<port>")`,
        );
    });

    test("finds what is read from the same unknown value", async () => {
        expect(await findAll("$c = custom()\nx = $c.a.‸b\ny = $c.a.b\nz = $c.b")).toBe(
            "$c = custom()\nx = $c.a.<b>\ny = $c.a.<b>\nz = $c.b",
        );
    });

    test("finds nothing without a name", async () => {
        expect(await findAll("a = 1‸0")).toBeUndefined();
        expect(await findAll("a = $no‸pe")).toBeUndefined();
        expect(await findAll("a = [1]\na[‸0] = 2")).toBeUndefined();
    });

    test("does not take forever for values that refer to each other", async () => {
        const lines = Array.from(
            { length: 60 },
            (_, i) => `$x${i + 1} = { ...(b($x${i}) => $x${i} | { k = $x${i} }); ...$y }`,
        );
        const source = `$y = (c() => {} | {})\n$x0 = { a = 1 }\n${lines.join("\n")}\nz = $x60.k.k.‸a`;
        const start = performance.now();
        await findAll(source);
        expect(performance.now() - start).toBeLessThan(1000);
    });
});

describe("references in other files", () => {
    test("finds a variable that is exported", async () => {
        const files = {
            "lib.bconf": LIB.replace("$host }", "$ho‸st }"),
            "app.bconf": '$l = @import "./lib.bconf"\nx = $l.$host\n$host = 1',
            "other.bconf": "$host = 1\nx = $host",
        };
        expect(await findAll(files)).toEqual({
            "lib.bconf": '<$host> = "a"\n@export { <$host> }',
            "app.bconf": '$l = @import "./lib.bconf"\nx = $l.<$host>\n$host = 1',
            "other.bconf": "$host = 1\nx = $host",
        });
    });

    test("finds a key through another file", async () => {
        const files = {
            "lib.bconf": "port = 1",
            "mid.bconf": '...@import "./lib.bconf"',
            "app.bconf": '$m = @import "./mid.bconf"\nx = $m.‸port',
            "side.bconf": 'port = 3\n...@import "./mid.bconf"',
        };
        expect(await findAll(files)).toEqual({
            "lib.bconf": "<port> = 1",
            "mid.bconf": '...@import "./lib.bconf"',
            "app.bconf": '$m = @import "./mid.bconf"\nx = $m.<port>',
            "side.bconf": 'port = 3\n...@import "./mid.bconf"',
        });
    });

    test("finds the variable in each file that could be imported", async () => {
        const app =
            '$c = (eq(env("E"), "p") => @import "./p.bconf" | @import "./d.bconf")\nx = $c.‸$host';
        const found = '<$host> = "a"\n@export { <$host> }';
        expect(await findAll({ "p.bconf": LIB, "d.bconf": LIB, "app.bconf": app })).toEqual({
            "p.bconf": found,
            "d.bconf": found,
            "app.bconf": app.replace("‸$host", "<$host>"),
        });
    });

    test("only reads the project if another file can use the name", async () => {
        let count = 0;
        const list = (): string[] => {
            count += 1;
            return [];
        };
        await findAll("$a = 1\nx = $‸a", { list });
        expect(count).toBe(0);
        await findAll("‸a = 1", { list });
        expect(count).toBe(1);
    });

    test("uses the text of open files, and works if the project cannot be listed", async () => {
        const workspace = createProject(
            { "lib.bconf": LIB },
            {
                list: () => {
                    throw new Error("no");
                },
            },
        );
        workspace.open(`${ROOT}app.bconf`, '$l = @import "./lib.bconf"\nx = $l.$host');
        const references = await findReferences(workspace, `${ROOT}lib.bconf`, 1);
        expect(references?.map(({ file }) => file)).toEqual([
            `${ROOT}lib.bconf`,
            `${ROOT}lib.bconf`,
            `${ROOT}app.bconf`,
        ]);
    });
});

describe("rename", () => {
    test("renames a variable in every file, with or without its `$`", async () => {
        const files = {
            "lib.bconf": `‸${LIB}`,
            "app.bconf": '$l = @import "./lib.bconf"\nx = "${$l.$host}!"',
        };
        const expected = {
            "lib.bconf": '$name = "a"\n@export { $name }',
            "app.bconf": '$l = @import "./lib.bconf"\nx = "${$l.$name}!"',
        };
        expect(await rename(files, "$name")).toEqual(expected);
        expect(await rename(files, "name")).toEqual(expected);
    });

    test("renames a key, also in the paths of `ref()` and `defined()`", async () => {
        expect(
            await rename("s = { ‸port = 1 }\nx = ref(\"s.port\")\ny = defined('s.port')", "listen"),
        ).toBe("s = { listen = 1 }\nx = ref(\"s.listen\")\ny = defined('s.listen')");
        expect(await rename('$a = 1\nx = ref("$‸a")', "b")).toBe('$b = 1\nx = ref("$b")');
    });

    test.each([
        ["my port", `s = { "my port" = 1 }\nx = ref("s.'my port'")\ny = ref('s."my port"')`],
        ["a.b", `s = { "a.b" = 1 }\nx = ref("s.'a.b'")\ny = ref('s."a.b"')`],
        ["it's", `s = { "it's" = 1 }\nx = ref("s.\\"it's\\"")\ny = ref('s."it\\u0027s"')`],
        ['"${x}\\', undefined],
        ["a\tb", undefined],
    ])("quotes %s where it has to", async (name, expected) => {
        const source = `s = { ‸port = 1 }\nx = ref("s.port")\ny = ref('s.port')`;
        const result = (await rename(source, name)) as string;
        if (expected !== undefined) {
            expect(result).toBe(expected);
        }
        const workspace = createProject({ "a.bconf": result });
        const analysis = (await workspace.analyze(`${ROOT}a.bconf`))!;
        expect(analysis.problems).toEqual([]);
        for (const path of ["x", "y"]) {
            expect(analysis.get([{ type: "key", name: path }]).value).toMatchObject({ value: 1 });
        }
        const s = analysis.get([{ type: "key", name: "s" }]).value;
        expect(s.kind === "block" && s.keys()).toEqual([name]);
    });

    test("keeps the quotes of a key, and reads the ones in the new name", async () => {
        expect(await rename("'‸a b' = 1", "c")).toBe("'c' = 1");
        expect(await rename('‸a = 1\n"a" = 2', '"b c"')).toBe('"b c" = 1\n"b c" = 2');
    });

    test("leaves names alone that are put together from values", async () => {
        const source = '$n = "po"\n‸port = 1\n"${$n}rt" = 2\nx = ref("${$n}rt")\ny = ref("port")';
        expect(await rename(source, "p")).toBe(
            '$n = "po"\np = 1\n"${$n}rt" = 2\nx = ref("${$n}rt")\ny = ref("p")',
        );
        expect(await rename('$n = "a"\n"‸${$n}" = 1', "b")).toMatch(/^refused: There is no key/);
    });

    test("renames what is certain if there are other possible uses", async () => {
        const files = {
            "prod.bconf": `‸${LIB}`,
            "app.bconf": '$c = @import "./${env("E")}.bconf"\nx = $c.$host',
        };
        expect(await rename(files, "name")).toEqual({
            "prod.bconf": '$name = "a"\n@export { $name }',
            "app.bconf": files["app.bconf"],
        });
        expect(await rename('$a = 1\nx = $‸a\ny = "${$a', "b")).toBe('$b = 1\nx = $b\ny = "${$a');
    });

    test("never changes files outside of the project", async () => {
        const files = {
            "shared/base.bconf": LIB,
            "app/main.bconf": '$s = @import "../shared/base.bconf"\nx = $s.‸$host\ny = $s.$host',
            "app/other.bconf": '$s = @import "../shared/base.bconf"\nx = $s.$host',
        };
        const host: Partial<FileHost> = {
            list: () => [`${ROOT}app/main.bconf`, `${ROOT}app/other.bconf`],
            isInProject: (file) => file.startsWith(`${ROOT}app/`),
        };
        const expected = {
            "shared/base.bconf": LIB,
            "app/main.bconf": '$s = @import "../shared/base.bconf"\nx = $s.$name\ny = $s.$name',
            "app/other.bconf": '$s = @import "../shared/base.bconf"\nx = $s.$name',
        };
        expect(await rename(files, "name", host)).toEqual(expected);
        expect(await rename(files, "name", { list: host.list! })).toEqual(expected);
    });

    test("never changes a remote file", async () => {
        const url = "https://example.com/a.bconf";
        const source = `$r = @import "${url}"\nx = $r.$host`;
        const workspace = new Workspace({
            read: (): FileResult => ({ status: "loaded", source: LIB }),
            isInProject: (): boolean => true,
        });
        workspace.open(`${ROOT}a.bconf`, source);
        const result = await findRenameEdits(workspace, `${ROOT}a.bconf`, source.length, "name");
        expect(result.status === "renamed" && result.files.map(({ file }) => file)).toEqual([
            `${ROOT}a.bconf`,
        ]);
    });

    test.each([
        ["is taken", "‸$a = 1\n$b = 2", "a.bconf:2"],
        ["is hidden by one in a block", "‸$a = 1\ns = { $b = 2; x = $a }", "a.bconf:2"],
        ["hides one that is used", "$b = 1\ns = { ‸$a = 2; x = $b }", "a.bconf:2"],
        ["is another key of the block", "s = { ‸a = 1; b = 2 }", "a.bconf:1"],
        [
            "changes what is read",
            '$x = { ‸a = 1 }\n$y = { b = 2 }\ns = { ...$x; ...$y }\nr = ref("s.a")',
            "a.bconf:2",
        ],
    ])("is refused if the new name %s", async (_, source, place) => {
        const name = source.includes("‸$") ? "$b" : "b";
        expect(await rename(source, "b")).toBe(
            `refused: \`${name}\` is already used here ${place}`,
        );
    });

    test("is refused if another file has the new name", async () => {
        const files = {
            "lib.bconf": "‸a = 1",
            "app.bconf": 'b = 2\n...@import "./lib.bconf"\nx = ref("b")',
        };
        expect(await rename(files, "b")).toBe("refused: `b` is already used here app.bconf:3");
        const exported = {
            "lib.bconf": "s = { $b = 2; @export { $b } }\n‸$a = 1\n@export { $a }",
            "app.bconf": '$l = @import "./lib.bconf"\nx = $l.$b',
        };
        expect(await rename(exported, "b")).toMatch(/refused: `\$b` is already used here/);
    });

    test("allows the name of something else", async () => {
        expect(await rename("‸$a = 1\nx = $a\ns = { $b = 2; y = $b }\nb = 1", "b")).toBe(
            "$b = 1\nx = $b\ns = { $b = 2; y = $b }\nb = 1",
        );
        // Such as after somebody already changed one of the uses.
        expect(await rename("‸$a = 1\nx = $b\ny = $a", "b")).toBe("$b = 1\nx = $b\ny = $b");
    });

    test("is refused if the name is not valid", async () => {
        expect(await rename("‸$a = 1", "a b")).toMatch(/not a valid name for a variable/);
        expect(await rename("‸$a = 1", "a.b")).toMatch(/not a valid name for a variable/);
        expect(await rename("‸a = 1", " ")).toBe("refused: A key cannot be empty");
        expect(await rename("‸a = 1", '""')).toBe("refused: A key cannot be empty");
        expect(await rename("‸a = 1", "a")).toBe("a = 1");
    });
});

test("a snapshot knows which files can be changed", async () => {
    const files = [`${ROOT}listed.bconf`, "https://example.com/a.bconf"];
    const workspace = new Workspace({
        read: (): FileResult => ({ status: "loaded", source: "a = 1" }),
        list: (): string[] => files,
    });
    workspace.open(`${ROOT}open.bconf`, "a = 1");
    const snapshot = workspace.snapshot();
    expect(await snapshot.isEditable(files[0]!)).toBe(true);
    expect(await snapshot.isEditable(files[1]!)).toBe(false);
    expect(await snapshot.isEditable(`${ROOT}open.bconf`)).toBe(true);
    expect(await snapshot.isEditable(`${ROOT}other.bconf`)).toBe(false);
    expect(await snapshot.withSources(new Map()).isEditable(files[0]!)).toBe(true);
});
