// What a name in a JavaScript/TypeScript file refers to, by the language's own rules: a local declaration, an import, or
// nothing we know. No type check. A name that cannot be followed gets no link: linking it to every symbol with that name
// made most of the call graph wrong (measured on a 3,900-file project: 14% of the calls edges were real).

import ts from "typescript";

/** A name that can be followed to a symbol once every file has been read. */
export type Ref =
  | { k: "top"; file: string; name: string } // a file's own top-level name, or what it imported under that name
  | { k: "export"; file: string; name: string } // a name another file exports
  | { k: "namespace"; file: string }
  | { k: "member"; of: Ref; name: string }
  | { k: "instance"; of: Ref }; // a value whose class is `of`

export interface FileBindings {
  /** Imports and top-level values that hold a module or an instance. */
  names: Map<string, Ref>;
  /** `export { a as b } from "./x"` and `export { a as b }`. */
  exports: Map<string, Ref>;
  /** `export * from "./x"`. */
  stars: string[];
}

export interface ClassInfo {
  extends: Ref[];
  implements: Ref[];
  /** Fields that hold an instance: `scene = new Scene()`, `private scene: Scene`, a component's `props.scene`. */
  fields: Map<string, Ref>;
}

export interface CallSite {
  fromId: string;
  ref: Ref;
}

export interface FileFacts {
  bindings: FileBindings;
  classes: Map<string, ClassInfo>; // class symbol id → what it extends and holds
  calls: CallSite[];
  /** Files this one loads when it loads (`import`, `export … from`, `require`). */
  imports: string[];
  /** Files it loads later (`import()`): a lazy import is how a cycle is broken, so it is not an import edge. */
  lazyImports: string[];
}

type Scope = Map<string, Ref | null>; // null: a local we cannot follow, which still hides an outer name

const symbolId = (file: string, name: string) => `symbol:${file}#${name}`;

export interface FileInput {
  sf: ts.SourceFile;
  rel: string;
  /** Specifier → scanned file, or null. */
  resolveModule: (spec: string) => string | null;
  hasNode: (id: string) => boolean;
  includeCalls: boolean;
}

