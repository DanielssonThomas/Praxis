import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const configuration = fileURLToPath(new URL("../tsconfig.app.json", import.meta.url));
const config = ts.readConfigFile(configuration, (file) => readFileSync(file, "utf8"));
const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configuration));
const levels = ["atom", "molecule", "organism", "template", "page"];
const files = [join(sourceRoot, "main.ts"), ...sourceFiles(join(sourceRoot, "app")), ...sourceFiles(join(sourceRoot, "libs"))];
const program = ts.createProgram(files, options);
const checker = program.getTypeChecker();
const components = new Map();
const modules = new Map();
const errors = [];
let edges = 0;

function localPath(file) {
  return relative(sourceRoot, file).split(sep).join("/");
}

function library(file) {
  const [area, domain, capability] = localPath(file).split("/");
  if (area !== "libs") return undefined;
  return domain === "ui" ? `libs/ui/${capability}` : `libs/${domain}`;
}

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return extname(file) === ".ts" ? [file] : [];
  });
}

function report(file, message) {
  errors.push(`${localPath(file)}: ${message}`);
}

function targetOf(file, specifier) {
  if (!specifier || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith(".")) return undefined;
  const path = resolve(dirname(file), specifier.text);
  return [path, `${path}.ts`, join(path, "index.ts")].find((candidate) => modules.has(candidate));
}

function bindingSource(name) {
  const binding = checker.getSymbolAtLocation(name);
  if (!binding) return undefined;
  const symbol = binding.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(binding) : binding;
  return (symbol.valueDeclaration ?? symbol.declarations?.[0])?.getSourceFile().fileName;
}

// Resolve named bindings through their entry points so one import does not pick up a sibling export.
function runtimeTargets(file, node, target) {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause) return [target];
    if (clause.isTypeOnly) return [];
    const bindings = clause.namedBindings;
    const named = bindings && ts.isNamedImports(bindings)
      ? bindings.elements.filter((item) => !item.isTypeOnly).map((item) => item.name) : [];
    if (clause.name) named.push(clause.name);
    return [
      ...named.map(bindingSource).filter((source) => source && modules.has(source)),
      ...(bindings && ts.isNamespaceImport(bindings) ? [target] : []),
    ];
  }
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return [];
    if (node.exportClause && ts.isNamedExports(node.exportClause)) {
      return node.exportClause.elements.filter((item) => !item.isTypeOnly).map((item) => bindingSource(item.name))
        .filter((source) => source && modules.has(source));
    }
  }
  return target && target !== file ? [target] : [];
}

function dependencies(source) {
  const file = source.fileName;
  const targets = new Set();
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) specifier = node.arguments[0];
    const target = targetOf(file, specifier);
    if (target) {
      const targetLibrary = library(target);
      if (targetLibrary && targetLibrary !== library(file) && localPath(target) !== `${targetLibrary}/index.ts`) {
        report(file, `use the public entry point for ${targetLibrary}: ${localPath(target)}`);
      }
      if (library(file) && localPath(target).startsWith("app/pages/")) {
        report(file, `library cannot depend on an app page: ${localPath(target)}`);
      }
      if (!ts.isImportTypeNode(node)) {
        for (const dependency of runtimeTargets(file, node, target)) targets.add(dependency);
      }
    }
    node.forEachChild(visit);
  }
  visit(source);
  return targets;
}

function inspect(file, source) {
  for (const statement of source.statements) {
    if ((ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement))
        && (!file.endsWith(".model.ts") || basename(dirname(file)) !== "models")) {
      report(file, `${statement.name.text} must be declared in a models/ folder in a .model.ts file`);
    }
    if (!ts.isClassDeclaration(statement)) continue;
    for (const decorator of ts.getDecorators(statement) ?? []) {
      const call = decorator.expression;
      if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== "Component") continue;
      const layer = /-(atom|molecule|organism|template|page)\.component\.ts$/.exec(file)?.[1];
      if (layer === "page" ? !localPath(file).startsWith("app/pages/") : !layer || !library(file)) {
        report(file, "place pages in app/pages and name library components for their atomic layer");
        continue;
      }
      components.set(file, levels.indexOf(layer));
      const options = call.arguments[0];
      if (!options || !ts.isObjectLiteralExpression(options)) {
        report(file, "component must declare colocated external resources");
        continue;
      }
      for (const [name, suffix] of [["templateUrl", ".html"], ["styleUrl", ".css"]]) {
        const resource = `./${basename(file, ".ts")}${suffix}`;
        const property = options.properties.find((item) => ts.isPropertyAssignment(item) && item.name.getText(source) === name);
        if (!property || !ts.isStringLiteralLike(property.initializer) || property.initializer.text !== resource
            || !existsSync(resolve(dirname(file), resource))) {
          report(file, `${name} must point to the colocated ${resource}`);
        }
      }
    }
  }
}

function checkComposition(file, source, visited) {
  for (const target of modules.get(source)) {
    if (visited.has(target)) continue;
    visited.add(target);
    if (components.has(target)) {
      edges++;
      if (components.get(file) <= components.get(target)) {
        report(file, `composition must point to a lower layer: ${localPath(target)}`);
      }
      continue;
    }
    checkComposition(file, target, visited);
  }
}

for (const file of files) modules.set(file, undefined);
for (const file of files) {
  const source = program.getSourceFile(file);
  inspect(file, source);
  modules.set(file, dependencies(source));
}
for (const file of components.keys()) checkComposition(file, file, new Set());

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Atomic composition passed for ${components.size} components and ${edges} dependencies.`);
}
