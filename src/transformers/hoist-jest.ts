import { LogContexts, LogLevels } from 'bs-logger'
import type _ts from 'typescript'

import type { TsCompilerInstance } from '../types'

/**
 * Remember to increase the version whenever transformer's content is changed. This is to inform Jest to not reuse
 * the previous cache which contains old transformer's content
 */
export const version = 5
// Used for constructing cache key
export const name = 'hoist-jest'

/**
 * A port of `babel-plugin-jest-hoist` (https://github.com/jestjs/jest/tree/main/packages/babel-plugin-jest-hoist)
 * to a TypeScript AST transformer. It:
 * - hoists `jest.mock`, `jest.unmock`, `jest.enableAutomock`, `jest.disableAutomock` and `jest.deepUnmock` calls to
 *   the top of their block, above the imports
 * - checks that `jest.mock` module factories only reference allowed globals, variables prefixed with `mock` and
 *   constant variables with a pure initializer, and hoists the latter above the `jest.mock` calls
 *
 * Unlike the Babel plugin, the `jest` object imported from `@jest/globals` is not replaced with a lazy `require` call,
 * the `@jest/globals` imports are hoisted above the jest calls instead, so that ESM output keeps working.
 */

const JEST_GLOBAL_NAME = 'jest'
const JEST_GLOBALS_MODULE_NAME = '@jest/globals'
const JEST_GLOBALS_MODULE_JEST_EXPORT_NAME = 'jest'

// We allow `jest`, `expect`, `require`, all default Node.js globals and all
// ES2015 built-ins to be used inside of a `jest.mock` factory.
// We also allow variables prefixed with `mock` as an escape-hatch.
const ALLOWED_IDENTIFIERS = new Set<string>(
  [
    'Array',
    'ArrayBuffer',
    'Boolean',
    'BigInt',
    'DataView',
    'Date',
    'Error',
    'EvalError',
    'Float32Array',
    'Float64Array',
    'Function',
    'Generator',
    'GeneratorFunction',
    'Infinity',
    'Int16Array',
    'Int32Array',
    'Int8Array',
    'InternalError',
    'Intl',
    'JSON',
    'Map',
    'Math',
    'NaN',
    'Number',
    'Object',
    'Promise',
    'Proxy',
    'RangeError',
    'ReferenceError',
    'Reflect',
    'RegExp',
    'Set',
    'String',
    'Symbol',
    'SyntaxError',
    'TypeError',
    'URIError',
    'Uint16Array',
    'Uint32Array',
    'Uint8Array',
    'Uint8ClampedArray',
    'WeakMap',
    'WeakSet',
    'arguments',
    'console',
    'expect',
    'isNaN',
    'jest',
    'parseFloat',
    'parseInt',
    'exports',
    'require',
    'module',
    '__filename',
    '__dirname',
    'undefined',
    ...Object.getOwnPropertyNames(globalThis),
  ].sort(),
)

const NEWLINE = /\r\n|[\n\r\u2028\u2029]/

/**
 * Renders a code frame like the uncolored `codeFrameColumns` of `@babel/code-frame`, which Babel adds to the errors
 * thrown by plugins: 2 lines above and 3 below the marked line, with `length` carets (at least 1) at `column`.
 * `line` and `column` are 1-based.
 */
const codeFrameColumns = (text: string, line: number, column: number, length: number): string => {
  const lines = text.split(NEWLINE)
  const start = Math.max(line - 3, 0)
  const end = Math.min(lines.length, line + 3)
  const numberMaxWidth = String(end).length

  return lines
    .slice(start, end)
    .map((lineText, index) => {
      const number = start + 1 + index
      const gutter = ` ${String(number).padStart(numberMaxWidth)} |`
      const code = lineText.length > 0 ? ` ${lineText}` : ''
      if (number !== line) return ` ${gutter}${code}`
      const markerSpacing = lineText.slice(0, column - 1).replace(/[^\t]/g, ' ')

      return `>${gutter}${code}\n ${gutter.replace(/\d/g, ' ')} ${markerSpacing}${'^'.repeat(Math.max(length, 1))}`
    })
    .join('\n')
}

