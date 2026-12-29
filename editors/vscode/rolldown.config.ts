import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BuildOptions, Plugin } from "rolldown";

type PackageJson = { name?: string; version?: string; dependencies?: Record<string, string> };

const root = fileURLToPath(new URL(".", import.meta.url));
const serverPackage = readPackage(join(root, "node_modules/bconf-lsp"));

// The Node.js of the oldest VS Code that "engines" in package.json allows. The server and bconfjs need
// Node.js 22, so that version cannot be older than the first VS Code with it.
const transform = { target: "node22" };

// Comments would only make the package bigger, including the ones that rolldown adds itself.
const output = { comments: false };
const experimental = { attachDebugInfo: "none" } as const;

const config: BuildOptions[] = [
    {
        cwd: root,
        input: "src/extension.ts",
        platform: "node",
        external: ["vscode"],
        transform,
        experimental,
        output: { file: "dist/extension.cjs", format: "cjs", ...output },
        plugins: [licenses()],
        onLog: failOnWarning,
    },
    {
        cwd: root,
        input: "node_modules/bconf-lsp/src/server/main.ts",
        platform: "node",
        transform,
        experimental,
        // The same layout as in the package, so that the server finds its version.
        output: { file: "dist/bconf-lsp/src/server/main.js", format: "esm", ...output },
        plugins: [licenses(), packageJson()],
        onLog: failOnWarning,
    },
];

export default config;

/** An import that can't be resolved is only a warning, and would fail when the extension runs. */
function failOnWarning(
    ...[level, log, handler]: Parameters<NonNullable<BuildOptions["onLog"]>>
): void {
    handler(level === "warn" ? "error" : level, log);
}

function readPackage(folder: string): PackageJson {
    return JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as PackageJson;
}

function packageJson(): Plugin {
    return {
        name: "package-json",
        writeBundle(): void {
            const { name, version } = serverPackage;
            writeFileSync(
                join(root, "dist/bconf-lsp/package.json"),
                `${JSON.stringify({ name, version, type: "module" }, null, 4)}\n`,
            );
        },
    };
}

/** The licenses of what a bundle contains, which have to be shipped with it. */
function licenses(): Plugin {
    return {
        name: "licenses",
        generateBundle(_options, bundle): void {
            const folders = new Set<string>();
            for (const chunk of Object.values(bundle)) {
                for (const id of chunk.type === "chunk" ? chunk.moduleIds : []) {
                    const folder = packageFolder(id);
                    if (folder !== undefined) {
                        folders.add(folder);
                    }
                }
            }
            // Some packages are published as a bundle that already contains their dependencies,
            // so these are listed too. A set also visits what is added while going through it.
            for (const folder of folders) {
                for (const name of Object.keys(readPackage(folder).dependencies ?? {})) {
                    folders.add(dependencyFolder(folder, name));
                }
            }
            const texts = [...folders].map((folder) => {
                const { name, version } = readPackage(folder);
                const file = readdirSync(folder).find((entry) => /^licen[cs]e/i.test(entry));
                if (file === undefined) {
                    this.error(`${name} has no license file`);
                }
                return `${name} ${version}\n\n${readFileSync(join(folder, file), "utf8").trim()}\n`;
            });
            this.emitFile({
                type: "asset",
                fileName: "THIRD-PARTY-LICENSES.txt",
                source: texts.toSorted().join(`\n${"-".repeat(80)}\n\n`),
            });
        },
    };
}

/** The package that a module belongs to, unless it is part of this repository. */
function packageFolder(id: string): string | undefined {
    // Ids of modules that rolldown makes up are not paths.
    if (!existsSync(id)) {
        return undefined;
    }
    let folder = dirname(id);
    // Some packages have more package.json files inside, which only say what kind of module is there.
    while (!existsSync(join(folder, "package.json")) || readPackage(folder).version === undefined) {
        if (folder === dirname(folder)) {
            return undefined;
        }
        folder = dirname(folder);
    }
    const { name } = readPackage(folder);
    return name === "bconf" || name === "bconf-lsp" ? undefined : folder;
}

/** Where Node.js would find a dependency of the package in a folder. */
function dependencyFolder(folder: string, name: string): string {
    let parent = folder;
    while (!existsSync(join(parent, "node_modules", name))) {
        if (parent === dirname(parent)) {
            throw new Error(`Could not find ${name}, which ${folder} needs`);
        }
        parent = dirname(parent);
    }
    return realpathSync(join(parent, "node_modules", name));
}
