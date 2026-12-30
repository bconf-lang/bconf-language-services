// How an editor sees remote imports, from allowing them to taking that back.

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
    CodeActionRequest,
    CodeLensRequest,
    DefinitionRequest,
    DidChangeConfigurationNotification,
    DocumentLinkRequest,
    ExecuteCommandRequest,
    HoverRequest,
    PublishDiagnosticsNotification,
    type CodeLens,
    type Diagnostic,
    type MarkupContent,
} from "vscode-languageserver/node";
import { connection, initialized, open, startServer, stopServer, type Opened } from "./client.ts";
import { redirect, serve, text, type Site } from "../../language-service/test/http.ts";

let site: Site;
let other: Site;
/** The last problems of each document. */
let problems: Map<string, Diagnostic[]>;

beforeEach(async () => {
    [site, other] = await Promise.all([serve(), serve()]);
    site.routes.set("/a.bconf", text("port = 8080"));
    other.routes.set("/b.bconf", text("host = 1"));
    problems = new Map();
});

afterEach(async () => {
    await stopServer();
    await Promise.all([site.close(), other.close()]);
});

async function start(initializationOptions?: object): Promise<void> {
    await startServer(initializationOptions);
    connection.onNotification(PublishDiagnosticsNotification.type, ({ uri, diagnostics }) => {
        problems.set(uri, diagnostics);
    });
}

const extension = { canAllowImports: true };

async function allow(...allowedImports: string[]): Promise<void> {
    await connection.sendNotification(DidChangeConfigurationNotification.type, {
        settings: { bconf: { allowedImports } },
    });
}

async function lenses({ textDocument }: Opened): Promise<CodeLens[]> {
    return (await connection.sendRequest(CodeLensRequest.type, { textDocument })) ?? [];
}

async function titles(opened: Opened): Promise<(string | undefined)[]> {
    return (await lenses(opened)).map(({ command }) => command?.title);
}

async function hover({ textDocument, position }: Opened): Promise<string> {
    const result = await connection.sendRequest(HoverRequest.type, { textDocument, position });
    return (result?.contents as MarkupContent | undefined)?.value ?? "";
}

async function links({ textDocument }: Opened): Promise<(string | undefined)[]> {
    const found = await connection.sendRequest(DocumentLinkRequest.type, { textDocument });
    return (found ?? []).map(({ target }) => target);
}

/** Waits until the problems of a document are these. */
async function expectProblems({ textDocument }: Opened, expected: unknown[]): Promise<void> {
    await expect.poll(() => problems.get(textDocument.uri)).toMatchObject(expected);
}

const NOT_LOADED = { code: "import.not-loaded" };

