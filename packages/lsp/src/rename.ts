// Finding references and renaming, for all files of the project.

import { TextDocument } from "vscode-languageserver-textdocument";
import {
    LSPErrorCodes,
    ResponseError,
    type Location,
    type PrepareRenameResult,
    type WorkspaceEdit,
} from "vscode-languageserver/node";
import { isRemoteUrl, type Analysis } from "@bconf/language-service";
import {
    findRenameableNameAt,
    type Reference,
    type RenameResult,
} from "@bconf/language-service/editor";
import type { Load } from "./hover.ts";
import { toRange } from "./navigation.ts";

/** @param hasDefinitions Whether to include the places that define the name */
export async function toLocations(
    references: readonly Reference[],
    hasDefinitions: boolean,
    load: Load,
): Promise<Location[]> {
    const files = new Set(references.map(({ file }) => file));
    const documents = new Map(
        await Promise.all(
            [...files]
                // The editor cannot open a remote file.
                .filter((file) => !isRemoteUrl(file))
                .map(async (file) => [file, await load(file)] as const),
        ),
    );
    return references.flatMap(({ file, range, isDefinition }) => {
        const document = documents.get(file);
        return document === undefined || (isDefinition && !hasDefinitions)
            ? []
            : { uri: document.uri, range: toRange(range, document) };
    });
}

export function prepareRename(
    analysis: Analysis,
    document: TextDocument,
    offset: number,
): PrepareRenameResult | null {
    const target = findRenameableNameAt(analysis, offset);
    return target === undefined
        ? null
        : { range: toRange(target.range, document), placeholder: target.name };
}

/** @param hasVersions Whether the editor can check which version of a document the edits are for */
export async function toWorkspaceEdit(
    result: RenameResult,
    {
        load,
        open,
        hasVersions,
    }: {
        load: Load;
        /** @returns The document that the editor has open for a file */
        open: (file: string) => TextDocument | undefined;
        hasVersions: boolean;
    },
): Promise<WorkspaceEdit> {
    if (result.status === "refused") {
        const { reason, place } = result;
        const document = place && (await load(place.file));
        const where =
            place && document
                ? `: ${decodeURIComponent(place.file.replace(/^.*\//, ""))}, line ${document.positionAt(place.range.from).line + 1}`
                : "";
        throw new ResponseError(LSPErrorCodes.RequestFailed, reason + where);
    }

    const changes = result.files.map(({ file, source, edits }) => {
        const document = open(file);
        if (document !== undefined && document.getText() !== source) {
            const reason = "A document changed while the new name was prepared";
            throw new ResponseError(LSPErrorCodes.ContentModified, reason);
        }
        const text = document ?? TextDocument.create(file, "bconf", 0, source);
        return {
            textDocument: { uri: text.uri, version: document?.version ?? null },
            edits: edits.map(({ range, text: newText }) => ({
                range: toRange(range, text),
                newText,
            })),
        };
    });
    return hasVersions
        ? { documentChanges: changes }
        : {
              changes: Object.fromEntries(
                  changes.map(({ textDocument, edits }) => [textDocument.uri, edits]),
              ),
          };
}
