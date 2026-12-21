import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

async function compile(name) {
  const source = await readFile(
    new URL(`../../src/${name}`, import.meta.url),
    "utf8",
  );
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
}

// Compiles one src/*.ts module and runs it in a fresh context with only the globals the
// test supplies, so a test sees exactly what the browser or app would give the module.
// `modules` maps an import specifier to what `require` returns for it, so a module
// that imports others can be given fakes or other loaded modules.
export async function loadTs(name, globals = {}, modules = {}) {
  const outputText = await compile(name);
  const exports = {};
  const require = (specifier) => {
    if (!(specifier in modules))
      throw new Error(
        `${name} imports ${specifier}, which the test did not supply`,
      );
    return modules[specifier];
  };
  const sandbox = { exports, require, window: {}, ...globals };
  vm.runInNewContext(outputText, sandbox);
  // The module's global scope, for a test that checks what the module left in it.
  Object.defineProperty(exports, "__sandbox", { value: sandbox });
  return exports;
}

// Runs a module of src/ together with everything it imports, in one context, as the page
// does. `modules` replaces single imports (fakes, or modules loaded with other globals).
export async function loadTsTree(entry, globals, modules) {
  const compiled = new Map();
  const collect = async (name) => {
    if (compiled.has(name)) return;
    compiled.set(name, "");
    const code = await compile(name);
    compiled.set(name, code);
    for (const [, specifier] of code.matchAll(/require\("([^"]+)"\)/g))
      if (!(specifier in modules)) await collect(`${specifier.slice(2)}.ts`);
  };
  await collect(entry);
  const context = vm.createContext({ ...globals });
  const loaded = new Map();
  const run = (name) => {
    if (loaded.has(name)) return loaded.get(name);
    const exports = {};
    loaded.set(name, exports);
    const require = (specifier) =>
      modules[specifier] ?? run(`${specifier.slice(2)}.ts`);
    vm.compileFunction(compiled.get(name), ["exports", "require"], {
      parsingContext: context,
      filename: name,
    })(exports, require);
    return exports;
  };
  return run(entry);
}
