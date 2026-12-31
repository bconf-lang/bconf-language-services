import { expect, test } from "vitest";
import * as root from "@bconf/language-service";
import * as editor from "@bconf/language-service/editor";
import * as formatter from "@bconf/language-service/formatter";
import * as remote from "@bconf/language-service/remote";
import * as utils from "@bconf/language-service/utils";

// The root only says what a document means. Something for editors, downloading or messages belongs in
// one of the others.
test("each path only exports what it is for", () => {
    expect(Object.keys(root).toSorted()).toEqual(["Workspace", "isRemoteUrl", "resolveImport"]);
    expect(Object.keys(formatter).toSorted()).toEqual([
        "FORMAT_OPTIONS",
        "FormatError",
        "Formatter",
        "format",
        "readFormatOptions",
    ]);
    expect(Object.keys(remote).toSorted()).toEqual([
        "MAX_FILE_SIZE",
        "RemoteFiles",
        "normalizeRemoteUrl",
    ]);
    expect(Object.keys(utils).toSorted()).toEqual([
        "BUILTIN_DIRECTIVES",
        "BUILTIN_MODIFIERS",
        "createRemovalFix",
        "findIntendedName",
        "quoteForMessage",
        "rangeOf",
        "writeKeyPath",
        "writeKinds",
    ]);
    expect(Object.keys(editor).toSorted()).toEqual([
        "applyEdits",
        "countValueChanges",
        "findBracketPairs",
        "findBuiltinTypeAt",
        "findCallAt",
        "findCompletionsAt",
        "findFunctionAt",
        "findReferences",
        "findRenameEdits",
        "findRenameableNameAt",
        "listTraceStatements",
        "listValueSources",
        "summarizeType",
        "summarizeValue",
        "writeEntry",
        "writeSignature",
        "writeType",
        "writeValue",
    ]);
});
