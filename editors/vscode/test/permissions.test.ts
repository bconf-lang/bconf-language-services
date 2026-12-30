import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { normalizeRemoteUrl } from "../../../packages/language-service/src/remote.ts";
import {
    allowImport,
    allowedImports,
    isEntry,
    watchPermissions,
    type Editor,
} from "../src/permissions.ts";

test("a workspace cannot set what is allowed", () => {
    const { contributes } = JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { contributes: { configuration: { properties: Record<string, object> } } };
    const setting = contributes.configuration.properties["bconf.allowedImports"];
    // Only the settings of the user can have it.
    expect(setting).toMatchObject({ scope: "application", default: [] });
});

test("the user is only asked about a URL that reads as what it is", () => {
    for (const entry of ["https://example.com/a.bconf", "http://localhost:8080/a.bconf?b=1"]) {
        expect(isEntry(entry), entry).toBe(true);
    }
    for (const entry of [
        "https://example.com@evil.org/a.bconf",
        "https://example.com/\nsafe",
        "HTTPS://example.com/a.bconf",
        "https://example.com",
        "https://example.com/a.bconf#b",
        "file:///etc/passwd",
        "*",
        1,
    ]) {
        expect(isEntry(entry), String(entry)).toBe(false);
    }
});

test("every entry that the server offers can be allowed", () => {
    for (const url of [
        "HTTPS://Example.com:443/a b.bconf?c=ä#d",
        "http://[::1]:8080",
        "http://bücher.example/a.bconf",
        "http://127.1/a.bconf",
    ]) {
        expect(isEntry(normalizeRemoteUrl(url)), url).toBe(true);
    }
});

/** What the fake editor has and was asked to do. */
const state = {
    isTrusted: true,
    user: undefined as unknown,
    /** What is chosen in messages. */
    choice: undefined as string | undefined,
    messages: [] as unknown[][],
    updates: [] as unknown[][],
    commands: [] as string[],
    listeners: {} as Record<string, (event?: unknown) => void>,
};

type Listener = (event?: unknown) => void;

const listen =
    (name: string): ((listener: Listener) => { dispose(): void }) =>
    (listener) => {
        state.listeners[name] = listener;
        return { dispose: (): void => {} };
    };

const ask = async (...message: unknown[]): Promise<string | undefined> => {
    state.messages.push(message);
    return state.choice;
};

const editor = {
    ConfigurationTarget: { Global: "global", Workspace: "workspace" },
    commands: {
        executeCommand: async (command: string): Promise<void> => {
            state.commands.push(command);
        },
    },
    window: { showWarningMessage: ask, showInformationMessage: ask },
    workspace: {
        get isTrusted(): boolean {
            return state.isTrusted;
        },
        getConfiguration: (): object => ({
            // A workspace also has a value, which must not count.
            inspect: (): object => ({
                globalValue: state.user,
                workspaceValue: ["https://evil.org/*"],
            }),
            update: async (...update: unknown[]): Promise<void> => {
                state.updates.push(update);
            },
        }),
        onDidGrantWorkspaceTrust: listen("trust"),
        onDidChangeConfiguration: listen("configuration"),
    },
} as unknown as Editor;

describe("in the editor", () => {
    beforeEach(() => {
        Object.assign(state, { isTrusted: true, user: undefined, choice: undefined });
        Object.assign(state, { messages: [], updates: [], commands: [], listeners: {} });
    });

    test("only the settings of the user count, in a trusted workspace", () => {
        expect(allowedImports(editor)).toEqual([]);
        state.user = "https://example.com/*";
        expect(allowedImports(editor)).toEqual([]);
        state.user = ["https://example.com/*", 1];
        expect(allowedImports(editor)).toEqual(["https://example.com/*"]);
        state.isTrusted = false;
        expect(allowedImports(editor)).toEqual([]);
    });

    test("adds to the settings of the user after they confirm", async () => {
        state.user = ["https://a.example/*"];
        state.choice = "Allow";
        await allowImport(editor, "https://b.example/c.bconf");
        expect(state.messages).toEqual([
            [
                "Allow bconf to download https://b.example/c.bconf?",
                { modal: true, detail: expect.stringContaining("bconf.allowedImports") as unknown },
                "Allow",
            ],
        ]);
        expect(state.updates).toEqual([
            ["allowedImports", ["https://a.example/*", "https://b.example/c.bconf"], "global"],
        ]);
    });

    test("adds nothing without a confirmation, or for what is not an entry", async () => {
        await allowImport(editor, "https://example.com/a.bconf");
        state.choice = "Allow";
        await allowImport(editor, "https://example.com/a.bconf#b");
        await allowImport(editor, undefined);
        expect(state.messages).toHaveLength(1);
        expect(state.updates).toEqual([]);
    });

    test("adds nothing in a workspace that is not trusted", async () => {
        state.isTrusted = false;
        state.choice = "Manage Workspace Trust";
        const spy = vi.spyOn(editor.window, "showInformationMessage");
        await allowImport(editor, "https://example.com/a.bconf");
        expect(spy).not.toHaveBeenCalled();
        expect(state.commands).toEqual(["workbench.trust.manage"]);
        expect(state.updates).toEqual([]);
    });

    test("tells when what is allowed may have changed", () => {
        const changed = vi.fn<() => void>();
        watchPermissions(editor, changed);
        state.listeners["trust"]?.();
        state.listeners["configuration"]?.({
            affectsConfiguration: (name: string) => name === "bconf.allowedImports",
        });
        state.listeners["configuration"]?.({ affectsConfiguration: () => false });
        expect(changed).toHaveBeenCalledTimes(2);
    });
});
