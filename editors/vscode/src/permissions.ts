// What the server may download. The setting can only be in the settings of the user, the user
// confirms what is added to it, and nothing is downloaded in a workspace that is not trusted.

import type * as vscode from "vscode";

/** What this needs from the editor, which tests replace. */
export type Editor = Pick<
    typeof vscode,
    "commands" | "ConfigurationTarget" | "window" | "workspace"
>;

/** @returns What the user set, which a workspace cannot change */
function userEntries(editor: Editor): string[] {
    const value: unknown = editor.workspace
        .getConfiguration("bconf")
        .inspect("allowedImports")?.globalValue;
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/** @returns What the server is told */
export function allowedImports(editor: Editor): string[] {
    return editor.workspace.isTrusted ? userEntries(editor) : [];
}

/** Calls a function whenever what the server is told may have changed. */
export function watchPermissions(editor: Editor, changed: () => unknown): vscode.Disposable[] {
    return [
        editor.workspace.onDidGrantWorkspaceTrust(() => changed()),
        editor.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration("bconf.allowedImports")) {
                changed();
            }
        }),
    ];
}

/**
 * Whether something is an entry that the server offers to allow. The user is asked with it, so it
 * has to be a URL that reads as what it is.
 */
export function isEntry(value: unknown): value is string {
    if (typeof value !== "string") {
        return false;
    }
    const url = URL.parse(value);
    return (
        url?.href === value &&
        (url.protocol === "http:" || url.protocol === "https:") &&
        url.username === "" &&
        url.password === "" &&
        !value.includes("#")
    );
}

/** Asks the user whether a URL may be downloaded, and keeps it in the settings. */
export async function allowImport(editor: Editor, entry: unknown): Promise<void> {
    if (!isEntry(entry)) {
        return;
    }
    if (!editor.workspace.isTrusted) {
        const manage = "Manage Workspace Trust";
        const choice = await editor.window.showWarningMessage(
            "bconf does not download anything in a workspace that you have not trusted.",
            manage,
        );
        if (choice === manage) {
            await editor.commands.executeCommand("workbench.trust.manage");
        }
        return;
    }

    const detail =
        "It is added to your bconf.allowedImports setting, and downloaded when a file imports it.";
    const allow = "Allow";
    const choice = await editor.window.showInformationMessage(
        `Allow bconf to download ${entry}?`,
        { modal: true, detail },
        allow,
    );
    const entries = userEntries(editor);
    if (choice === allow && !entries.includes(entry)) {
        await editor.workspace
            .getConfiguration("bconf")
            .update("allowedImports", [...entries, entry], editor.ConfigurationTarget.Global);
    }
}