/** Reads one file's bindings, classes and calls. Its declarations must already have their nodes. */
export function readFileFacts({ sf, rel, resolveModule, hasNode, includeCalls }: FileInput): FileFacts {
  const bindings: FileBindings = { names: new Map(), exports: new Map(), stars: [] };
  const facts: FileFacts = { bindings, classes: new Map(), calls: [], imports: [], lazyImports: [] };
  const moduleOf = (node: ts.Expression | undefined): string | null =>
    node && ts.isStringLiteralLike(node) ? resolveModule(node.text) : null;
  const load = (target: string | null, lazy = false): string | null => {
    if (target) (lazy ? facts.lazyImports : facts.imports).push(target);
    return target;
  };

  const lookup = (name: string, scopes: readonly Scope[]): Ref | null => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const found = scopes[i]!.get(name);
      if (found !== undefined) return found;
    }
    return { k: "top", file: rel, name };
  };

  /** The class a type annotation names; `Foo | null` counts as `Foo`. */
  const typeRef = (type: ts.TypeNode | undefined, scopes: readonly Scope[]): Ref | null => {
    if (!type) return null;
    if (ts.isUnionTypeNode(type)) {
      const real = type.types.filter((t) => t.kind !== ts.SyntaxKind.UndefinedKeyword
        && !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword));
      return real.length === 1 ? typeRef(real[0], scopes) : null;
    }
    if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return null;
    const of = lookup(type.typeName.text, scopes);
    return of && { k: "instance", of };
  };

  /** What an initializer holds: a module (`require`, `await import`) or an instance (`new Foo()`). */
  const valueRef = (value: ts.Expression | undefined, scopes: readonly Scope[]): Ref | null => {
    if (!value) return null;
    const bare = unwrap(value);
    if (ts.isNewExpression(bare)) {
      const of = expressionRef(bare.expression, scopes, null);
      return of && { k: "instance", of };
    }
    const call = ts.isAwaitExpression(bare) ? unwrap(bare.expression) : bare;
    if (!ts.isCallExpression(call)) return null;
    const isRequire = ts.isIdentifier(call.expression) && call.expression.text === "require" && call === bare;
    const isImport = call.expression.kind === ts.SyntaxKind.ImportKeyword && call !== bare;
    const file = isRequire || isImport ? moduleOf(call.arguments[0]) : null;
    return file ? { k: "namespace", file } : null;
  };

  /** Adds every name a declaration binds; `whole` is what its value or type tells us. */
  const bind = (name: ts.BindingName, whole: Ref | null, into: Scope): void => {
    if (ts.isIdentifier(name)) { into.set(name.text, whole); return; }
    for (const el of name.elements) {
      if (ts.isOmittedExpression(el)) continue;
      const key = el.propertyName ?? el.name;
      const part: Ref | null = whole && ts.isObjectBindingPattern(name) && !el.dotDotDotToken && ts.isIdentifier(key)
        ? { k: "member", of: whole, name: key.text } : null;
      bind(el.name, part, into);
    }
  };
  const bindVariables = (list: ts.VariableDeclarationList, into: Scope, scopes: readonly Scope[]): void => {
    for (const d of list.declarations) bind(d.name, typeRef(d.type, scopes) ?? valueRef(d.initializer, scopes), into);
  };

  /** The names a node brings into scope for its children, or null when it opens no scope. */
  const scopeOf = (node: ts.Node, scopes: readonly Scope[]): Scope | null => {
    const scope: Scope = new Map();
    if (ts.isFunctionLike(node)) {
      if (ts.isFunctionExpression(node) && node.name) scope.set(node.name.text, null);
      for (const p of node.parameters) bind(p.name, typeRef(p.type, scopes), scope);
    } else if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
      const inner = [...scopes, scope];
      for (const s of node.statements) {
        if (ts.isVariableStatement(s)) bindVariables(s.declarationList, scope, inner);
        else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name) scope.set(s.name.text, null);
      }
    } else if ((ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node))
      && node.initializer && ts.isVariableDeclarationList(node.initializer)) {
      bindVariables(node.initializer, scope, scopes);
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      bind(node.variableDeclaration.name, null, scope);
    }
    return scope.size > 0 ? scope : null;
  };

  /** The symbol an expression names (`foo`, `mod.foo`, `this.field.foo`), or null. */
  const expressionRef = (node: ts.Expression, scopes: readonly Scope[], self: Ref | null): Ref | null => {
    const e = unwrap(node);
    if (ts.isIdentifier(e)) return lookup(e.text, scopes);
    if (e.kind === ts.SyntaxKind.ThisKeyword) return self;
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.name)) {
      const of = e.expression.kind === ts.SyntaxKind.SuperKeyword ? self : expressionRef(e.expression, scopes, self);
      return of && { k: "member", of, name: e.name.text };
    }
    return ts.isNewExpression(e) ? valueRef(e, scopes) : null;
  };

  const visit = (node: ts.Node, fromId: string, scopes: readonly Scope[], self: Ref | null): void => {
    // `this` changes inside a plain function and inside a nested class; an arrow keeps it.
    if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isClassLike(node)
      || (ts.isMethodDeclaration(node) && ts.isObjectLiteralExpression(node.parent)))) self = null;
    const own = scopeOf(node, scopes);
    if (own) scopes = [...scopes, own];
    const callee = ts.isCallExpression(node) || ts.isNewExpression(node) ? node.expression
      : ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node) ? componentName(node.tagName) : null;
    const ref = callee && expressionRef(callee, scopes, self);
    if (ref) facts.calls.push({ fromId, ref });
    ts.forEachChild(node, (child) => visit(child, fromId, scopes, self));
  };

  const readClass = (node: ts.ClassDeclaration): void => {
    const id = symbolId(rel, node.name!.text);
    const info: ClassInfo = { extends: [], implements: [], fields: new Map() };
    if (!facts.classes.has(id)) facts.classes.set(id, info);
    readHeritage(node.heritageClauses, info);
    const self: Ref = { k: "instance", of: { k: "top", file: rel, name: node.name!.text } };
    for (const m of node.members) {
      if (ts.isPropertyDeclaration(m) && ts.isIdentifier(m.name)) {
        const held = typeRef(m.type, []) ?? valueRef(m.initializer, []);
        if (held) info.fields.set(m.name.text, held);
      } else if (ts.isConstructorDeclaration(m)) {
        for (const p of m.parameters) {
          const held = ts.isParameterPropertyDeclaration(p, m) && ts.isIdentifier(p.name) ? typeRef(p.type, []) : null;
          if (held) info.fields.set((p.name as ts.Identifier).text, held);
        }
      }
      if (!includeCalls) continue;
      const methodId = ts.isMethodDeclaration(m) && ts.isIdentifier(m.name) ? `${id}.${m.name.text}` : null;
      // A constructor, a field or an accessor has no node of its own: its calls are the class's.
      visit(m, methodId && hasNode(methodId) ? methodId : id, [], self);
    }
  };
  const readHeritage = (clauses: ts.NodeArray<ts.HeritageClause> | undefined, info: ClassInfo): void => {
    for (const clause of clauses ?? []) {
      const refs = clause.types.map((t) => expressionRef(t.expression, [], null)).filter((r): r is Ref => r !== null);
      (clause.token === ts.SyntaxKind.ExtendsKeyword ? info.extends : info.implements).push(...refs);
    }
  };

  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s)) {
      const file = load(moduleOf(s.moduleSpecifier));
      const clause = s.importClause;
      if (!file || !clause) continue;
      if (clause.name) bindings.names.set(clause.name.text, { k: "export", file, name: "default" });
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        bindings.names.set(clause.namedBindings.name.text, { k: "namespace", file });
      } else if (clause.namedBindings) {
        for (const el of clause.namedBindings.elements) bindings.names.set(el.name.text, { k: "export", file, name: (el.propertyName ?? el.name).text });
      }
    } else if (ts.isExportDeclaration(s)) {
      const file = s.moduleSpecifier ? load(moduleOf(s.moduleSpecifier)) : rel;
      if (!file) continue;
      if (!s.exportClause) bindings.stars.push(file);
      else if (ts.isNamespaceExport(s.exportClause)) bindings.exports.set(s.exportClause.name.text, { k: "namespace", file });
      else for (const el of s.exportClause.elements) {
        const name = (el.propertyName ?? el.name).text;
        bindings.exports.set(el.name.text, s.moduleSpecifier ? { k: "export", file, name } : { k: "top", file: rel, name });
      }
    } else if (ts.isExportAssignment(s)) {
      const ref = expressionRef(s.expression, [], null);
      if (ref) bindings.exports.set("default", ref);
    } else if (ts.isVariableStatement(s)) {
      const top: Scope = new Map();
      bindVariables(s.declarationList, top, []);
      for (const [name, ref] of top) if (ref) bindings.names.set(name, ref);
    } else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name
      && s.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
      bindings.exports.set("default", { k: "top", file: rel, name: s.name.text });
    }
  }

  // Only a declaration with a node can own a call, and only top-level ones have a node: the rest of the file (test
  // suites, module setup) is not walked for calls.
  for (const s of sf.statements) {
    if (ts.isClassDeclaration(s) && s.name) readClass(s);
    else if (ts.isInterfaceDeclaration(s)) {
      const info: ClassInfo = { extends: [], implements: [], fields: new Map() };
      readHeritage(s.heritageClauses, info);
      for (const m of s.members) {
        const held = ts.isPropertySignature(m) && ts.isIdentifier(m.name) ? typeRef(m.type, []) : null;
        if (held) info.fields.set((m.name as ts.Identifier).text, held);
      }
      const id = symbolId(rel, s.name.text);
      const known = facts.classes.get(id); // an interface may be declared in parts, or beside a class of its name
      if (!known) { facts.classes.set(id, info); continue; }
      known.extends.push(...info.extends);
      for (const [name, held] of info.fields) known.fields.set(name, held);
    } else if (!includeCalls) continue;
    else if (ts.isFunctionDeclaration(s) && s.name) visit(s, symbolId(rel, s.name.text), [], null);
    else if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && hasNode(symbolId(rel, d.name.text))) visit(d.initializer, symbolId(rel, d.name.text), [], null);
      }
    }
  }

  // `import()` and `require()` can sit anywhere, but few files have one: look before walking the whole tree.
  if (/\b(import|require)\s*\(/.test(sf.text)) {
    const scan = (node: ts.Node, nested: boolean): void => {
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) load(moduleOf(node.arguments[0]), true);
        else if (ts.isIdentifier(node.expression) && node.expression.text === "require") load(moduleOf(node.arguments[0]), nested);
      }
      const inside = nested || ts.isFunctionLike(node);
      ts.forEachChild(node, (child) => scan(child, inside));
    };
    scan(sf, false);
  }
  return facts;
}

