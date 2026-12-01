import { SCRIPT_TYPES_DTS, type ScriptDiagnostic } from "@amber/shared";
import { dirname } from "node:path";
import type * as TS from "typescript";

/**
 * Type and syntax check of a custom script, before it is saved or run.
 *
 * The script is plain JavaScript, checked by the TypeScript compiler in
 * `checkJs` mode against SCRIPT_TYPES_DTS. Three in-memory files make up the
 * program: the declarations, the script, and a two-line harness that assigns
 * the script's default export to `AmberScript`. The harness is what catches a
 * missing default export, a wrong signature or a wrong return shape even in a
 * script that carries no JSDoc at all; a script that annotates itself
 * (`@type {AmberScript}`, as the template does) is also checked inside.
 *
 * Ambient types are the `webworker` library: fetch, URL, console, timers,
 * crypto, and no `document`. Node's own globals (`process`, `Buffer`,
 * `require`) are deliberately absent, and a `node:` import does not resolve:
 * the sandbox blocks what they would be used for.
 *
 * `typescript` is a runtime dependency of the server for this reason, and is
 * loaded on first use: it is several megabytes that a boot should not pay for.
 */

const DIR = "/amber-script";
const SCRIPT_FILE = `${DIR}/script.js`;
const TYPES_FILE = `${DIR}/amber.d.ts`;
const HARNESS_FILE = `${DIR}/harness.ts`;

const HARNESS_SOURCE = `import script from "./script.js";
const checked: AmberScript = script;
export default checked;
`;

function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

/** Diagnostics past this many are dropped: one typo can cascade into hundreds. */
export const MAX_DIAGNOSTICS = 50;

let loaded: Promise<typeof TS> | null = null;

function loadTypescript(): Promise<typeof TS> {
  loaded ??= import("typescript").then(
    (mod) => (mod as unknown as { default?: typeof TS }).default ?? mod,
  );
  return loaded;
}

function harnessMessage(text: string): string {
  if (/has no default export|is not a module/.test(text)) {
    return "The script must export default a function.";
  }
  return `The default export does not match AmberScript. ${text}`;
}

/**
 * Every problem in `code`, in source order. An empty list means the script
 * parses, exports a function of the right shape, and uses its arguments and
 * the ambient globals consistently with their types.
 */
export async function typecheckScript(code: string): Promise<ScriptDiagnostic[]> {
  const ts = await loadTypescript();
  const options: TS.CompilerOptions = {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    // Not `strict`: an unannotated parameter in a JavaScript file is `any`,
    // and refusing that would refuse every script without JSDoc.
    strict: false,
    strictNullChecks: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.esnext.d.ts", "lib.webworker.d.ts", "lib.webworker.iterable.d.ts"],
    types: [],
    skipLibCheck: true,
    isolatedModules: false,
  };

  const virtual = new Map<string, string>([
    [SCRIPT_FILE, code],
    [TYPES_FILE, SCRIPT_TYPES_DTS],
    [HARNESS_FILE, HARNESS_SOURCE],
  ]);
  // The compiler runs in the SERVER process, not in the sandbox, so what it
  // may read is decided here: the three in-memory files and TypeScript's own
  // bundled `lib.*.d.ts`, nothing else. Without this an `import` or a
  // `/// <reference path>` naming an absolute path would make the server open
  // that file (or, on Windows, reach out to a UNC share), and its contents
  // could come back inside a diagnostic.
  const host = ts.createCompilerHost(options, true);
  const libDir = normalizeSlashes(dirname(ts.getDefaultLibFilePath(options)));
  const isBundledLib = (name: string): boolean => {
    const file = normalizeSlashes(name);
    const base = file.slice(file.lastIndexOf("/") + 1);
    return (
      file.slice(0, file.lastIndexOf("/")).toLowerCase() === libDir.toLowerCase() &&
      /^lib\.[a-z0-9.]+\.d\.ts$/.test(base)
    );
  };
  const real = {
    fileExists: host.fileExists.bind(host),
    readFile: host.readFile.bind(host),
    getSourceFile: host.getSourceFile.bind(host),
  };
  host.fileExists = (name) => virtual.has(name) || (isBundledLib(name) && real.fileExists(name));
  host.readFile = (name) =>
    virtual.get(name) ?? (isBundledLib(name) ? real.readFile(name) : undefined);
  host.getSourceFile = (name, languageVersion, onError, shouldCreate) => {
    const text = virtual.get(name);
    if (text !== undefined) {
      return ts.createSourceFile(name, text, languageVersion, true);
    }
    return isBundledLib(name)
      ? real.getSourceFile(name, languageVersion, onError, shouldCreate)
      : undefined;
  };
  host.directoryExists = (name) => name === DIR;
  host.getDirectories = () => [];
  host.realpath = (name) => name;
  host.writeFile = () => undefined;
  host.getCurrentDirectory = () => DIR;

  const program = ts.createProgram([TYPES_FILE, SCRIPT_FILE, HARNESS_FILE], options, host);
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);

  const out: ScriptDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const text = ts
      .flattenDiagnosticMessageText(diagnostic.messageText, " ")
      // The compiler's advice here is for a project, not for a sandboxed script.
      .replace(
        / Do you need to (?:install type definitions|change your target library).*$/,
        " It is not available to a script.",
      );
    const file = diagnostic.file;
    if (file !== undefined && file.fileName === SCRIPT_FILE) {
      const { line, character } = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
      out.push({ line: line + 1, column: character + 1, message: text });
    } else if (file !== undefined && file.fileName === HARNESS_FILE) {
      out.push({ line: 1, column: 1, message: harnessMessage(text) });
    } else {
      // A compiler-level problem (options, a missing library file). Not the
      // script's fault, but it must not read as "the script is fine".
      out.push({ line: 1, column: 1, message: `The type check could not run: ${text}` });
    }
  }
  out.sort((a, b) => a.line - b.line || a.column - b.column);
  return out.slice(0, MAX_DIAGNOSTICS);
}
