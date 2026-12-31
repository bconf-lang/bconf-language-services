// What an editor shows and does while somebody writes a document. This file only names it. Each part is
// next to what it belongs to.

export { findBracketPairs } from "./brackets.ts";
export {
    findBuiltinTypeAt,
    findCallAt,
    findCompletionsAt,
    findFunctionAt,
    type Completion,
    type FunctionName,
    type OpenCall,
} from "./completions.ts";
export {
    findReferences,
    findRenameEdits,
    findRenameableNameAt,
    type FileEdit,
    type Reference,
    type RenameResult,
} from "./references.ts";
export {
    countValueChanges,
    listTraceStatements,
    listValueSources,
    type TracedStatement,
} from "./trace.ts";
export { applyEdits } from "./syntax.ts";
export {
    summarizeType,
    summarizeValue,
    writeEntry,
    writeSignature,
    writeType,
    writeValue,
} from "./write.ts";
