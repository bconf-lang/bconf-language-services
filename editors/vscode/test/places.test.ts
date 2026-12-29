import { expect, test, vi } from "vitest";
import { showPlaces, type Editor } from "../src/places.ts";

test("the peek view gets places that the editor understands", async () => {
    // Only keep what they are created with.
    class Fake {
        args: unknown[];
        constructor(...args: unknown[]) {
            this.args = args;
        }
    }
    class Position extends Fake {}
    class Range extends Fake {}
    class Location extends Fake {}
    const executeCommand = vi.fn(async () => {});
    const editor = {
        commands: { executeCommand },
        Uri: { parse: (uri: string) => `parsed ${uri}` },
        Position,
        Range,
        Location,
    } as unknown as Editor;

    const [start, end] = [
        { line: 1, character: 2 },
        { line: 1, character: 6 },
    ];
    await showPlaces(editor, "file:///a.bconf", start, [
        { uri: "file:///b.bconf", range: { start, end } },
    ]);
    expect(executeCommand).toHaveBeenCalledWith(
        "editor.action.showReferences",
        "parsed file:///a.bconf",
        new Position(1, 2),
        [new Location("parsed file:///b.bconf", new Range(new Position(1, 2), new Position(1, 6)))],
    );
});
