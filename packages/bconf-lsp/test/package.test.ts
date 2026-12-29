// Checks what is published, because everything else here uses the TypeScript files.

import { execFileSync } from "node:child_process";
import {
    cpSync,
    mkdirSync,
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

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const TSC = fileURLToPath(new URL("../../../node_modules/.bin/tsc", import.meta.url));

/** A project that has the package installed. */
let project: string;
let installed: string;
let manifest: Manifest;

beforeAll(() => {
    // Without links, because a bundler or compiler shows and compares the real paths.
    project = realpathSync(mkdtempSync(join(tmpdir(), "bconf-lsp-")));
    installed = join(project, "node_modules/bconf-lsp");
    const tarball = join(project, "package.tgz");
    execFileSync("pnpm", ["pack", "--out", tarball], { cwd: PACKAGE, stdio: "pipe" });
    execFileSync("tar", ["-xf", tarball, "-C", project]);
    mkdirSync(join(project, "node_modules"));
    cpSync(join(project, "package"), installed, { recursive: true });
    manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as Manifest;
    for (const name of Object.keys(manifest.dependencies)) {
        const target = realpathSync(join(PACKAGE, "node_modules", name));
        symlinkSync(target, join(project, "node_modules", name), "junction");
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
        import { Workspace, type Analysis } from "bconf-lsp/service";

        const workspace = new Workspace({ read: () => ({ status: "not-found" }) });
        const analysis: Analysis | undefined = await workspace.analyze("file:///app.bconf");
        const value = analysis?.get([{ type: "key", name: "port" }]).value;
        export const port: FloatValue | undefined = value?.kind === "float" ? value.value : undefined;
        // @ts-expect-error -- the types are not \`any\`
        workspace.open(1);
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

test("browsers can run the service", async () => {
    writeFileSync(
        join(project, "browser.js"),
        `
            import { Workspace } from "bconf-lsp/service";

            const files = { "file:///base.bconf": "port = 80" };
            const workspace = new Workspace({
                read: async (file) => ({ status: "loaded", source: files[file] }),
            });
            workspace.open("file:///app.bconf", '...@import "./base.bconf"\\nhost = $missing');
            export const result = workspace.analyze("file:///app.bconf").then((analysis) =>
                JSON.stringify({
                    port: String(analysis.get([{ type: "key", name: "port" }]).value.value),
                    problems: analysis.problems.map(({ code }) => code),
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
    expect(result).toBe('{"port":"80","problems":["eval.undefined-variable"]}');
});
