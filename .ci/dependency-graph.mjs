// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix } from 'node:path';

const WORKSPACE_ROOTS = ['packages', 'services', 'apps'];
const JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_FALLBACK_IMPORT_RE = /(?:import|export)\s+(?!type\b)(?:[^'"`]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/gu;

const toPosix = value => value.replaceAll('\\', '/');
const isFile = fullPath => statSync(fullPath, { throwIfNoEntry: false })?.isFile() === true;

/**
 * Lazily resolve `@babel/parser` at graph-build time (never cached at module
 * import time) so runners like `shared.mjs` that execute `pnpm install` after
 * importing the selector still pick up the installed AST parser.
 */
function loadBabelParser(repositoryRoot) {
  const candidates = [
    join(repositoryRoot, 'package.json'),
    import.meta.url,
  ];
  for (const anchor of candidates) {
    try {
      const req = createRequire(anchor);
      const loaded = req('@babel/parser');
      if (typeof loaded?.parse === 'function') return loaded;
    } catch {
      // Try next anchor
    }
  }
  return null;
}

function readJson(fullPath) {
  try {
    return JSON.parse(readFileSync(fullPath, 'utf8'));
  } catch {
    return null;
  }
}

function loadTsPathAliases(repositoryRoot) {
  const aliases = [];
  for (const name of ['tsconfig.base.json', 'tsconfig.json']) {
    const cfg = readJson(join(repositoryRoot, name));
    const paths = cfg?.compilerOptions?.paths;
    if (!paths || typeof paths !== 'object') continue;
    const baseUrl = cfg.compilerOptions?.baseUrl ? toPosix(cfg.compilerOptions.baseUrl).replace(/^\.\//u, '') : '';
    for (const [pattern, targets] of Object.entries(paths)) {
      if (!Array.isArray(targets) || !targets.length) continue;
      aliases.push({
        pattern,
        targets: targets.map(t => toPosix(baseUrl ? posix.join(baseUrl, t) : t).replace(/^\.\//u, '')),
      });
    }
  }
  return aliases;
}

function resolvePackageExportsTarget(exportValue) {
  if (typeof exportValue === 'string') return exportValue;
  if (!exportValue || typeof exportValue !== 'object') return null;
  for (const key of ['types', 'import', 'default', 'node']) {
    if (key in exportValue) {
      const nested = resolvePackageExportsTarget(exportValue[key]);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Load workspace packages and compute reverse dependencies:
 * componentDir -> Set<dependentComponentDir> (transitive).
 */
export function buildWorkspaceGraph(repositoryRoot) {
  const nameToComponent = new Map();
  const packageMetadata = new Map();
  const directDeps = new Map();
  const componentDirs = [];

  const registerPkg = componentDir => {
    const pkg = readJson(join(repositoryRoot, componentDir, 'package.json'));
    if (!pkg?.name) return;
    componentDirs.push(componentDir);
    nameToComponent.set(pkg.name, componentDir);
    packageMetadata.set(componentDir, pkg);
    directDeps.set(componentDir, pkg);
  };

  for (const group of WORKSPACE_ROOTS) {
    const groupPath = join(repositoryRoot, group);
    if (!existsSync(groupPath)) continue;
    for (const entry of readdirSync(groupPath)) {
      registerPkg(`${group}/${entry}`);
    }
  }
  registerPkg('application');

  const reverseDeps = new Map(componentDirs.map(dir => [dir, new Set()]));
  for (const [componentDir, pkg] of directDeps) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
    for (const depName of Object.keys(deps)) {
      const target = nameToComponent.get(depName);
      if (target && target !== componentDir) {
        reverseDeps.get(target)?.add(componentDir);
      }
    }
  }

  const transitive = new Map();
  for (const source of componentDirs) {
    const visited = new Set();
    const queue = [...(reverseDeps.get(source) ?? [])];
    while (queue.length) {
      const next = queue.shift();
      if (visited.has(next)) continue;
      visited.add(next);
      for (const upstream of reverseDeps.get(next) ?? []) {
        if (!visited.has(upstream)) queue.push(upstream);
      }
    }
    transitive.set(source, visited);
  }

  return { nameToComponent, packageMetadata, reverseDeps: transitive };
}

function candidatePaths(candidate) {
  const normalized = toPosix(candidate).replace(/^\.\//u, '');
  const tryPaths = [];
  if (/\.(?:[cm]?[jt]sx?|json)$/u.test(normalized)) {
    tryPaths.push(normalized);
    if (/\.[cm]?js$/u.test(normalized)) {
      tryPaths.push(normalized.replace(/\.([cm]?)js$/u, '.$1ts'));
      tryPaths.push(normalized.replace(/\.js$/u, '.tsx'));
    }
    if (/^dist\//u.test(normalized) || normalized.includes('/dist/')) {
      tryPaths.push(normalized.replace(/\/dist\//u, '/src/').replace(/\.([cm]?)js$/u, '.$1ts'));
    }
  } else {
    for (const ext of JS_EXTENSIONS) tryPaths.push(`${normalized}${ext}`);
    for (const ext of JS_EXTENSIONS) tryPaths.push(`${normalized}/index${ext}`);
  }
  return tryPaths;
}

function resolveJsCandidate(repositoryRoot, candidate) {
  for (const rel of candidatePaths(candidate)) {
    if (isFile(join(repositoryRoot, rel))) return rel;
  }
  return null;
}

function resolvePackageEntry(repositoryRoot, componentDir, subpath, packageMetadata) {
  const pkg = packageMetadata.get(componentDir);
  if (pkg?.exports && typeof pkg.exports === 'object') {
    const exportKey = subpath ? `./${subpath}` : '.';
    if (exportKey in pkg.exports) {
      const target = resolvePackageExportsTarget(pkg.exports[exportKey]);
      if (target) {
        const resolved = resolveJsCandidate(repositoryRoot, posix.join(componentDir, target));
        if (resolved) return resolved;
      }
    }
  }
  if (!subpath) {
    if (typeof pkg?.types === 'string') {
      const resolved = resolveJsCandidate(repositoryRoot, posix.join(componentDir, pkg.types));
      if (resolved) return resolved;
    }
    if (typeof pkg?.main === 'string') {
      const resolved = resolveJsCandidate(repositoryRoot, posix.join(componentDir, pkg.main));
      if (resolved) return resolved;
    }
    for (const candidate of [`${componentDir}/src/index`, `${componentDir}/index`]) {
      const resolved = resolveJsCandidate(repositoryRoot, candidate);
      if (resolved) return resolved;
    }
    return null;
  }
  return resolveJsCandidate(repositoryRoot, `${componentDir}/${subpath}`)
    ?? resolveJsCandidate(repositoryRoot, `${componentDir}/src/${subpath}`);
}

function resolveTsAlias(repositoryRoot, specifier, tsAliases) {
  const missingCandidates = [];
  let matchedPattern = false;
  for (const { pattern, targets } of tsAliases) {
    const starIndex = pattern.indexOf('*');
    if (starIndex === -1) {
      if (specifier !== pattern) continue;
      matchedPattern = true;
      for (const target of targets) {
        const resolved = resolveJsCandidate(repositoryRoot, target);
        if (resolved) return { resolved, matched: true, missingCandidates };
        missingCandidates.push(...candidatePaths(target));
      }
    } else {
      const prefix = pattern.slice(0, starIndex);
      const suffix = pattern.slice(starIndex + 1);
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      matchedPattern = true;
      const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
      for (const target of targets) {
        const substituted = target.replaceAll('*', matched);
        const resolved = resolveJsCandidate(repositoryRoot, substituted);
        if (resolved) return { resolved, matched: true, missingCandidates };
        missingCandidates.push(...candidatePaths(substituted));
      }
    }
  }
  return { resolved: null, matched: matchedPattern, missingCandidates };
}

function collectDeclaredNames(idNode, targetSet) {
  if (!idNode) return;
  if (idNode.type === 'Identifier') targetSet.add(idNode.name);
  else if (idNode.type === 'ObjectPattern') {
    for (const prop of idNode.properties) {
      if (prop.type === 'RestElement') collectDeclaredNames(prop.argument, targetSet);
      else collectDeclaredNames(prop.value, targetSet);
    }
  } else if (idNode.type === 'ArrayPattern') {
    for (const el of idNode.elements) {
      if (el) collectDeclaredNames(el, targetSet);
    }
  } else if (idNode.type === 'AssignmentPattern') {
    collectDeclaredNames(idNode.left, targetSet);
  }
}

function expressionHasCall(node) {
  if (!node || typeof node !== 'object') return false;
  if (
    node.type === 'CallExpression'
    || node.type === 'NewExpression'
    || node.type === 'AwaitExpression'
    || node.type === 'AssignmentExpression'
    || node.type === 'UpdateExpression'
  ) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
    if (key === 'body' && (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression')) continue;
    if (Array.isArray(value)) {
      if (value.some(expressionHasCall)) return true;
    } else if (value && typeof value === 'object' && typeof value.type === 'string') {
      if (expressionHasCall(value)) return true;
    }
  }
  return false;
}

function classHasStaticBlock(decl) {
  return Boolean(decl?.body?.body?.some(member =>
    member?.type === 'StaticBlock'
    || (member?.type === 'ClassProperty' && member.static && expressionHasCall(member.value))));
}

function statementHasSideEffects(stmt) {
  if (!stmt) return false;
  switch (stmt.type) {
    case 'ImportDeclaration':
    case 'ExportAllDeclaration':
    case 'TSTypeAliasDeclaration':
    case 'TSInterfaceDeclaration':
    case 'FunctionDeclaration':
    case 'EmptyStatement':
      return false;
    case 'ClassDeclaration':
      return classHasStaticBlock(stmt);
    case 'ExportNamedDeclaration':
      if (stmt.exportKind === 'type') return false;
      return stmt.declaration ? statementHasSideEffects(stmt.declaration) : false;
    case 'ExportDefaultDeclaration':
      if (!stmt.declaration) return false;
      if (stmt.declaration.type === 'ClassDeclaration' || stmt.declaration.type === 'ClassExpression') {
        return classHasStaticBlock(stmt.declaration);
      }
      return expressionHasCall(stmt.declaration);
    case 'VariableDeclaration':
      return stmt.declarations.some(d => expressionHasCall(d.init));
    default:
      return true;
  }
}

function parseJsModuleFallback(content) {
  const imports = [];
  for (const match of content.matchAll(JS_FALLBACK_IMPORT_RE)) {
    const specifier = match[1] ?? match[2] ?? match[3];
    if (specifier) imports.push({ specifier, symbols: '*' });
  }
  return { imports, reexports: [], ownExports: new Set(), dynamicImports: 0, parsedAsEsm: false, hasSideEffects: true, usedFallback: true };
}

// Parse results are immutable module facts: they depend only on the file
// content and the TSX/JSX parser mode. Cache them across graph builds so
// repeated route()/selection calls do not reparse the same ~hundreds of files,
// while an in-place content rewrite always misses the cache.
const parseCaches = new Map();
const parseCacheCounters = { hits: 0, misses: 0, parserInvocations: 0 };

/** Diagnostics for the process-local parse cache; intended for regression tests. */
export function getDependencyGraphCacheStats() {
  let entries = 0;
  for (const bucket of parseCaches.values()) entries += bucket.size;
  return { ...parseCacheCounters, entries };
}

function parseJsModuleWithBabel(content, isTsx, babelParser) {
  let ast;
  try {
    parseCacheCounters.parserInvocations += 1;
    ast = babelParser.parse(content, {
      sourceType: 'unambiguous',
      plugins: isTsx ? ['typescript', 'jsx'] : ['typescript'],
      errorRecovery: false,
    });
  } catch {
    return parseJsModuleFallback(content);
  }

  const imports = [];
  const reexports = [];
  const ownExports = new Set();
  let dynamicImports = 0;
  let hasCjsExports = false;
  let hasTypeDeclarations = false;
  const hasSideEffects = Array.isArray(ast.program?.body) && ast.program.body.some(statementHasSideEffects);

  const visitNode = node => {
    if (!node || typeof node !== 'object') return;
    switch (node.type) {
      case 'TSInterfaceDeclaration':
      case 'TSTypeAliasDeclaration': {
        hasTypeDeclarations = true;
        break;
      }
      case 'ImportDeclaration': {
        if (node.importKind === 'type' || node.importKind === 'typeof') {
          hasTypeDeclarations = true;
          break;
        }
        const specifier = node.source?.value;
        if (!specifier) break;
        if (!node.specifiers?.length) {
          imports.push({ specifier, symbols: '*' });
          break;
        }
        const symbols = new Set();
        let hasRuntime = false;
        let wildcard = false;
        for (const spec of node.specifiers) {
          if (spec.importKind === 'type' || spec.importKind === 'typeof') continue;
          hasRuntime = true;
          if (spec.type === 'ImportNamespaceSpecifier') {
            wildcard = true;
          } else if (spec.type === 'ImportDefaultSpecifier') {
            symbols.add('default');
          } else if (spec.type === 'ImportSpecifier') {
            symbols.add(spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value);
          }
        }
        if (hasRuntime) imports.push({ specifier, symbols: wildcard ? '*' : symbols });
        break;
      }
      case 'ExportNamedDeclaration': {
        if (node.exportKind === 'type') {
          hasTypeDeclarations = true;
          break;
        }
        if (node.source?.value) {
          const specifier = node.source.value;
          const exportedToSource = new Map();
          const sourceSymbols = new Set();
          let wildcard = false;
          for (const spec of node.specifiers ?? []) {
            if (spec.exportKind === 'type') continue;
            const exportedName = spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value;
            ownExports.add(exportedName);
            if (spec.type === 'ExportNamespaceSpecifier') {
              wildcard = true;
            } else if (spec.type === 'ExportDefaultSpecifier') {
              sourceSymbols.add('default');
              exportedToSource.set(exportedName, 'default');
            } else if (spec.type === 'ExportSpecifier') {
              const localName = spec.local.type === 'Identifier' ? spec.local.name : spec.local.value;
              sourceSymbols.add(localName);
              exportedToSource.set(exportedName, localName);
            }
          }
          if (wildcard) {
            reexports.push({ specifier, symbols: '*', exportedToSource: null });
          } else if (sourceSymbols.size) {
            reexports.push({ specifier, symbols: sourceSymbols, exportedToSource });
          }
        } else if (node.declaration) {
          const decl = node.declaration;
          if (decl.type === 'VariableDeclaration') {
            for (const item of decl.declarations) collectDeclaredNames(item.id, ownExports);
          } else if (decl.id?.name) {
            ownExports.add(decl.id.name);
          }
        } else {
          for (const spec of node.specifiers ?? []) {
            if (spec.exportKind === 'type') continue;
            const exportedName = spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value;
            ownExports.add(exportedName);
          }
        }
        break;
      }
      case 'ExportAllDeclaration': {
        if (node.exportKind === 'type') {
          hasTypeDeclarations = true;
          break;
        }
        if (!node.source?.value) break;
        reexports.push({ specifier: node.source.value, symbols: '*', exportedToSource: null });
        break;
      }
      case 'ExportDefaultDeclaration': {
        ownExports.add('default');
        break;
      }
      case 'CallExpression': {
        if (node.callee?.type === 'Import') {
          const arg = node.arguments?.[0];
          if (arg?.type === 'StringLiteral') imports.push({ specifier: arg.value, symbols: '*' });
          else dynamicImports += 1;
        } else if (node.callee?.type === 'Identifier' && node.callee.name === 'require') {
          const arg = node.arguments?.[0];
          if (arg?.type === 'StringLiteral') imports.push({ specifier: arg.value, symbols: '*' });
          else dynamicImports += 1;
        }
        break;
      }
      case 'AssignmentExpression': {
        const left = node.left;
        if (left?.type === 'MemberExpression' && left.object?.type === 'Identifier'
          && (left.object.name === 'module' || left.object.name === 'exports')) {
          hasCjsExports = true;
        }
        break;
      }
      default:
        break;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
      if (Array.isArray(value)) {
        for (const child of value) visitNode(child);
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        visitNode(value);
      }
    }
  };

  visitNode(ast.program);
  const parsedAsEsm = ast.program?.sourceType === 'module' && !hasCjsExports;
  return { imports, reexports, ownExports, dynamicImports, parsedAsEsm, hasSideEffects, hasTypeDeclarations, usedFallback: false };
}

/**
 * Parse a JS/TS module via `@babel/parser` (falling back to regex only when
 * `@babel/parser` is unavailable in a bare checkout), reusing content-keyed
 * results across builds. Extracts runtime imports, aliased/wildcard re-exports,
 * own value exports, top-level side effects, and whether the file is clean ESM.
 */
function parseJsModule(content, relPath, babelParser) {
  const isTsx = /\.[cm]?tsx$/u.test(relPath) || /\.jsx$/u.test(relPath);
  const cacheKey = `${babelParser ? 'babel' : 'fallback'}:${isTsx ? 'tsx' : 'ts'}`;
  let bucket = parseCaches.get(cacheKey);
  if (!bucket) {
    bucket = new Map();
    parseCaches.set(cacheKey, bucket);
  }
  if (bucket.has(content)) {
    parseCacheCounters.hits += 1;
    return bucket.get(content);
  }
  parseCacheCounters.misses += 1;
  const result = babelParser ? parseJsModuleWithBabel(content, isTsx, babelParser) : parseJsModuleFallback(content);
  bucket.set(content, result);
  return result;
}

function resolveJsSpecifier(repositoryRoot, fromRelPath, specifier, workspace, tsAliases) {
  if (specifier.startsWith('.')) {
    const baseDir = toPosix(dirname(fromRelPath));
    const target = posix.normalize(posix.join(baseDir, specifier));
    if (target.startsWith('..')) return { resolved: null, external: false, missingCandidates: [] };
    const resolved = resolveJsCandidate(repositoryRoot, target);
    return { resolved, external: false, missingCandidates: resolved ? [] : candidatePaths(target) };
  }
  if (specifier.startsWith('@sciencediscovery/')) {
    const parts = specifier.split('/');
    const pkgName = `${parts[0]}/${parts[1]}`;
    const componentDir = workspace.nameToComponent.get(pkgName);
    if (componentDir) {
      const resolved = resolvePackageEntry(repositoryRoot, componentDir, parts.slice(2).join('/'), workspace.packageMetadata);
      const subpath = parts.slice(2).join('/');
      const fallbackTargets = subpath
        ? [...candidatePaths(`${componentDir}/${subpath}`), ...candidatePaths(`${componentDir}/src/${subpath}`)]
        : [];
      return { resolved, external: false, missingCandidates: resolved ? [] : fallbackTargets };
    }
  }
  const aliased = resolveTsAlias(repositoryRoot, specifier, tsAliases);
  if (aliased.resolved) return { resolved: aliased.resolved, external: false, missingCandidates: aliased.missingCandidates };
  if (aliased.matched) return { resolved: null, external: false, missingCandidates: aliased.missingCandidates };
  return { resolved: null, external: true, missingCandidates: [] };
}

const PY_AST_SCRIPT = `
import ast, json, sys
out = {}
for path in json.load(sys.stdin):
    try:
        with open(path, 'r', encoding='utf-8') as f:
            tree = ast.parse(f.read(), filename=path)
    except Exception:
        out[path] = {'imports': [], 'error': True}
        continue
    imports = []
    def walk(node, in_type_checking=False):
        if isinstance(node, ast.If):
            test = node.test
            is_tc = (isinstance(test, ast.Name) and test.id == 'TYPE_CHECKING') or (
                isinstance(test, ast.Attribute) and test.attr == 'TYPE_CHECKING'
            )
            if is_tc:
                for child in node.orelse:
                    walk(child, False)
                return
        if not in_type_checking:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imports.append({'kind': 'import', 'module': alias.name, 'names': [], 'level': 0})
            elif isinstance(node, ast.ImportFrom):
                imports.append({
                    'kind': 'from',
                    'module': node.module or '',
                    'names': [a.name for a in node.names],
                    'level': node.level or 0,
                })
        for child in ast.iter_child_nodes(node):
            walk(child, in_type_checking)
    walk(tree)
    out[path] = {'imports': imports, 'error': False}
print(json.dumps(out))
`;

function parsePythonBatch(repositoryRoot, relPaths) {
  if (!relPaths.length) return { data: {}, status: 'none', errors: 0 };
  const absToRel = new Map(relPaths.map(rel => [join(repositoryRoot, rel), rel]));
  for (const bin of ['python3', 'python']) {
    const res = spawnSync(bin, ['-c', PY_AST_SCRIPT], {
      input: JSON.stringify([...absToRel.keys()]),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15_000,
    });
    if (res.status === 0 && res.stdout) {
      try {
        const parsed = JSON.parse(res.stdout);
        const data = {};
        let errors = 0;
        for (const [abs, info] of Object.entries(parsed)) {
          if (info?.error) errors += 1;
          data[absToRel.get(abs) ?? abs] = info;
        }
        return { data, status: errors > 0 ? 'partial-error' : 'ok', errors };
      } catch {
        // Fall through
      }
    }
  }
  return { data: null, status: 'unavailable', errors: relPaths.length };
}

function resolvePythonEntry(repositoryRoot, fromRelPath, item, pythonRoots) {
  const results = [];
  const baseDir = toPosix(dirname(fromRelPath));
  if (item.level > 0) {
    let anchor = baseDir;
    for (let i = 1; i < item.level; i += 1) anchor = toPosix(dirname(anchor));
    const modPath = item.module ? item.module.replaceAll('.', '/') : '';
    const target = modPath ? posix.join(anchor, modPath) : anchor;
    for (const candidate of [`${target}.py`, `${target}/__init__.py`]) {
      if (isFile(join(repositoryRoot, candidate))) results.push(candidate);
    }
    for (const name of item.names) {
      if (name === '*') continue;
      const memberBase = posix.join(target, name);
      for (const candidate of [`${memberBase}.py`, `${memberBase}/__init__.py`]) {
        if (isFile(join(repositoryRoot, candidate))) results.push(candidate);
      }
    }
    return results;
  }

  const roots = new Set(pythonRoots);
  const serviceRoot = fromRelPath.match(/^(?:services\/[^/]+|application)/u)?.[0];
  if (serviceRoot) {
    roots.add(`${serviceRoot}/src`);
    roots.add(serviceRoot);
  }
  const modPath = item.module.replaceAll('.', '/');
  if (!modPath) return results;
  for (const prefix of roots) {
    for (const candidate of [`${prefix}/${modPath}.py`, `${prefix}/${modPath}/__init__.py`]) {
      if (isFile(join(repositoryRoot, candidate))) results.push(candidate);
    }
    if (item.kind === 'from') {
      for (const name of item.names) {
        if (name === '*') continue;
        for (const candidate of [`${prefix}/${modPath}/${name}.py`, `${prefix}/${modPath}/${name}/__init__.py`]) {
          if (isFile(join(repositoryRoot, candidate))) results.push(candidate);
        }
      }
    }
  }
  return results;
}

function findConftestFiles(repositoryRoot, pyTestFile) {
  const found = [];
  let dir = toPosix(dirname(pyTestFile));
  while (dir && dir !== '.') {
    const candidate = `${dir}/conftest.py`;
    if (isFile(join(repositoryRoot, candidate))) found.push(candidate);
    if (/^(?:services\/[^/]+|application)$/u.test(dir)) break;
    dir = toPosix(dirname(dir));
  }
  return found;
}

/**
 * Merge newly needed symbols into `seenSymbols.get(file)` and return only the
 * unvisited delta so multi-import barrels are never truncated by import order.
 */
function mergeNeededSymbols(seenSymbols, file, neededSymbols) {
  const existing = seenSymbols.get(file);
  if (existing === '*') return null;
  if (neededSymbols === '*') {
    seenSymbols.set(file, '*');
    return '*';
  }
  if (!existing) {
    seenSymbols.set(file, new Set(neededSymbols));
    return neededSymbols;
  }
  const delta = new Set();
  for (const sym of neededSymbols) {
    if (!existing.has(sym)) {
      existing.add(sym);
      delta.add(sym);
    }
  }
  return delta.size ? delta : null;
}

/**
 * Build a reverse dependency index from source files to the test files that
 * depend on them, distinguishing direct imports from transitive/barrel edges,
 * alongside workspace reverse dependencies and resolution statistics.
 */
export function buildDependencyGraph(repositoryRoot, testSources, { requireBabel = process.env.CI === '1', changedPaths = [], directImportsOnly = false } = {}) {
  const started = Date.now();
  const changedSet = new Set(changedPaths.map(toPosix));
  const normalizedTests = testSources.map(toPosix).filter(rel => isFile(join(repositoryRoot, rel)));
  const hasJsTests = normalizedTests.some(rel => /\.(?:[cm]?[jt]sx?)$/u.test(rel));
  const babelParser = loadBabelParser(repositoryRoot);
  if (requireBabel && hasJsTests && !babelParser) {
    throw new Error('CI dependency graph requires @babel/parser to parse JS/TS test dependencies');
  }

  const workspace = buildWorkspaceGraph(repositoryRoot);
  const tsAliases = loadTsPathAliases(repositoryRoot);
  const directImports = new Map();
  const transitiveImports = new Map();
  const reverseImports = new Map();
  const jsCache = new Map();
  const exportClosureCache = new Map();

  let unresolvedSpecifiers = 0;
  let dynamicImports = 0;
  let jsFallbackCount = 0;
  const jsFallbackSamples = [];
  const unresolvedSamples = [];
  const executionEffectCache = new Map();

  const addEdge = (map, source, testFile) => {
    let set = map.get(source);
    if (!set) {
      set = new Set();
      map.set(source, set);
    }
    set.add(testFile);
  };

  const recordUnresolved = (fromRel, specifier) => {
    unresolvedSpecifiers += 1;
    if (unresolvedSamples.length < 20) unresolvedSamples.push(`${fromRel} -> ${specifier}`);
  };

  const getJsInfo = relPath => {
    if (jsCache.has(relPath)) return jsCache.get(relPath);
    if (relPath.endsWith('.json')) {
      const dataLeaf = { imports: [], reexports: [], ownExports: new Set(['default']), parsedAsEsm: true, hasSideEffects: false, missingTargets: [] };
      jsCache.set(relPath, dataLeaf);
      return dataLeaf;
    }
    let content;
    try {
      content = readFileSync(join(repositoryRoot, relPath), 'utf8');
    } catch {
      const empty = { imports: [], reexports: [], ownExports: new Set(), parsedAsEsm: false, hasSideEffects: true, missingTargets: [] };
      jsCache.set(relPath, empty);
      return empty;
    }
    const ast = parseJsModule(content, relPath, babelParser);
    if (babelParser && ast.usedFallback) {
      jsFallbackCount += 1;
      if (jsFallbackSamples.length < 20) jsFallbackSamples.push(relPath);
    }
    dynamicImports += ast.dynamicImports;
    const resolvedImports = [];
    const missingTargets = [];
    for (const item of ast.imports) {
      const { resolved, external, missingCandidates } = resolveJsSpecifier(repositoryRoot, relPath, item.specifier, workspace, tsAliases);
      for (const candidate of missingCandidates) missingTargets.push(candidate);
      if (resolved) resolvedImports.push({ target: resolved, symbols: item.symbols });
      else if (!external) recordUnresolved(relPath, item.specifier);
    }
    const resolvedReexports = [];
    for (const item of ast.reexports) {
      const { resolved, external, missingCandidates } = resolveJsSpecifier(repositoryRoot, relPath, item.specifier, workspace, tsAliases);
      for (const candidate of missingCandidates) missingTargets.push(candidate);
      if (resolved) resolvedReexports.push({ target: resolved, symbols: item.symbols, exportedToSource: item.exportedToSource });
      else if (!external) recordUnresolved(relPath, item.specifier);
    }
    const info = {
      imports: resolvedImports,
      reexports: resolvedReexports,
      ownExports: ast.ownExports,
      parsedAsEsm: ast.parsedAsEsm,
      hasSideEffects: ast.hasSideEffects,
      hasTypeDeclarations: Boolean(ast.hasTypeDeclarations),
      missingTargets,
    };
    jsCache.set(relPath, info);
    return info;
  };

  const getExportedSymbols = (relPath, visiting = new Set()) => {
    if (exportClosureCache.has(relPath)) return exportClosureCache.get(relPath);
    if (visiting.has(relPath)) return new Set();
    visiting.add(relPath);
    const info = getJsInfo(relPath);
    const symbols = new Set(info.ownExports);
    for (const reexport of info.reexports) {
      if (reexport.symbols === '*') {
        for (const sym of getExportedSymbols(reexport.target, visiting)) symbols.add(sym);
      } else {
        for (const sym of reexport.symbols) symbols.add(sym);
      }
    }
    visiting.delete(relPath);
    exportClosureCache.set(relPath, symbols);
    return symbols;
  };

  const intersectsSymbols = (neededSymbols, targetFile) => {
    const info = getJsInfo(targetFile);
    if (info.hasSideEffects) return true;
    const exported = getExportedSymbols(targetFile);
    // Cleanly parsed pure ESM with zero value exports and no side effects exports no runtime symbol.
    if (exported.size === 0) return !info.parsedAsEsm;
    if (neededSymbols === '*') return true;
    for (const sym of neededSymbols) {
      if (exported.has(sym)) return true;
    }
    return false;
  };

  // True when importing `relPath` executes top-level side effects directly or
  // transitively through its own imports/re-exports (used to keep execution edges).
  const hasModuleExecutionEffect = (relPath, visiting = new Set()) => {
    if (executionEffectCache.has(relPath)) return { effect: executionEffectCache.get(relPath), hitCycle: false };
    if (visiting.has(relPath)) return { effect: false, hitCycle: true };
    visiting.add(relPath);
    const info = getJsInfo(relPath);
    const isPureTypeOnly = info.parsedAsEsm && info.hasTypeDeclarations && !info.hasSideEffects
      && info.ownExports.size === 0 && info.reexports.length === 0 && info.imports.length === 0;
    let effect = info.hasSideEffects || !info.parsedAsEsm || (changedSet.has(relPath) && !isPureTypeOnly);
    let hitCycle = false;
    if (!effect) {
      for (const imp of info.imports) {
        const sub = hasModuleExecutionEffect(imp.target, visiting);
        if (sub.effect) { effect = true; break; }
        if (sub.hitCycle) hitCycle = true;
      }
    }
    if (!effect) {
      for (const reexp of info.reexports) {
        const sub = hasModuleExecutionEffect(reexp.target, visiting);
        if (sub.effect) { effect = true; break; }
        if (sub.hitCycle) hitCycle = true;
      }
    }
    visiting.delete(relPath);
    // Never cache a tentative `false` when a cycle cut off recursion; only cache
    // definite `true` or cycle-free `false` so test order cannot alter results.
    if (effect || !hitCycle) executionEffectCache.set(relPath, effect);
    return { effect, hitCycle };
  };

  const pythonRoots = ['application', 'application/src'];
  const pyFilesToParse = new Set();
  for (const rel of normalizedTests) {
    if (rel.endsWith('.py')) {
      pyFilesToParse.add(rel);
      for (const conftest of findConftestFiles(repositoryRoot, rel)) pyFilesToParse.add(conftest);
    }
  }
  const pyCache = new Map();
  const pyQueue = [...pyFilesToParse];
  const parsedPy = new Set();
  let pythonStatus = pyQueue.length ? 'ok' : 'none';
  let pythonErrors = 0;

  while (pyQueue.length) {
    const batch = pyQueue.splice(0, pyQueue.length).filter(p => !parsedPy.has(p));
    if (!batch.length) break;
    for (const p of batch) parsedPy.add(p);
    const batchResult = parsePythonBatch(repositoryRoot, batch);
    if (batchResult.status === 'unavailable') pythonStatus = 'unavailable';
    else if (batchResult.status === 'partial-error' && pythonStatus !== 'unavailable') pythonStatus = 'partial-error';
    pythonErrors += batchResult.errors;
    const parsedBatch = batchResult.data ?? {};
    for (const pyPath of batch) {
      const info = parsedBatch[pyPath] ?? { imports: [], error: false };
      const deps = new Set();
      for (const item of info.imports) {
        const resolvedList = resolvePythonEntry(repositoryRoot, pyPath, item, pythonRoots);
        if (!resolvedList.length && item.level > 0) recordUnresolved(pyPath, item.module || '.');
        for (const resolved of resolvedList) {
          deps.add(resolved);
          if (!parsedPy.has(resolved)) pyQueue.push(resolved);
        }
      }
      pyCache.set(pyPath, [...deps]);
    }
  }

  for (const testFile of normalizedTests) {
    if (testFile.endsWith('.py')) {
      const initial = new Set([testFile, ...findConftestFiles(repositoryRoot, testFile)]);
      const visited = new Set(initial);
      const queue = [...initial];
      let firstHop = true;
      while (queue.length) {
        const levelSize = queue.length;
        for (let i = 0; i < levelSize; i += 1) {
          const current = queue.shift();
          if (current !== testFile && firstHop) {
            addEdge(directImports, current, testFile);
            addEdge(reverseImports, current, testFile);
          }
          for (const dep of pyCache.get(current) ?? []) {
            addEdge(firstHop ? directImports : transitiveImports, dep, testFile);
            addEdge(reverseImports, dep, testFile);
            if (!visited.has(dep)) {
              visited.add(dep);
              queue.push(dep);
            }
          }
        }
        firstHop = false;
      }
      continue;
    }

    if (!/\.(?:[cm]?[jt]sx?)$/u.test(testFile)) continue;
    const seenSymbols = new Map([[testFile, '*']]);
    const info = getJsInfo(testFile);
    const queue = [];
    for (const missing of info.missingTargets) {
      addEdge(directImports, missing, testFile);
      addEdge(reverseImports, missing, testFile);
    }
    for (const imp of info.imports) {
      addEdge(directImports, imp.target, testFile);
      addEdge(reverseImports, imp.target, testFile);
      if (directImportsOnly) continue;
      const delta = mergeNeededSymbols(seenSymbols, imp.target, imp.symbols);
      if (delta) queue.push({ file: imp.target, neededSymbols: delta });
    }
    if (directImportsOnly) continue;

    while (queue.length) {
      const { file, neededSymbols } = queue.shift();
      const mod = getJsInfo(file);
      for (const missing of mod.missingTargets) {
        addEdge(transitiveImports, missing, testFile);
        addEdge(reverseImports, missing, testFile);
      }
      for (const reexp of mod.reexports) {
        let nextSymbols;
        if (reexp.symbols === '*') {
          nextSymbols = neededSymbols;
        } else if (neededSymbols === '*') {
          nextSymbols = reexp.symbols;
        } else {
          nextSymbols = new Set();
          for (const sym of neededSymbols) {
            const sourceSym = reexp.exportedToSource?.get(sym);
            if (sourceSym) nextSymbols.add(sourceSym);
          }
        }
        const symbolMatch = (nextSymbols === '*' || nextSymbols.size > 0) && intersectsSymbols(nextSymbols, reexp.target);
        const executionMatch = hasModuleExecutionEffect(reexp.target).effect;
        if (!symbolMatch && !executionMatch) continue;
        addEdge(transitiveImports, reexp.target, testFile);
        addEdge(reverseImports, reexp.target, testFile);
        const effectiveSymbols = symbolMatch ? nextSymbols : new Set();
        const delta = mergeNeededSymbols(seenSymbols, reexp.target, effectiveSymbols);
        if (delta) queue.push({ file: reexp.target, neededSymbols: delta });
      }
      for (const imp of mod.imports) {
        addEdge(transitiveImports, imp.target, testFile);
        addEdge(reverseImports, imp.target, testFile);
        const delta = mergeNeededSymbols(seenSymbols, imp.target, imp.symbols);
        if (delta) queue.push({ file: imp.target, neededSymbols: delta });
      }
    }
  }

  return {
    directImports,
    transitiveImports,
    reverseImports,
    workspaceDependents: workspace.reverseDeps,
    stats: {
      parserMode: !babelParser ? 'fallback' : jsFallbackCount > 0 ? 'mixed' : 'babel',
      jsFallbackCount,
      jsFallbackSamples,
      pythonStatus,
      pythonErrors,
      parsedFiles: jsCache.size + pyCache.size,
      unresolvedSpecifiers,
      unresolvedSamples,
      dynamicImports,
      elapsedMs: Date.now() - started,
    },
  };
}
