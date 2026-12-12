// Shared helpers for the test suite (not a test file: `node --test` only picks up
// `*.test.mjs`, so nothing here runs on its own).
//
// Why the tool-module loader exists: `tools/*.mjs` are CLI entrypoints. They run
// `process.exitCode = main(process.argv.slice(2))` at module scope and export
// nothing, so the pure helpers they own (RFC4180 escaping, the UTF-8 BOM) cannot be
// imported. Loading the file as-is would also run `main()` against the test runner's
// own argv and poison `process.exitCode`.
//
// The loader copies the file VERBATIM into a temp dir, removes only that one
// documented entrypoint line (asserted to be present, so renaming the entrypoint
// fails loudly instead of quietly testing a stale copy), appends the export list and
// imports the copy. What gets asserted is still the code in the repo, not a copy
// pasted into the test.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CLI_ENTRY_LINE = /^process\.exitCode = main\(process\.argv\.slice\(2\)\);\s*$/m;

/** Absolute path of the repo root, i.e. the parent of `tests/`. */
export const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** Absolute path of a repo-relative file (`repoPath('tools', 'archive.mjs')`). */
export function repoPath(...segments) {
    return path.join(REPO_ROOT, ...segments);
}

/**
 * Import a `tools/*.mjs` CLI module with `exportNames` grafted on.
 * `relativePath` is resolved against `tests/` (`'../tools/archive.mjs'`).
 */
export async function loadToolModule(relativePath, exportNames) {
    const sourcePath = fileURLToPath(new URL(relativePath, import.meta.url));
    const source = fs.readFileSync(sourcePath, 'utf8');
    if (!CLI_ENTRY_LINE.test(source)) {
        throw new Error(
            `${relativePath} no longer ends with "process.exitCode = main(process.argv.slice(2));" — `
            + 'update tests/_helpers.mjs loadToolModule() instead of silently testing a stale copy',
        );
    }
    const body = `${source.replace(CLI_ENTRY_LINE, '')}\nexport { ${exportNames.join(', ')} };\n`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dyim-tool-'));
    const file = path.join(dir, 'module-under-test.mjs');
    fs.writeFileSync(file, body, 'utf8');
    try {
        return await import(pathToFileURL(file).href);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
