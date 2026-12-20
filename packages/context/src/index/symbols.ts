import { posix } from "node:path";
import { filterSecrets } from "@repo/policy";
import ts from "typescript-engine";

export type SymbolSite = {
  name: string;
  line: number;
  column: number;
  kind: "definition" | "call" | "reference";
  importedName?: string;
  importedFrom?: string;
};

type Identifier = ts.Identifier | ts.PrivateIdentifier;
type Alias = {
  imported: string;
  path: string | null;
  shadows: WeakSet<ts.Node>;
  calls: Map<Identifier, SymbolSite>;
};

export function supportsSymbols(path: string) {
  return /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path);
}

function allowed(name: string) {
  return (
    name.length > 0 && name.length <= 128 && !/\p{C}/u.test(name) && filterSecrets(name) === name
  );
}

function imports(source: ts.SourceFile) {
  const aliases = new Map<string, Alias>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const specifier = statement.moduleSpecifier;
    const path =
      ts.isStringLiteral(specifier) && /^\.{1,2}\//.test(specifier.text)
        ? posix.join(posix.dirname(source.fileName), specifier.text)
        : null;
    for (const { name, propertyName, isTypeOnly } of bindings.elements) {
      const imported = propertyName ?? name;
      if (isTypeOnly || !ts.isIdentifier(imported) || !allowed(imported.text)) continue;
      aliases.set(name.text, {
        imported: imported.text,
        path,
        shadows: new WeakSet(),
        calls: new Map(),
      });
    }
  }
  return aliases;
}

function shadowScope(declaration: ts.Node) {
  if (ts.isFunctionExpression(declaration) || ts.isClassExpression(declaration)) return declaration;
  if (
    !ts.isVariableDeclaration(declaration) &&
    !ts.isBindingElement(declaration) &&
    !ts.isParameter(declaration) &&
    !ts.isFunctionDeclaration(declaration) &&
    !ts.isClassDeclaration(declaration) &&
    !ts.isEnumDeclaration(declaration)
  )
    return null;
  let scope = declaration.parent;
  while (
    !ts.isSourceFile(scope) &&
    !ts.isBlock(scope) &&
    !ts.isFunctionLike(scope) &&
    !ts.isCatchClause(scope) &&
    !ts.isForStatement(scope) &&
    !ts.isForOfStatement(scope) &&
    !ts.isForInStatement(scope)
  )
    scope = scope.parent;
  return scope;
}

function definition(node: Identifier) {
  const { parent } = node;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent))
    return Boolean(parent.propertyName) && parent.name === node;
  return (
    (ts.isDeclarationStatement(parent) ||
      ts.isFunctionLike(parent) ||
      ts.isClassExpression(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isBindingElement(parent) ||
      ts.isParameter(parent) ||
      ts.isTypeParameterDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyAssignment(parent)) &&
    parent.name === node
  );
}

function kindOf(node: Identifier): SymbolSite["kind"] | null {
  if (definition(node)) return "definition";
  if (ts.isJsxAttribute(node.parent)) return null;
  let target: ts.Node = node;
  while (true) {
    const parent: ts.Node = target.parent;
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent))
      return parent.expression === target ? "call" : "reference";
    if (ts.isTaggedTemplateExpression(parent) && parent.tag === target) return "call";
    if (ts.isJsxOpeningLikeElement(parent) && parent.tagName === target)
      return target === node && /^[a-z]/.test(node.text) ? null : "call";
    if (
      (ts.isPropertyAccessExpression(parent) && parent.name === target) ||
      ts.isParenthesizedExpression(parent) ||
      ts.isNonNullExpression(parent) ||
      (ts.isAssertionExpression(parent) && parent.expression === target)
    ) {
      target = parent;
      continue;
    }
    return "reference";
  }
}

function collect(source: ts.SourceFile) {
  const aliases = imports(source);
  const sites: SymbolSite[] = [];
  const remaining = { definition: 256, call: 256, reference: 512 };
  let partial = false;

  function visit(node: ts.Node) {
    if (ts.isJsxClosingElement(node)) return;
    if (!ts.isIdentifier(node) && !ts.isPrivateIdentifier(node)) {
      ts.forEachChild(node, visit);
      return;
    }
    const kind = kindOf(node);
    const alias = aliases.get(node.text);
    if (alias && kind === "definition") {
      const scope = shadowScope(node.parent);
      if (scope) alias.shadows.add(scope);
    }
    if (!kind) return;
    if (!remaining[kind]) {
      partial = true;
      return;
    }
    if (!allowed(node.text)) return;
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    const site: SymbolSite = { name: node.text, kind, line: line + 1, column: character + 1 };
    if (alias && kind === "call" && !ts.isPropertyAccessExpression(node.parent))
      alias.calls.set(node, site);
    sites.push(site);
    remaining[kind]--;
  }

  visit(source);
  for (const alias of aliases.values()) {
    for (const [node, site] of alias.calls) {
      let scope: ts.Node | undefined = node.parent;
      while (scope && !alias.shadows.has(scope)) scope = scope.parent;
      if (scope) continue;
      if (alias.imported !== site.name) site.importedName = alias.imported;
      if (alias.path) site.importedFrom = alias.path;
    }
  }
  return { sites, partial };
}

export function extractSymbols(path: string, text: string) {
  if (!supportsSymbols(path) || !text || text.includes("\0")) return { sites: [], partial: false };
  const cleaned = filterSecrets(text).replace(/^\[REDACTED\]$/gm, "");
  try {
    return collect(ts.createSourceFile(path, cleaned, ts.ScriptTarget.Latest, true));
  } catch (error) {
    if (error instanceof RangeError) return { sites: [], partial: true };
    throw error;
  }
}
