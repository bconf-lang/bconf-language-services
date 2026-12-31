// Checks what is published of every package, because everything else here uses the TypeScript files.
// They are in one file, because the server needs the others, and packing one builds it in its folder.

import { execFileSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { rolldown } from "rolldown";
import { afterAll, beforeAll, expect, test } from "vitest";

type Manifest = {
    version: string;
    bin: Record<string, string>;
    dependencies: Record<string, string>;
};

const TSC = fileURLToPath(new URL("../../../node_modules/.bin/tsc", import.meta.url));
const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));

/** A project that has all of them installed. */
let project: string;
let installed: string;
let manifest: Manifest;

beforeAll(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), "bconf-lsp-")));
    const modules = join(project, "node_modules");
    for (const folder of ["language-service", "linter", "lsp"]) {
        const cwd = join(PACKAGES, folder);
        const tarball = join(project, `${folder}.tgz`);
        execFileSync("pnpm", ["pack", "--out", tarball], { cwd, stdio: "pipe" });
        execFileSync("tar", ["-xf", tarball, "-C", project]);
        installed = join(modules, "@bconf", folder);
        cpSync(join(project, "package"), installed, { recursive: true });
        rmSync(join(project, "package"), { recursive: true });
        manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as Manifest;
        for (const name of Object.keys(manifest.dependencies)) {
            const link = join(modules, name);
            if (!existsSync(link)) {
                symlinkSync(realpathSync(join(cwd, "node_modules", name)), link, "junction");
            }
        }
    }
    writeFileSync(join(project, "package.json"), '{ "type": "module" }');
}, 60_000);

afterAll(() => {
    rmSync(project, { recursive: true, force: true });
});

test("the command runs", () => {
    const main = join(installed, manifest.bin["bconf-lsp"] ?? "");
    const output = execFileSync(process.execPath, [main, "--version"], { encoding: "utf8" });
    expect(output).toBe(`${manifest.version}\n`);
});

test.each([
    ["nodenext", "nodenext"],
    ["esnext", "bundler"],
])(
    "other projects can use the types with module %s",
    (module, moduleResolution) => {
        const source = `
        import { FloatValue } from "bconfjs";
        import { Workspace, type Analysis } from "@bconf/language-service";
        import { quoteForMessage } from "@bconf/language-service/utils";
        import { Formatter, format, type DetailedFormatResult, type FormatOptions } from "@bconf/language-service/formatter";
        import { LINT_RULES, lint, type LintCode, type LintProblem } from "@bconf/linter";

        const workspace = new Workspace({ read: () => ({ status: "not-found" }) });
        const analysis: Analysis | undefined = await workspace.analyze("file:///app.bconf");
        const value = analysis?.get([{ type: "key", name: "port" }]).value;
        export const port: FloatValue | undefined = value?.kind === "float" ? value.value : undefined;
        const code: LintCode = "lint.already-set";
        export const found: LintProblem[] = lint(analysis!, { [code]: "off", all: "error" });
        export const text: string = quoteForMessage(LINT_RULES[code].description);
        const options: FormatOptions = { useTabs: true, splitStatements: "always" };
        const result = format("a = 1", options);
        export const newText: string | null = result.text;
        export const known: string = result.status === "success" ? result.text : "";
        export const detailed: DetailedFormatResult = new Formatter(options).format("a = 1");
        // @ts-expect-error -- there is no such option
        format("a = 1", { nope: true });
        // @ts-expect-error -- the types are not \`any\`
        workspace.open(1);
        // @ts-expect-error -- there is no such rule
        lint(analysis!, { "lint.nope": "off" });
    `;
        writeFileSync(join(project, "index.ts"), source);
        const compilerOptions = {
            module,
            moduleResolution,
            target: "es2023",
            lib: ["es2023", "dom"],
            types: [],
            strict: true,
            noEmit: true,
        };
        writeFileSync(
            join(project, "tsconfig.json"),
            JSON.stringify({ compilerOptions, files: ["index.ts"] }),
        );
        // It fails with the errors that it finds.
        execFileSync(TSC, ["-p", project], { encoding: "utf8" });
    },
    60_000,
);

test("browsers can run the service, the linter and the formatter", async () => {
    writeFileSync(
        join(project, "browser.js"),
        `
            import { Workspace } from "@bconf/language-service";
            import { lint } from "@bconf/linter";
            import { format } from "@bconf/language-service/formatter";

            const files = { "file:///base.bconf": "port = 80" };
            const workspace = new Workspace({
                read: async (file) => ({ status: "loaded", source: files[file] }),
            });
            workspace.open("file:///app.bconf", '...@import "./base.bconf"\\nhost = $missing\\n$a = 1');
            export const result = workspace.analyze("file:///app.bconf").then((analysis) =>
                JSON.stringify({
                    text: format("a=1").text,
                    port: String(analysis.get([{ type: "key", name: "port" }]).value.value),
                    problems: [...analysis.problems, ...lint(analysis)].map(({ code }) => code),
                }),
            );
        `,
    );
    const bundle = await rolldown({
        cwd: project,
        input: "browser.js",
        platform: "browser",
        onLog: (_level, { message }) => {
            throw new Error(message);
        },
    });
    const { output } = await bundle.generate({ format: "iife", name: "app" });
    await bundle.close();

    // It only gets what the language itself has, and the two other things that it uses.
    const context = { URL, TextDecoder };
    const result: unknown = await runInNewContext(`${output[0].code}; app.result`, context);
    expect(result).toBe(
        '{"text":"a = 1\\n","port":"80","problems":["eval.undefined-variable","lint.unused-variable"]}',
    );
});
