// What the hovers of an editor that can show several places link to.

import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { HoverRequest, type Location, type MarkupContent } from "vscode-languageserver/node";
import { connection, folder, open, startServer, stopServer } from "./client.ts";

beforeAll(() => startServer({ canShowPlaces: true }));
afterAll(stopServer);

test("a hover links to the places that set a value, in their order", async () => {
    const { textDocument, position, document } = await open(
        '$base = @import "./base.bconf"\nserver = { ...$base.server }\nserver.port = 1\nx = ref("server.|port")',
    );
    const result = await connection.sendRequest(HoverRequest.type, { textDocument, position });
    const { value } = result!.contents as MarkupContent;
    const [, query = ""] = /\[Set in 2 places\]\(command:bconf\.showPlaces\?([^\s()]+)\)$/.exec(
        value,
    )!;
    const [uri, at, places] = JSON.parse(decodeURIComponent(query)) as [string, object, Location[]];
    expect(uri).toBe(textDocument.uri);
    expect(at).toMatchObject({ line: 3 });
    expect(places.map((place) => [place.uri, place.range.start.line])).toEqual([
        [pathToFileURL(join(folder, "base.bconf")).href, 0],
        [textDocument.uri, 2],
    ]);
    expect(document.getText(places[1]!.range)).toBe("server.port");
});
