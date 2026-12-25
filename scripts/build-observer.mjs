// Paseo bundles TypeScript but does not copy arbitrary source assets. This
// embeds the Mod source and the shared modules it imports into one module.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// The committed bundle does not match the observer source; `path` names the bundle.
class StaleObserverBundle extends Error {
  name = 'StaleObserverBundle';
  constructor(path) {
    super('Observer bundle is stale; run npm run build:observer');
    this.path = path;
  }
}
// An input the bundle cannot embed; the fields name the input and the import or
// name that breaks the rule.
class InvalidObserverBundle extends Error {
  name = 'InvalidObserverBundle';
  constructor(message, { sourcePath, specifier, importedName } = {}) {
    super(message);
    if (sourcePath !== undefined) this.sourcePath = sourcePath;
    if (specifier !== undefined) this.specifier = specifier;
    if (importedName !== undefined) this.importedName = importedName;
  }
}

// A command line the generator does not understand; `argument` names it.
class InvalidBuildArgument extends Error {
  name = 'InvalidBuildArgument';
  constructor(argument) {
    super(`Unknown or incomplete argument ${argument}; use [--root <folder>] [--check]`);
    this.argument = argument;
  }
}

const scriptPath = fileURLToPath(import.meta.url);
// `--root` defaults to the repository folder the script sits under.
const repositoryRoot = dirname(dirname(scriptPath));
// The one import shape the Mod may use: named, unrenamed, from `shared/`.
const SHARED_IMPORT = /^\.\.\/\.\.\/shared\/([A-Za-z0-9_-]+)\.ts$/;

// A checkout's line endings are not part of the bundle.
const normalized = text => text.replace(/\r\n?/g, '\n');
const readInput = async path => normalized(await readFile(path, 'utf8'));
const parse = (fileName, text, scriptKind) =>
  ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind);
const modifiersOf = node => ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : [];
const exported = node => modifiersOf(node).some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);

function applyEdits(text, edits) {
  return edits.sort((left, right) => right.start - left.start)
    .reduce((result, { start, end }) => result.slice(0, start) + result.slice(end), text);
}

// Names a shared module exports, so an import of a name it does not have fails.
function exportedNames(file, sourcePath) {
  const names = new Set();
  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.moduleSpecifier)
        throw new InvalidObserverBundle('A shared module may not re-export another module',
          { sourcePath, specifier: statement.moduleSpecifier.getText(file) });
      if (statement.exportClause && ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements) {
          // The payload drops the list, so only the value's own name reaches the Mod.
          if (element.propertyName)
            throw new InvalidObserverBundle('A shared module may not export a value under another name',
              { sourcePath, importedName: element.name.text });
          names.add(element.name.text);
        }
      continue;
    }
    if (ts.isExportAssignment(statement) ||
        modifiersOf(statement).some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword))
      throw new InvalidObserverBundle('A shared module may not have a default export', { sourcePath });
    if (!exported(statement)) continue;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
    } else if (statement.name && ts.isIdentifier(statement.name)) {
      names.add(statement.name.text);
    }
  }
  return names;
}

// The Mod is self-contained, so a shared module may not load anything itself.
function assertNoImports(file, sourcePath) {
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement))
      throw new InvalidObserverBundle('A shared module may not import',
        { sourcePath, specifier: statement.moduleSpecifier?.getText(file) });
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier)
      throw new InvalidObserverBundle('A shared module may not re-export another module',
        { sourcePath, specifier: statement.moduleSpecifier.getText(file) });
  }
}

// The Mod source's imports, checked against the one allowed shape, in order.
function sourceImports(file, sourcePath) {
  const imports = [];
  for (const statement of file.statements) {
    if (ts.isImportEqualsDeclaration(statement))
      throw new InvalidObserverBundle('The Mod source may import only named shared code',
        { sourcePath, specifier: statement.moduleReference.getText(file) });
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
    const clause = statement.importClause;
    if (specifier === undefined || clause === undefined || clause.isTypeOnly || clause.name)
      throw new InvalidObserverBundle('The Mod source may import only named shared code', { sourcePath, specifier });
    if (!clause.namedBindings || !ts.isNamedImports(clause.namedBindings))
      throw new InvalidObserverBundle('The Mod source may import only named shared code', { sourcePath, specifier });
    const match = SHARED_IMPORT.exec(specifier);
    if (!match)
      throw new InvalidObserverBundle('The Mod source may import only from ../../shared/<name>.ts', { sourcePath, specifier });
    const names = clause.namedBindings.elements.map(element => {
      if (element.propertyName || !ts.isIdentifier(element.name))
        throw new InvalidObserverBundle('The Mod source may not rename a shared import',
          { sourcePath, specifier, importedName: element.name.getText(file) });
      return element.name.text;
    });
    imports.push({ specifier, moduleName: match[1], names, statement });
  }
  return imports;
}