describe("with the extension", () => {
    beforeEach(() => start(extension));

    test("offers to allow an import, and makes no request before that", async () => {
        const url = `${site.origin}/a.bconf`;
        const opened = await open(`$a = @import "${url}"\nx = $a.po|rt`);
        await expectProblems(opened, [NOT_LOADED]);

        const found = await lenses(opened);
        expect(found.map(({ command }) => command)).toEqual([
            { title: "Allow this URL", command: "bconf.allowImport", arguments: [url] },
        ]);
        expect(found[0]?.range.start.line).toBe(0);

        const actions = await connection.sendRequest(CodeActionRequest.type, {
            textDocument: opened.textDocument,
            range: problems.get(opened.textDocument.uri)![0]!.range,
            context: { diagnostics: problems.get(opened.textDocument.uri)! },
        });
        expect(actions).toMatchObject([
            { title: "Allow this URL", kind: "quickfix", command: found[0]?.command },
        ]);

        expect(await hover(opened)).toContain(": unknown");
        expect(site.requests).toEqual([]);
    });

    test("reports a file that is not UTF-8, and offers to load it again", async () => {
        const url = `${site.origin}/a.bconf`;
        site.routes.set("/a.bconf", text(Uint8Array.of(0xff, 0xfe, 0x61, 0)));
        const opened = await open(`$a = @import "${url}"\nx = $a.po|rt`);
        await allow(url);
        await expectProblems(opened, [{ message: `File \`${url}\` is not valid UTF-8` }]);
        expect(await titles(opened)).toEqual(["Load again"]);
    });

    test("loads an import once it is allowed, until that is taken back", async () => {
        const url = `${site.origin}/a.bconf`;
        const opened = await open(`$a = @import "${url}"\nx = $a.po|rt`);
        await allow(url);
        await expectProblems(opened, []);
        const shown = await hover(opened);
        expect(shown).toContain("$a.port = 8080");
        // It says where the value is from, without a link that would request it again.
        expect(shown).toContain("a\\.bconf:1");
        expect(shown).not.toContain(`](${site.origin}`);
        const { textDocument, position } = opened;
        const definition = await connection.sendRequest(DefinitionRequest.type, {
            textDocument,
            position,
        });
        expect(definition).toBeNull();
        expect(await titles(opened)).toEqual([]);

        await allow();
        await expectProblems(opened, [NOT_LOADED]);
        expect(await hover(opened)).not.toContain("8080");
        expect(site.requests).toHaveLength(1);
    });

    test("needs permission for what a remote file imports", async () => {
        site.routes.set("/a.bconf", text(`...@import "${other.origin}/b.bconf"`));
        const url = `${site.origin}/a.bconf`;
        const opened = await open(`$a = @import "${url}"\nx = $a.ho|st`);
        await allow(url);
        const nested = `${other.origin}/b.bconf`;
        await expect.poll(() => titles(opened)).toContain(`Allow ${nested}`);
        expect(other.requests).toEqual([]);

        await allow(url, nested);
        await expect.poll(() => hover(opened)).toContain("$a.host = 1");
    });

    test("offers to allow where a URL redirects to", async () => {
        const target = `${other.origin}/b.bconf`;
        site.routes.set("/away", redirect(target));
        const url = `${site.origin}/away`;
        const opened = await open(`$a = @import "${url}"\nx = $a.ho|st`);
        await allow(url);
        await expectProblems(opened, [
            {
                ...NOT_LOADED,
                message: expect.stringContaining(`It redirects to \`${target}\``) as unknown,
            },
        ]);
        await expect.poll(() => titles(opened)).toContain(`Allow ${target}`);
        expect(other.requests).toEqual([]);

        await allow(url, target);
        await expectProblems(opened, []);
        expect(await hover(opened)).toContain("$a.host = 1");
    });

    test("says why a download failed, and can load it again", async () => {
        const url = `${site.origin}/later.bconf`;
        const opened = await open(`$a = @import "${url}"\nx = $a.po|rt`);
        await allow(url);
        await expectProblems(opened, [
            {
                code: "eval.file-load-failed",
                message: expect.stringContaining("(the server responded with 404)") as unknown,
            },
        ]);
        expect(await titles(opened)).toEqual(["Load again"]);

        site.routes.set("/later.bconf", text("port = 1"));
        await connection.sendRequest(ExecuteCommandRequest.type, {
            command: "bconf.reloadRemoteImports",
        });
        await expectProblems(opened, []);
        expect(await hover(opened)).toContain("$a.port = 1");
    });

    test("asks for the whole URL when it has a value in it", async () => {
        const url = `${site.origin}/a.bconf?key=secret`;
        site.routes.set("/a.bconf?key=secret", text("port = 1"));
        const opened = await open(
            `$key = "secret"\n$a = @import "${site.origin}/a.bconf?key=\${$key}"\nx = $a.po|rt`,
        );
        // Neither the URL without the value, nor anything that looks like the whole host.
        await allow(`${site.origin}/a.bconf`, `${site.origin}/*`);
        await expectProblems(opened, [NOT_LOADED]);
        expect((await lenses(opened)).map(({ command }) => command?.arguments)).toEqual([[url]]);
        // Following a link would send the value.
        expect(await links(opened)).toEqual([]);
        expect(site.requests).toEqual([]);

        await allow(url);
        await expectProblems(opened, []);
        expect(await hover(opened)).toContain("$a.port = 1");
        expect(await links(opened)).toEqual([]);
    });

    test("limits what it offers, and keeps a URL from looking like an icon", async () => {
        const imports = Array.from(
            { length: 120 },
            (_, index) => `a${index} = @import "${site.origin}/$(x)${index}"`,
        );
        const opened = await open(`${imports.join("\n")}|`);
        await expect.poll(async () => (await lenses(opened)).length).toBe(100);
        expect(await titles(opened)).not.toContainEqual(expect.stringContaining("$(") as unknown);

        // It only looks through so many imports for one that it can offer.
        const others = Array.from(
            { length: 1000 },
            (_, index) => `b${index} = @import "./${index}"`,
        );
        await open(`${others.join("\n")}\nc = @import "${site.origin}/a.bconf"|`, "many.bconf");
        const importer = await open('a = @import "./many.bconf"|');
        await expectProblems(importer, [{ code: "import.has-errors" }]);
        expect(await titles(importer)).toEqual([]);
    });

    test("never allows a file on another computer, or a URL with a user name", async () => {
        const opened = await open(
            'a = @import "file://host/share/a.bconf"\nb = @import "https://me@example.com/a.bconf"|',
        );
        const refused = [
            { code: "eval.invalid-import" },
            { ...NOT_LOADED, message: expect.stringContaining("is never downloaded") as unknown },
        ];
        await expectProblems(opened, refused);
        expect(await titles(opened)).toEqual([]);
        await allow("file://host/share/a.bconf", "https://me@example.com/a.bconf");
        await expectProblems(opened, refused);
    });
});

test("can be configured when another editor starts it", async () => {
    await start({ allowedImports: [`${site.origin}/a.bconf`] });
    const opened = await open(`$a = @import "${site.origin}/a.bconf"\nx = $a.po|rt`);
    await expectProblems(opened, []);
    expect(await hover(opened)).toContain("$a.port = 8080");
    expect(initialized.capabilities.executeCommandProvider?.commands).toEqual([
        "bconf.reloadRemoteImports",
    ]);
});

test("offers nothing that another editor could not do", async () => {
    await start();
    const opened = await open(`a = @import "${site.origin}/a.bconf"|`);
    await expectProblems(opened, [NOT_LOADED]);
    expect(await titles(opened)).toEqual([]);
    expect(site.requests).toEqual([]);
});
