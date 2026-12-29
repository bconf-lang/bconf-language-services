// Shows the places that a hover of the server links to.

import type * as vscode from "vscode";
import type { Location, Position } from "vscode-languageclient/node";

/** What this needs from the editor, which tests replace. */
export type Editor = Pick<typeof vscode, "commands" | "Location" | "Position" | "Range" | "Uri">;

/** Opens the peek view with places that the server named in the form of the protocol. */
export async function showPlaces(
    editor: Editor,
    uri: string,
    position: Position,
    locations: readonly Location[],
): Promise<void> {
    const toPosition = ({ line, character }: Position): vscode.Position =>
        new editor.Position(line, character);
    await editor.commands.executeCommand(
        // It only takes objects of the editor, which a link cannot have.
        "editor.action.showReferences",
        editor.Uri.parse(uri),
        toPosition(position),
        locations.map(
            ({ uri: target, range }) =>
                new editor.Location(
                    editor.Uri.parse(target),
                    new editor.Range(toPosition(range.start), toPosition(range.end)),
                ),
        ),
    );
}