type BindingKind = 'var' | 'let' | 'const' | 'param' | 'function' | 'class' | 'import' | 'other'

interface Binding {
  kind: BindingKind
  /** The declaring node, e.g. a `VariableDeclaration`, a `Parameter` or an `ImportSpecifier` */
  node: _ts.Node
  /** The scope node which owns the binding */
  scope: _ts.Node
  /** Declared more than once in the same scope, e.g. `var a = 1; var a = 2` */
  redeclared: boolean
  constant?: boolean
}

type JestFunctionCheck = (args: _ts.NodeArray<_ts.Expression>, call: _ts.CallExpression) => boolean

export function factory({ configSet }: TsCompilerInstance) {
  const logger = configSet.logger.child({ namespace: name })
  const ts = configSet.compilerModule

  const skipParentheses = (node: _ts.Expression): _ts.Expression => {
    while (ts.isParenthesizedExpression(node)) node = node.expression

    return node
  }

  const isFunctionScope = (node: _ts.Node): boolean =>
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    node.kind === ts.SyntaxKind.ClassStaticBlockDeclaration

  const isAmbient = (node: _ts.Node): boolean =>
    !!(node as _ts.HasModifiers).modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword)

  const hasDecorators = (node: _ts.Node): boolean =>
    !!(node as unknown as { decorators?: unknown[] }).decorators?.length ||
    !!(node as _ts.HasModifiers).modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.Decorator)

  const isJestGlobalsImport = (node: _ts.Node): node is _ts.ImportDeclaration =>
    ts.isImportDeclaration(node) &&
    ts.isStringLiteral(node.moduleSpecifier) &&
    node.moduleSpecifier.text === JEST_GLOBALS_MODULE_NAME

  const isLiteral = (node: _ts.Expression): boolean =>
    ts.isLiteralExpression(node) ||
    ts.isTemplateExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword

  const isAssignmentOperator = (kind: _ts.SyntaxKind): boolean =>
    kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment

  const isPrologueDirective = (node: _ts.Statement): boolean =>
    ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression)

  const hoistSourceFile = (ctx: _ts.TransformationContext, sf: _ts.SourceFile): _ts.SourceFile => {
    // Source files created with `setParentNodes: false` have no parent pointers, so track parents ourselves
    const parents = new Map<_ts.Node, _ts.Node>()
    const setParents = (node: _ts.Node): void => {
      ts.forEachChild(node, (child) => {
        parents.set(child, node)
        setParents(child)
      })
    }
    setParents(sf)

    // Like Babel's `path.buildCodeFrameError`, as wrapped by `@babel/core` with the file name
    const buildCodeFrameError = (
      node: _ts.Node,
      message: string,
      ErrorType: typeof TypeError | typeof ReferenceError,
    ): Error => {
      const start = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      const end = sf.getLineAndCharacterOfPosition(node.getEnd())
      // Babel underlines the whole node when it is on one line, else only marks its start
      const length = start.line === end.line ? end.character - start.character : 0

      return new ErrorType(
        `${sf.fileName}: ${message}\n${codeFrameColumns(sf.text, start.line + 1, start.character + 1, length)}`,
      )
    }

    /* Scope analysis, following the scopes and bindings of Babel */

    const isScope = (node: _ts.Node): boolean => {
      if (ts.isBlock(node)) {
        const parent = parents.get(node) as _ts.Node

        return !isFunctionScope(parent) && !ts.isCatchClause(parent)
      }

      return (
        ts.isSourceFile(node) ||
        isFunctionScope(node) ||
        ts.isModuleBlock(node) ||
        ts.isCatchClause(node) ||
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isCaseBlock(node) ||
        ts.isClassLike(node)
      )
    }

    const getEnclosingScope = (node: _ts.Node): _ts.Node | undefined => {
      let current = parents.get(node)
      while (current && !isScope(current)) current = parents.get(current)

      return current
    }

    const scopeBindings = new Map<_ts.Node, Map<string, Binding>>()
    const getBindings = (scope: _ts.Node): Map<string, Binding> => {
      const cached = scopeBindings.get(scope)
      if (cached) return cached
      const bindings = new Map<string, Binding>()
      scopeBindings.set(scope, bindings)

      const add = (id: _ts.Identifier, kind: BindingKind, node: _ts.Node) => {
        const existing = bindings.get(id.text)
        if (existing) {
          existing.redeclared = true
        } else {
          bindings.set(id.text, { kind, node, scope, redeclared: false })
        }
      }
      const addBindingName = (bindingName: _ts.BindingName, kind: BindingKind, node: _ts.Node) => {
        if (ts.isIdentifier(bindingName)) {
          add(bindingName, kind, node)
        } else {
          bindingName.elements.forEach((element) => {
            if (!ts.isOmittedExpression(element)) addBindingName(element.name, kind, node)
          })
        }
      }
      const addDeclarationList = (list: _ts.VariableDeclarationList) => {
        const kind = list.flags & ts.NodeFlags.Let ? 'let' : 'const'
        list.declarations.forEach((declaration) => addBindingName(declaration.name, kind, declaration))
      }
      const isVarList = (list: _ts.VariableDeclarationList) => !(list.flags & ts.NodeFlags.BlockScoped)
      // `var` declarations belong to the closest function scope
      const addVarDeclarations = (node: _ts.Node): void => {
        if (isFunctionScope(node) || ts.isClassLike(node) || ts.isModuleDeclaration(node) || isAmbient(node)) return
        if (ts.isVariableDeclarationList(node) && isVarList(node)) {
          node.declarations.forEach((declaration) => addBindingName(declaration.name, 'var', declaration))
        }
        ts.forEachChild(node, addVarDeclarations)
      }
      // `let`, `const`, classes and functions belong to the closest block scope
      const addLexicalDeclarations = (statements: readonly _ts.Statement[]) => {
        statements.forEach((stmt) => {
          if (isAmbient(stmt)) return
          if (ts.isVariableStatement(stmt) && !isVarList(stmt.declarationList)) {
            addDeclarationList(stmt.declarationList)
          } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
            add(stmt.name, 'function', stmt)
          } else if (ts.isClassDeclaration(stmt) && stmt.name) {
            add(stmt.name, 'class', stmt)
          } else if (
            (ts.isEnumDeclaration(stmt) || ts.isModuleDeclaration(stmt) || ts.isImportEqualsDeclaration(stmt)) &&
            ts.isIdentifier(stmt.name)
          ) {
            if (!ts.isImportEqualsDeclaration(stmt) || !stmt.isTypeOnly) add(stmt.name, 'other', stmt)
          } else if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
            const { name: defaultName, namedBindings } = stmt.importClause
            if (defaultName) add(defaultName, 'import', stmt.importClause)
            if (namedBindings && ts.isNamespaceImport(namedBindings)) {
              add(namedBindings.name, 'import', namedBindings)
            } else if (namedBindings) {
              namedBindings.elements.forEach((element) => {
                if (!element.isTypeOnly) add(element.name, 'import', element)
              })
            }
          }
        })
      }

      if (ts.isSourceFile(scope) || ts.isModuleBlock(scope)) {
        addLexicalDeclarations(scope.statements)
        scope.statements.forEach(addVarDeclarations)
      } else if (isFunctionScope(scope)) {
        const fn = scope as _ts.FunctionLikeDeclaration
        if (ts.isFunctionExpression(fn) && fn.name) add(fn.name, 'other', fn)
        fn.parameters?.forEach((param) => addBindingName(param.name, 'param', param))
        if (fn.body && ts.isBlock(fn.body)) {
          addLexicalDeclarations(fn.body.statements)
          fn.body.statements.forEach(addVarDeclarations)
        }
      } else if (ts.isCatchClause(scope)) {
        if (scope.variableDeclaration) addBindingName(scope.variableDeclaration.name, 'let', scope.variableDeclaration)
        addLexicalDeclarations(scope.block.statements)
      } else if (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) {
        const init = scope.initializer
        if (init && ts.isVariableDeclarationList(init) && !isVarList(init)) addDeclarationList(init)
      } else if (ts.isCaseBlock(scope)) {
        scope.clauses.forEach((clause) => addLexicalDeclarations(clause.statements))
      } else if (ts.isClassLike(scope)) {
        if (scope.name) add(scope.name, 'class', scope)
      } else if (ts.isBlock(scope)) {
        addLexicalDeclarations(scope.statements)
      }

      return bindings
    }

    /**
     * Finds the binding of a name, looking from `scope` up to (excluding) `stopScope`
     */
    const lookup = (bindingName: string, scope: _ts.Node | undefined, stopScope?: _ts.Node): Binding | undefined => {
      for (let current = scope; current && current !== stopScope; current = getEnclosingScope(current)) {
        const binding = getBindings(current).get(bindingName)
        if (binding) return binding
      }

      return undefined
    }

    const isImportOf = (binding: Binding | undefined, importName: string): boolean => {
      if (binding?.kind !== 'import') return false
      // ImportSpecifier -> NamedImports -> ImportClause -> ImportDeclaration, NamespaceImport -> ImportClause -> ...
      let importDeclaration = parents.get(binding.node)
      while (importDeclaration && !ts.isImportDeclaration(importDeclaration)) {
        importDeclaration = parents.get(importDeclaration)
      }
      if (!importDeclaration || !isJestGlobalsImport(importDeclaration)) return false
      if (importName === '*') return ts.isNamespaceImport(binding.node)

      return ts.isImportSpecifier(binding.node) && (binding.node.propertyName ?? binding.node.name).text === importName
    }

    /**
     * Babel's `binding.constant`: the binding is never reassigned or redeclared
     */
    const isConstant = (binding: Binding): boolean => {
      if (binding.constant !== undefined) return binding.constant
      let constant = !binding.redeclared
      const checkTarget = (target: _ts.Node): void => {
        if (!constant) return
        if (ts.isParenthesizedExpression(target)) {
          checkTarget(target.expression)
        } else if (ts.isIdentifier(target)) {
          if (lookup(target.text, getEnclosingScope(target)) === binding) constant = false
        } else if (ts.isArrayLiteralExpression(target)) {
          target.elements.forEach(checkTarget)
        } else if (ts.isObjectLiteralExpression(target)) {
          target.properties.forEach((property) => {
            if (ts.isShorthandPropertyAssignment(property)) checkTarget(property.name)
            else if (ts.isPropertyAssignment(property)) checkTarget(property.initializer)
            else if (ts.isSpreadAssignment(property)) checkTarget(property.expression)
          })
        } else if (ts.isSpreadElement(target)) {
          checkTarget(target.expression)
        } else if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          checkTarget(target.left)
        }
      }
      const visit = (node: _ts.Node): void => {
        if (!constant) return
        if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
          checkTarget(node.left)
        } else if (
          (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
          (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
        ) {
          checkTarget(node.operand)
        } else if (
          (ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
          !ts.isVariableDeclarationList(node.initializer)
        ) {
          checkTarget(node.initializer)
        }
        ts.forEachChild(node, visit)
      }
      visit(binding.scope)
      binding.constant = constant

      return constant
    }

    /**
     * Babel's `scope.isPure(node, true)`
     */
    const isPure = (node: _ts.Node, scope: _ts.Node | undefined): boolean => {
      const isPureName = (propertyName: _ts.PropertyName) =>
        !ts.isComputedPropertyName(propertyName) || isPure(propertyName.expression, scope)

      if (ts.isParenthesizedExpression(node)) return isPure(node.expression, scope)
      if (ts.isIdentifier(node)) {
        const binding = lookup(node.text, scope)

        return !!binding && isConstant(binding)
      }
      if (node.kind === ts.SyntaxKind.ThisKeyword || ts.isMetaProperty(node)) return true
      if (ts.isClassLike(node)) {
        const superClass = node.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
          ?.types[0]?.expression
        if ((superClass && !isPure(superClass, scope)) || hasDecorators(node)) return false

        return node.members.every((member) => {
          if (member.kind === ts.SyntaxKind.ClassStaticBlockDeclaration) return false
          if (ts.isIndexSignatureDeclaration(member) || ts.isSemicolonClassElement(member)) return true
          if ((member.name && !isPureName(member.name)) || hasDecorators(member)) return false
          if (ts.isPropertyDeclaration(member)) {
            const isStatic = member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)

            return !isStatic || !member.initializer || isPure(member.initializer, scope)
          }

          return true
        })
      }
      if (ts.isBinaryExpression(node)) {
        const operator = node.operatorToken.kind
        if (operator === ts.SyntaxKind.CommaToken || isAssignmentOperator(operator)) return false

        return isPure(node.left, scope) && isPure(node.right, scope)
      }
      if (ts.isArrayLiteralExpression(node)) {
        return node.elements.every((element) => ts.isOmittedExpression(element) || isPure(element, scope))
      }
      if (ts.isObjectLiteralExpression(node)) {
        return node.properties.every((property) => {
          if (ts.isPropertyAssignment(property)) {
            return isPureName(property.name) && isPure(property.initializer, scope)
          }
          if (ts.isShorthandPropertyAssignment(property)) return isPure(property.name, scope)
          if (ts.isMethodDeclaration(property) || ts.isGetAccessor(property) || ts.isSetAccessor(property)) {
            return isPureName(property.name)
          }

          return false
        })
      }
      if (ts.isPrefixUnaryExpression(node)) {
        return (
          node.operator !== ts.SyntaxKind.PlusPlusToken &&
          node.operator !== ts.SyntaxKind.MinusMinusToken &&
          isPure(node.operand, scope)
        )
      }
      if (ts.isTypeOfExpression(node) || ts.isVoidExpression(node) || ts.isDeleteExpression(node)) {
        return isPure(node.expression, scope)
      }
      if (ts.isNoSubstitutionTemplateLiteral(node)) return true
      if (ts.isTemplateExpression(node)) {
        return node.templateSpans.every((span) => isPure(span.expression, scope))
      }
      const isSymbolMember = (
        expression: _ts.Expression,
        memberName?: string,
      ): expression is _ts.PropertyAccessExpression =>
        ts.isPropertyAccessExpression(expression) &&
        !ts.isOptionalChain(expression) &&
        ts.isIdentifier(expression.expression) &&
        ts.isIdentifier(expression.name) &&
        (memberName === undefined || expression.name.text === memberName)
      if (ts.isTaggedTemplateExpression(node)) {
        return (
          isSymbolMember(node.tag, 'raw') &&
          (node.tag.expression as _ts.Identifier).text === 'String' &&
          !lookup('String', scope) &&
          isPure(node.template, scope)
        )
      }
      if (ts.isPropertyAccessExpression(node)) {
        return (
          isSymbolMember(node) &&
          (node.expression as _ts.Identifier).text === 'Symbol' &&
          node.name.text !== 'for' &&
          !lookup('Symbol', scope)
        )
      }
      if (ts.isCallExpression(node)) {
        return (
          isSymbolMember(node.expression, 'for') &&
          (node.expression.expression as _ts.Identifier).text === 'Symbol' &&
          !lookup('Symbol', scope) &&
          node.arguments.length === 1 &&
          ts.isStringLiteral(node.arguments[0])
        )
      }

      // Babel's `isPureish`
      return (
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isStringLiteral(node) ||
        ts.isNumericLiteral(node) ||
        ts.isBigIntLiteral(node) ||
        ts.isRegularExpressionLiteral(node) ||
        node.kind === ts.SyntaxKind.NullKeyword ||
        node.kind === ts.SyntaxKind.TrueKeyword ||
        node.kind === ts.SyntaxKind.FalseKeyword
      )
    }

    const isAssignmentTarget = (node: _ts.Node): boolean => {
      const parent = parents.get(node)
      if (!parent) return false
      if (ts.isBinaryExpression(parent)) return parent.left === node && isAssignmentOperator(parent.operatorToken.kind)
      if (ts.isShorthandPropertyAssignment(parent)) return parent.name === node && isAssignmentTarget(parent)
      if (ts.isPropertyAssignment(parent)) return parent.initializer === node && isAssignmentTarget(parent)

      return (
        (ts.isParenthesizedExpression(parent) ||
          ts.isArrayLiteralExpression(parent) ||
          ts.isObjectLiteralExpression(parent) ||
          ts.isSpreadElement(parent) ||
          ts.isSpreadAssignment(parent)) &&
        isAssignmentTarget(parent)
      )
    }
    /**
     * Babel's `ReferencedIdentifier`, skipping types like Babel's `IDVisitor` of the plugin
     */
    const isReferencedIdentifier = (id: _ts.Identifier): boolean => {
      const parent = parents.get(id)
      // Like Babel, the target of an assignment is not a reference
      if (!parent || isAssignmentTarget(id)) return false
      if (ts.isShorthandPropertyAssignment(parent)) return true
      if (ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isJsxClosingElement(parent)) {
        return parent.tagName !== id || !/^[a-z]/.test(id.text)
      }
      const named = parent as { name?: _ts.Node; propertyName?: _ts.Node; label?: _ts.Node }

      return named.name !== id && named.propertyName !== id && named.label !== id && !ts.isQualifiedName(parent)
    }
    const collectReferencedIdentifiers = (node: _ts.Node, ids: _ts.Identifier[] = []): _ts.Identifier[] => {
      if (ts.isIdentifier(node)) {
        if (isReferencedIdentifier(node)) ids.push(node)
      } else if (ts.isExpressionWithTypeArguments(node)) {
        // Only the class `extends` clause is a value
        const clause = parents.get(node) as _ts.Node
        if (
          ts.isHeritageClause(clause) &&
          clause.token === ts.SyntaxKind.ExtendsKeyword &&
          ts.isClassLike(parents.get(clause) as _ts.Node)
        ) {
          collectReferencedIdentifiers(node.expression, ids)
        }
      } else if (
        !ts.isTypeNode(node) &&
        !ts.isTypeParameterDeclaration(node) &&
        !ts.isInterfaceDeclaration(node) &&
        !ts.isTypeAliasDeclaration(node) &&
        !ts.isMetaProperty(node) &&
        !isAmbient(node)
      ) {
        ts.forEachChild(node, (child) => {
          collectReferencedIdentifiers(child, ids)
        })
      }

      return ids
    }

    /* The plugin */

    const hoistedVariables = new Set<_ts.Node>()
    const hoistedJestExpressions = new Set<_ts.Node>()
    const hoistedStatements = new Set<_ts.Node>()

    const validateModuleFactory = (call: _ts.CallExpression, moduleFactory: _ts.FunctionLikeDeclaration) => {
      const parentScope = getEnclosingScope(call)
      for (const id of collectReferencedIdentifiers(moduleFactory)) {
        const { text: idName } = id
        // Bound inside the factory
        if (lookup(idName, getEnclosingScope(id), parentScope)) continue

        // Babel only looks at the bindings of the scope of the `jest.mock` call here, which rejects `jest` imported
        // from `@jest/globals` when `jest.mock` is called inside a function. We look at all outer scopes instead.
        const binding = lookup(idName, parentScope)
        let isAllowedIdentifier =
          (!binding && ALLOWED_IDENTIFIERS.has(idName)) ||
          /^mock/i.test(idName) ||
          // Allow istanbul's coverage variable to pass.
          /^(?:__)?cov/.test(idName)

        if (!isAllowedIdentifier && binding) {
          if (ts.isVariableDeclaration(binding.node) && binding.kind !== 'param') {
            const initNode = binding.node.initializer
            if (initNode && isConstant(binding) && isPure(initNode, parentScope)) {
              hoistedVariables.add(binding.node)
              isAllowedIdentifier = true
            }
          } else if (isImportOf(binding, JEST_GLOBALS_MODULE_JEST_EXPORT_NAME)) {
            // Imports are already hoisted, so we don't need to add it to hoistedVariables.
            isAllowedIdentifier = true
          }
        }

        if (!isAllowedIdentifier) {
          throw buildCodeFrameError(
            id,
            'The module factory of `jest.mock()` is not allowed to ' +
              'reference any out-of-scope variables.\n' +
              `Invalid variable access: ${idName}\n` +
              `Allowed objects: ${[...ALLOWED_IDENTIFIERS].join(', ')}.\n` +
              'Note: This is a precaution to guard against uninitialized mock ' +
              'variables. If it is ensured that the mock is required lazily, ' +
              'variable names prefixed with `mock` (case insensitive) are permitted.\n',
            ReferenceError,
          )
        }
      }
    }

    const FUNCTIONS = new Map<string, JestFunctionCheck>([
      [
        'mock',
        (args, call) => {
          if (args.length === 1) {
            return isLiteral(skipParentheses(args[0]))
          } else if (args.length === 2 || args.length === 3) {
            const moduleFactory = skipParentheses(args[1])
            if (!ts.isFunctionExpression(moduleFactory) && !ts.isArrowFunction(moduleFactory)) {
              throw buildCodeFrameError(
                moduleFactory,
                'The second argument of `jest.mock` must be an inline function.\n',
                TypeError,
              )
            }
            validateModuleFactory(call, moduleFactory)

            return true
          }

          return false
        },
      ],
      ['unmock', (args) => args.length === 1 && ts.isStringLiteral(skipParentheses(args[0]))],
      ['deepUnmock', (args) => args.length === 1 && ts.isStringLiteral(skipParentheses(args[0]))],
      ['enableAutomock', (args) => args.length === 0],
      ['disableAutomock', (args) => args.length === 0],
    ])

    const isJestObject = (expression: _ts.Expression): boolean => {
      // global
      if (ts.isIdentifier(expression)) {
        const binding = lookup(expression.text, getEnclosingScope(expression))
        if (expression.text === JEST_GLOBAL_NAME && !binding) return true

        // import { jest } from '@jest/globals'
        return isImportOf(binding, JEST_GLOBALS_MODULE_JEST_EXPORT_NAME)
      }
      // import * as JestGlobals from '@jest/globals'
      if (
        ts.isPropertyAccessExpression(expression) &&
        !ts.isOptionalChain(expression) &&
        ts.isIdentifier(expression.name) &&
        expression.name.text === JEST_GLOBALS_MODULE_JEST_EXPORT_NAME
      ) {
        const object = skipParentheses(expression.expression)

        return ts.isIdentifier(object) && isImportOf(lookup(object.text, getEnclosingScope(object)), '*')
      }

      return false
    }

    const extractJestObjExprIfHoistable = (node: _ts.Expression): { hoist: boolean } | undefined => {
      const expr = skipParentheses(node)
      if (!ts.isCallExpression(expr) || ts.isOptionalChain(expr)) return undefined
      const callee = skipParentheses(expr.expression)
      if (!ts.isPropertyAccessExpression(callee) || ts.isOptionalChain(callee) || !ts.isIdentifier(callee.name)) {
        return undefined
      }
      const object = skipParentheses(callee.expression)
      // The Jest object could be returned from another call since the functions are all chainable.
      if (!isJestObject(object) && !extractJestObjExprIfHoistable(object)) return undefined

      // Important: Call the function check last
      // It might throw an error to display to the user,
      // which should only happen if we're already sure it's a call on the Jest object.
      const functionIsHoistable = FUNCTIONS.get(callee.name.text)?.(expr.arguments, expr) ?? false
      let functionHasHoistableScope = functionIsHoistable
      for (
        let current: _ts.Node | undefined = expr;
        current && !functionHasHoistableScope;
        current = parents.get(current)
      ) {
        functionHasHoistableScope = hoistedJestExpressions.has(current)
      }
      if (!functionHasHoistableScope) return undefined
      hoistedJestExpressions.add(expr)

      return { hoist: functionIsHoistable }
    }

    // Babel visits the expression statements top-down, so a statement inside a hoisted module factory sees it
    const visitExpressionStatements = (node: _ts.Node): void => {
      if (ts.isExpressionStatement(node) && extractJestObjExprIfHoistable(node.expression)?.hoist) {
        hoistedStatements.add(node)
      }
      ts.forEachChild(node, visitExpressionStatements)
    }
    visitExpressionStatements(sf)

    /**
     * Moves the hoisted variables and jest calls to the top of a statement list, keeping their source order. Like
     * Babel, prologue directives such as `'use strict'` stay first. Since the `jest` object imported from
     * `@jest/globals` is used directly, these imports are moved above the jest calls.
     */
    const hoistStatements = (statements: _ts.NodeArray<_ts.Statement>): _ts.NodeArray<_ts.Statement> => {
      const prologue: _ts.Statement[] = []
      const jestGlobalsImports: _ts.Statement[] = []
      const vars: _ts.Statement[] = []
      const calls: _ts.Statement[] = []
      const rest: _ts.Statement[] = []
      statements.forEach((stmt, index) => {
        const original = ts.getOriginalNode(stmt)
        if (prologue.length === index && isPrologueDirective(stmt)) {
          prologue.push(stmt)
        } else if (isJestGlobalsImport(stmt)) {
          jestGlobalsImports.push(stmt)
        } else if (hoistedStatements.has(original)) {
          calls.push(stmt)
        } else if (ts.isVariableStatement(stmt)) {
          const { declarations, flags } = stmt.declarationList
          const isHoisted = (declaration: _ts.VariableDeclaration) =>
            hoistedVariables.has(ts.getOriginalNode(declaration))
          if (declarations.length === 1 && isHoisted(declarations[0])) {
            vars.push(stmt)
          } else if (declarations.some(isHoisted)) {
            declarations.filter(isHoisted).forEach((declaration) => {
              vars.push(
                ts.factory.createVariableStatement(
                  stmt.modifiers,
                  ts.factory.createVariableDeclarationList([declaration], flags & ts.NodeFlags.BlockScoped),
                ),
              )
            })
            const remaining = declarations.filter((declaration) => !isHoisted(declaration))
            if (remaining.length) {
              rest.push(
                ts.factory.updateVariableStatement(
                  stmt,
                  stmt.modifiers,
                  ts.factory.updateVariableDeclarationList(stmt.declarationList, remaining),
                ),
              )
            }
          } else {
            rest.push(stmt)
          }
        } else {
          rest.push(stmt)
        }
      })
      if (!jestGlobalsImports.length && !vars.length && !calls.length) return statements

      return ts.factory.createNodeArray([...prologue, ...jestGlobalsImports, ...vars, ...calls, ...rest])
    }

    const visitor: _ts.Visitor = (node) => {
      const resultNode = ts.visitEachChild(node, visitor, ctx)
      if (ts.isBlock(resultNode)) return ts.factory.updateBlock(resultNode, hoistStatements(resultNode.statements))
      if (ts.isModuleBlock(resultNode)) {
        return ts.factory.updateModuleBlock(resultNode, hoistStatements(resultNode.statements))
      }

      return resultNode
    }
    const resultFile = ts.visitEachChild(sf, visitor, ctx)

    return ts.factory.updateSourceFile(resultFile, hoistStatements(resultFile.statements))
  }

  type TransformerFunction = _ts.Transformer<_ts.SourceFile>

  // returns the transformer factory
  return (ctx: _ts.TransformationContext): TransformerFunction =>
    logger.wrap({ [LogContexts.logLevel]: LogLevels.debug, call: null }, 'visitSourceFileNode(): hoist jest', (sf) =>
      hoistSourceFile(ctx, sf),
    ) as TransformerFunction
}