/** The expression under parentheses, `!`, `as` and `satisfies`. */
function unwrap(node: ts.Expression): ts.Expression {
  let e = node;
  while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
  return e;
}

/** `<Panel/>` calls `Panel`; `<div/>` is an element of the page, not a symbol. */
function componentName(tag: ts.JsxTagNameExpression): ts.Expression | null {
  return ts.isIdentifier(tag) ? (/^[a-z]/.test(tag.text) ? null : tag) : ts.isPropertyAccessExpression(tag) ? tag : null;
}

/** Follows refs over all files' facts. */
export class SymbolResolver {
  constructor(private files: ReadonlyMap<string, FileFacts>, private hasNode: (id: string) => boolean) {}

  /** The node id `ref` names, or null. */
  symbol(ref: Ref): string | null {
    const found = this.follow(ref, 0);
    return found?.k === "symbol" ? found.id : null;
  }

  private follow(ref: Ref, depth: number): { k: "symbol" | "instance"; id: string } | { k: "namespace"; file: string } | null {
    if (depth > 24) return null; // a cycle of re-exports
    const next = depth + 1;
    switch (ref.k) {
      case "namespace": return ref;
      case "instance": {
        const of = this.follow(ref.of, next);
        return of?.k === "symbol" ? { k: "instance", id: of.id } : null;
      }
      case "top": {
        const id = symbolId(ref.file, ref.name);
        if (this.hasNode(id)) return { k: "symbol", id };
        const bound = this.files.get(ref.file)?.bindings.names.get(ref.name);
        return bound ? this.follow(bound, next) : null;
      }
      case "export": {
        const bindings = this.files.get(ref.file)?.bindings;
        const named = bindings?.exports.get(ref.name);
        if (named) return this.follow(named, next);
        if (ref.name === "default") return null;
        const own = this.follow({ k: "top", file: ref.file, name: ref.name }, next);
        if (own) return own;
        for (const file of bindings?.stars ?? []) {
          const hit = this.follow({ k: "export", file, name: ref.name }, next);
          if (hit) return hit;
        }
        return null;
      }
      case "member": {
        const of = this.follow(ref.of, next);
        if (!of) return null;
        return of.k === "namespace" ? this.follow({ k: "export", file: of.file, name: ref.name }, next) : this.member(of.id, ref.name, next);
      }
    }
  }

  /** A method or a held instance of a class, or of the class it extends. */
  private member(classId: string, name: string, depth: number): ReturnType<SymbolResolver["follow"]> {
    if (depth > 24) return null;
    const id = `${classId}.${name}`;
    if (this.hasNode(id)) return { k: "symbol", id };
    const info = this.files.get(classId.slice("symbol:".length, classId.lastIndexOf("#")))?.classes.get(classId);
    const field = info?.fields.get(name);
    if (field) return this.follow(field, depth + 1);
    for (const parent of info?.extends ?? []) {
      const of = this.follow(parent, depth + 1);
      const hit = of?.k === "symbol" ? this.member(of.id, name, depth + 1) : null;
      if (hit) return hit;
    }
    return null;
  }
}
