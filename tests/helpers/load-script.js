// SPDX-FileCopyrightText: The pasejo Authors
// SPDX-License-Identifier: 0BSD

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..", "..");

// The name v8 records for a script compiled from `absPath`. Coverage
// counts are offsets into the source v8 ran, and the coverage provider
// remaps them against whatever source it finds for the script's URL.
// For a plain `file:///…` URL it asks vite for the module, and vite's
// module-runner transform rewrites the code (`}` becomes `};`), so the
// offsets would land on the wrong statements. A `file://localhost/…`
// URL names the same file, but vite cannot resolve it as a module, so
// the provider falls back to reading the file v8 actually ran.
function scriptFilename(absPath) {
  return `file://localhost${pathToFileURL(absPath).pathname}`;
}

// Loads one of the extension's classic scripts into the current vitest
// global context. Implemented via `vm.compileFunction` so top-level
// `const` / `let` / `function` declarations in the source become
// function-scoped (not script-global) — that lets the same script be
// reloaded across tests without `Identifier '…' has already been
// declared`. The `filename` option lets v8 coverage attribute every
// executed line back to the original source file (see `scriptFilename`).
//
// `expose` lists top-level function or const names that the test wants
// to call directly. They are returned as an object keyed by name. Pass
// `[]` (the default) when the test only cares about the script's side
// effects — installing globals, registering listeners — and not about
// reaching its internal helpers.
export function loadClassicScript(relPath, { expose = [] } = {}) {
  const absPath = path.resolve(projectRoot, relPath);
  const source = fs.readFileSync(absPath, "utf8");
  const trailer =
    expose.length === 0
      ? ""
      : `\n;return { ${expose.join(", ")} };\n`;
  const fn = vm.compileFunction(source + trailer, [], {
    filename: scriptFilename(absPath),
  });
  return fn() ?? null;
}

// Runs one of the extension's classic scripts as a script and returns its
// completion value — what `scripting.executeScript({files})` hands back as
// the injection result. Top-level declarations land on the global, so use
// this only for scripts that keep their state inside an IIFE.
export function evaluateClassicScript(relPath) {
  const absPath = path.resolve(projectRoot, relPath);
  const source = fs.readFileSync(absPath, "utf8");
  return vm.runInThisContext(source, { filename: scriptFilename(absPath) });
}