// The transpiled module without `export`: the payload is one module, so only
// the Mod source's registerObserver may be exported.
function withoutExports(text, sourcePath) {
  const file = parse(sourcePath, text, ts.ScriptKind.JS);
  const edits = [];
  for (const statement of file.statements) {
    // A local export list, `export {}` from a type-only module included: its
    // names are already declared in the payload under the same names.
    if (ts.isExportDeclaration(statement)) {
      edits.push({ start: statement.getStart(file), end: statement.getEnd() });
      continue;
    }
    const keyword = modifiersOf(statement).find(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!keyword) continue;
    let end = keyword.getEnd();
    while (end < text.length && (text[end] === ' ' || text[end] === '\t')) end++;
    edits.push({ start: keyword.getStart(file), end });
  }
  return applyEdits(text, edits);
}

function transpiled(text, sourcePath) {
  return normalized(ts.transpileModule(text, {
    fileName: sourcePath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      newLine: ts.NewLineKind.LineFeed,
      removeComments: false,
    },
  }).outputText);
}

// The source without its import declarations, keeping any comment above them.
function withoutImports(text, file) {
  const edits = [];
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    let end = statement.getEnd();
    if (text[end] === '\n') end++;
    edits.push({ start: statement.getStart(file), end });
  }
  return applyEdits(text, edits);
}

function importsDynamically(node) {
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  let found = false;
  ts.forEachChild(node, child => { if (!found && importsDynamically(child)) found = true; });
  return found;
}

// One module, no imports, and only the Mod's registration export.
function assertPayload(payload, sourcePath) {
  const file = parse(sourcePath, payload, ts.ScriptKind.JS);
  if (importsDynamically(file))
    throw new InvalidObserverBundle('The Mod bundle must not import', { sourcePath, specifier: 'import()' });
  const exports = [];
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement))
      throw new InvalidObserverBundle('The Mod bundle must not import',
        { sourcePath, specifier: statement.moduleSpecifier?.getText(file) });
    if (ts.isExportAssignment(statement) || ts.isExportDeclaration(statement) || exported(statement))
      exports.push(statement);
  }
  if (exports.length !== 1 || !ts.isFunctionDeclaration(exports[0]) ||
      exports[0].name?.text !== 'registerObserver')
    throw new InvalidObserverBundle('The Mod bundle must export only registerObserver', { sourcePath });
}

function parseArguments(argv) {
  let root = repositoryRoot;
  let check = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--check') check = true;
    else if (argument === '--root') {
      index++;
      if (index >= argv.length) throw new InvalidBuildArgument(argument);
      root = resolve(argv[index]);
    } else if (argument.startsWith('--root=')) root = resolve(argument.slice('--root='.length));
    else throw new InvalidBuildArgument(argument);
  }
  return { root, check };
}

const { root, check } = parseArguments(process.argv.slice(2));
const sourcePath = join(root, 'server', 'observer', 'observer-source.mjs');
const generatorPath = join(root, 'scripts', 'build-observer.mjs');
const bundlePath = join(root, 'server', 'observer', 'observer-assets.generated.ts');

const sourceText = await readInput(sourcePath);
const generatorText = await readInput(generatorPath);
const sourceFile = parse(sourcePath, sourceText, ts.ScriptKind.JS);

// Each imported shared module once, in import order, with the names it exports.
const shared = new Map();
for (const { specifier, moduleName, names } of sourceImports(sourceFile, sourcePath)) {
  const path = join(root, 'shared', `${moduleName}.ts`);
  if (!shared.has(path)) {
    const text = await readInput(path);
    const file = parse(path, text, ts.ScriptKind.TS);
    assertNoImports(file, path);
    shared.set(path, { path, text, exports: exportedNames(file, path) });
  }
  const { exports } = shared.get(path);
  for (const name of names)
    if (!exports.has(name))
      throw new InvalidObserverBundle(`The shared module does not export ${name}`,
        { sourcePath, specifier, importedName: name });
}

// A change to any input, even one that leaves the Mod the same, makes the old
// bundle stale: the fingerprint covers every input's path and text.
const fingerprint = createHash('sha256');
for (const input of [{ path: sourcePath, text: sourceText }, ...shared.values(),
  { path: generatorPath, text: generatorText }]) {
  fingerprint.update(relative(root, input.path).split(sep).join('/'))
    .update('\0').update(input.text).update('\0');
}
const fingerprintHex = fingerprint.digest('hex');

const payload = [...shared.values(), { path: sourcePath, text: withoutImports(sourceText, sourceFile) }]
  .map(input => input.path === sourcePath
    ? input.text.trim()
    : withoutExports(transpiled(input.text, input.path), input.path).trim())
  .join('\n\n') + '\n';
assertPayload(payload, sourcePath);
const version = createHash('sha256').update(payload).digest('hex');
const output = `// Generated by scripts/build-observer.mjs from inputs ${fingerprintHex}; do not edit.\n` +
  'export const observerAsset = ' + JSON.stringify({ version, source: payload }) + ' as const;\n';

if (check) {
  // A missing bundle is stale too; any other read failure is its own.
  const built = await readFile(bundlePath, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (built !== output) throw new StaleObserverBundle(bundlePath);
} else await writeFile(bundlePath, output);
