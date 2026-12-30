import { describe, expect, test } from "vitest";
import { Workspace, type Analysis, type FileResult } from "@bconf/language-service";
import { isRemoteUrl, resolveImport } from "./imports.ts";

const LOCAL = "file:///app/config/main.bconf";
const REMOTE = "https://example.com/config/main.bconf";
const WINDOWS = "file:///C:/app/config/main.bconf";

/** Analyzes a file that has the given source, and lists what the host was asked for. */
async function analyzeAt(file: string, source: string): Promise<[Analysis, string[]]> {
    const reads: string[] = [];
    const workspace = new Workspace({
        read: (name): FileResult => {
            reads.push(name);
            return { status: "not-found" };
        },
    });
    workspace.open(file, source);
    return [(await workspace.analyze(file))!, reads];
}

describe("resolveImport", () => {
    test.each([
        ["./shared/base.bconf", "file:///app/config/shared/base.bconf"],
        ["base.bconf", "file:///app/config/base.bconf"],
        ["../common.bconf", "file:///app/common.bconf"],
        ["../../../../common.bconf", "file:///common.bconf"],
        ["/etc/app.bconf", "file:///etc/app.bconf"],
        ["//etc/app.bconf", "file:///etc/app.bconf"],
        ["file:///etc/app.bconf", "file:///etc/app.bconf"],
        ["https://example.com/app.bconf", "https://example.com/app.bconf"],
        ["my file.bconf", "file:///app/config/my%20file.bconf"],
        ["100%.bconf", "file:///app/config/100%25.bconf"],
        ["a%20b.bconf", "file:///app/config/a%2520b.bconf"],
        ["a#b.bconf", "file:///app/config/a%23b.bconf"],
        ["a?b.bconf", "file:///app/config/a%3Fb.bconf"],
        ["a:b.bconf", "file:///app/config/a:b.bconf"],
        ["a\\b.bconf", "file:///app/config/a%5Cb.bconf"],
        ["café/設定.bconf", "file:///app/config/caf%C3%A9/%E8%A8%AD%E5%AE%9A.bconf"],
    ])("resolves %j from a local file", (specifier, expected) => {
        expect(resolveImport(specifier, LOCAL)).toBe(expected);
    });

    test("keeps the escapes of the file that has the import", () => {
        expect(resolveImport("./b.bconf", "file:///my%20app%23/a.bconf")).toBe(
            "file:///my%20app%23/b.bconf",
        );
    });

    test.each([
        [".\\shared\\base.bconf", WINDOWS, "file:///c:/app/config/shared/base.bconf"],
        ["..\\common.bconf", WINDOWS, "file:///c:/app/common.bconf"],
        ["D:\\etc\\app.bconf", WINDOWS, "file:///d:/etc/app.bconf"],
        ["D:/etc/a#b.bconf", WINDOWS, "file:///d:/etc/a%23b.bconf"],
        ["/etc/app.bconf", WINDOWS, "file:///c:/etc/app.bconf"],
        ["..\\x.bconf", "file:///c%3A/app/main.bconf", "file:///c:/x.bconf"],
        ["file:///C:/etc/app.bconf", WINDOWS, "file:///c:/etc/app.bconf"],
    ])("resolves %j on Windows", (specifier, from, expected) => {
        expect(resolveImport(specifier, from)).toBe(expected);
    });

    test("gives a Windows file one URL, however its path is written", () => {
        expect(resolveImport("C:\\app\\config\\a.bconf", WINDOWS)).toBe(
            resolveImport(".\\a.bconf", WINDOWS),
        );
    });

    test.each([
        ["./shared/base.bconf", "https://example.com/config/shared/base.bconf"],
        ["../common.bconf", "https://example.com/common.bconf"],
        ["/app.bconf", "https://example.com/app.bconf"],
        ["https://example.org/app.bconf", "https://example.org/app.bconf"],
        ["base.bconf?v=2", "https://example.com/config/base.bconf?v=2"],
        ["my file.bconf", "https://example.com/config/my%20file.bconf"],
    ])("resolves %j from a remote file", (specifier, expected) => {
        expect(resolveImport(specifier, REMOTE)).toBe(expected);
    });

    test.each(["./base.bconf", "base.bconf", "../base.bconf"])(
        "cannot resolve %j from a file without a location",
        (specifier) => {
            expect(resolveImport(specifier, "untitled:Untitled-1")).toBeUndefined();
        },
    );

    test.each(["file:///etc/app.bconf", "https://example.com/app.bconf"])(
        "keeps the URL %j in a file without a location",
        (specifier) => {
            expect(resolveImport(specifier, "untitled:Untitled-1")).toBe(specifier);
        },
    );
});

describe("isRemoteUrl", () => {
    test.each([
        ["http://example.com/a.bconf", true],
        ["https://example.com/a.bconf", true],
        ["HTTPS://example.com/a.bconf", true],
        ["file:///a.bconf", false],
        ["./http:/a.bconf", false],
        ["httpd.bconf", false],
        ["untitled:Untitled-1", false],
    ])("of %j is %s", (file, expected) => {
        expect(isRemoteUrl(file)).toBe(expected);
    });
});

describe("imports that are not allowed", () => {
    test("a remote file cannot import a local one", async () => {
        const [analysis, reads] = await analyzeAt(REMOTE, '...@import "file:///etc/app.bconf"');
        expect(analysis.problems.map(({ severity }) => severity)).toEqual(["error"]);
        expect(reads).toEqual([]);
    });

    test.each(["", " { optional }"])("another kind of URL is an error%s", async (options) => {
        const source = `...@import "ftp://example.com/app.bconf"${options}`;
        const [analysis] = await analyzeAt(LOCAL, source);
        expect(analysis.problems.map(({ severity }) => severity)).toContain("error");
    });
});

test.each([
    ["./x.bconf", ".//x.bconf"],
    ["./sub/x.bconf", "./sub//x.bconf"],
    ["./x.bconf", "./sub//../x.bconf"],
    ["./x.bconf", "./x.bconf/"],
    ["/etc/x.bconf", "//etc///x.bconf"],
    ["/etc/x.bconf", "file:///etc//x.bconf"],
])("%j is the same file as %j", (specifier, other) => {
    const from = "file:///app/main.bconf";
    expect(resolveImport(other, from)).toBe(resolveImport(specifier, from));
});
