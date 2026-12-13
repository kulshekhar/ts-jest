import type { Jest } from '@jest/environment'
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

type HoistedMethod = keyof Pick<Jest, 'mock' | 'unmock' | 'enableAutomock' | 'disableAutomock' | 'deepUnmock'>

const HOIST_METHODS: HoistedMethod[] = ['mock', 'unmock', 'enableAutomock', 'disableAutomock', 'deepUnmock']
const JEST_GLOBALS_MODULE_NAME = '@jest/globals'
const JEST_GLOBAL_NAME = 'jest'

export function factory({ configSet }: TsCompilerInstance) {
  const logger = configSet.logger.child({ namespace: name })
  const ts = configSet.compilerModule
  const importNamesOfJestObj: string[] = []

  const isJestGlobalImport = (node: _ts.Node): node is _ts.ImportDeclaration => {
    return (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === JEST_GLOBALS_MODULE_NAME
    )
  }

  /**
   * Names declared by the scopes (blocks, functions, catch clauses, loops) enclosing the node being visited,
   * innermost last. The transformer has no type checker, so this is a syntactic approximation which is enough to tell
   * whether a call receiver refers to a local binding instead of the `jest` object.
   */
  const scopeStack: Set<string>[] = []

  const collectBindingNames = (bindingName: _ts.BindingName, names: Set<string>) => {
    if (ts.isIdentifier(bindingName)) {
      names.add(bindingName.text)
    } else {
      bindingName.elements.forEach((element) => {
        if (ts.isBindingElement(element)) {
          collectBindingNames(element.name, names)
        }
      })
    }
  }

  const collectDeclarationNames = (statements: readonly _ts.Statement[], names: Set<string>) => {
    statements.forEach((stmt) => {
      if (ts.isVariableStatement(stmt)) {
        stmt.declarationList.declarations.forEach((decl) => collectBindingNames(decl.name, names))
      } else if (
        (ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt) ||
          ts.isModuleDeclaration(stmt)) &&
        stmt.name &&
        ts.isIdentifier(stmt.name)
      ) {
        names.add(stmt.name.text)
      } else if (ts.isImportEqualsDeclaration(stmt)) {
        names.add(stmt.name.text)
      }
    })
  }

  /**
   * `var` declarations are scoped to the nearest function, whichever nested block they appear in
   */
  const collectVarNames = (node: _ts.Node, names: Set<string>) => {
    if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped)) {
      node.declarations.forEach((decl) => collectBindingNames(decl.name, names))
    }
    if (!ts.isFunctionLike(node) && !ts.isClassLike(node)) {
      ts.forEachChild(node, (child) => collectVarNames(child, names))
    }
  }

  /**
   * Returns the names bound by `node` for the code inside it, or `undefined` when `node` is not a scope
   */
  const getScopeNames = (node: _ts.Node): Set<string> | undefined => {
    const names = new Set<string>()
    if (ts.isFunctionLike(node)) {
      node.parameters.forEach((param) => collectBindingNames(param.name, names))
      if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) && node.name) {
        names.add(node.name.text)
      }
      if ('body' in node && node.body) {
        collectVarNames(node.body, names)
      }
    } else if (ts.isClassExpression(node) && node.name) {
      names.add(node.name.text)
    } else if (ts.isCatchClause(node)) {
      if (node.variableDeclaration) {
        collectBindingNames(node.variableDeclaration.name, names)
      }
    } else if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const initializer = node.initializer
      if (initializer && ts.isVariableDeclarationList(initializer)) {
        initializer.declarations.forEach((decl) => collectBindingNames(decl.name, names))
      }
    } else if (ts.isBlock(node) || ts.isModuleBlock(node)) {
      collectDeclarationNames(node.statements, names)
    } else if (ts.isCaseBlock(node)) {
      node.clauses.forEach((clause) => collectDeclarationNames(clause.statements, names))
    } else {
      return undefined
    }

    return names
  }

  const isShadowed = (identifierName: string): boolean => scopeStack.some((names) => names.has(identifierName))

  /**
   * Whether an identifier used as a call receiver refers to the jest object, which is either the global `jest` or
   * one of the names imported from `@jest/globals`, and not to a local binding with the same name
   */
  const isJestObjectName = (identifierName: string): boolean =>
    (identifierName === JEST_GLOBAL_NAME || importNamesOfJestObj.includes(identifierName)) &&
    !isShadowed(identifierName)

  const shouldHoistExpression = (node: _ts.Node): node is _ts.ExpressionStatement => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      HOIST_METHODS.includes(node.expression.name.text as HoistedMethod)
    ) {
      const receiver = node.expression.expression

      return (
        (ts.isIdentifier(receiver) && isJestObjectName(receiver.text)) ||
        // `JestGlobals.jest.mock()`, only possible with a namespace import
        (ts.isPropertyAccessExpression(receiver) &&
          ts.isIdentifier(receiver.expression) &&
          importNamesOfJestObj.includes(receiver.expression.text) &&
          !isShadowed(receiver.expression.text)) ||
        shouldHoistExpression(receiver)
      )
    }

    return false
  }

  /**
   * Checks whether given node is a statement that we need to hoist
   */
  const isHoistableStatement = (node: _ts.Node): node is _ts.ExpressionStatement => {
    return ts.isExpressionStatement(node) && shouldHoistExpression(node.expression)
  }

  const canHoistInBlockScope = (node: _ts.Block): node is _ts.Block =>
    !!node.statements.find(
      (stmt) =>
        ts.isVariableStatement(stmt) &&
        stmt.declarationList.declarations.find(
          (decl) => ts.isIdentifier(decl.name) && decl.name.text !== JEST_GLOBAL_NAME,
        ) &&
        node.statements.find((stmt) => isHoistableStatement(stmt)),
    )

  /**
   * Sort statements according to priority
   * - Import Jest object from `@jest/globals`
   * - Hoistable methods
   * - Non-hoistable methods
   */
  const sortStatements = (statements: _ts.Statement[]): _ts.Statement[] => {
    if (statements.length <= 1) {
      return statements
    }

    // Return 0 for same-category statements so stable sort preserves source
    // order, the previous `-1 | 1`-only comparator violated ECMA's consistent
    // comparison contract and let V8 reorder same-category pairs.
    const priority = (stmt: _ts.Statement): number => {
      if (isJestGlobalImport(stmt)) return 0
      if (isHoistableStatement(stmt)) return 1

      return 2
    }

    return statements.sort((a, b) => priority(a) - priority(b))
  }

  const createVisitor = (ctx: _ts.TransformationContext, sf: _ts.SourceFile) => {
    // The visitor handles child nodes first, so the import names have to be known before visiting, otherwise
    // `jest.mock()` calls inside blocks are checked before the `@jest/globals` imports have been seen.
    sf.statements.forEach((stmt) => {
      /**
       * Gather all possible import names, from different types of import syntax including:
       * - named import, e.g. `import { jest } from '@jest/globals'`
       * - aliased named import, e.g. `import {jest as aliasedJest} from '@jest/globals'`
       * - namespace import, e.g `import * as JestGlobals from '@jest/globals'`
       */
      if (
        isJestGlobalImport(stmt) &&
        stmt.importClause?.namedBindings &&
        (ts.isNamespaceImport(stmt.importClause.namedBindings) || ts.isNamedImports(stmt.importClause.namedBindings))
      ) {
        const { namedBindings } = stmt.importClause
        const jestImportName = ts.isNamespaceImport(namedBindings)
          ? namedBindings.name.text
          : namedBindings.elements.find(
              (element) => element.name.text === JEST_GLOBAL_NAME || element.propertyName?.text === JEST_GLOBAL_NAME,
            )?.name.text
        if (jestImportName) {
          importNamesOfJestObj.push(jestImportName)
        }
      }
    })

    const visitor: _ts.Visitor = (node) => {
      const scopeNames = getScopeNames(node)
      if (scopeNames) {
        scopeStack.push(scopeNames)
      }
      let resultNode: _ts.Node
      try {
        // Since we use `visitEachChild`, we go upwards tree so all children node elements are checked first
        resultNode = ts.visitEachChild(node, visitor, ctx)
        // The block's own bindings are still in scope here, so a statement calling a local binding which shadows the
        // jest object is not mistaken for a hoistable one
        if (ts.isBlock(resultNode) && canHoistInBlockScope(resultNode)) {
          return ts.factory.updateBlock(
            resultNode,
            ts.factory.createNodeArray(sortStatements(resultNode.statements as unknown as _ts.Statement[])),
          )
        }
      } finally {
        if (scopeNames) {
          scopeStack.pop()
        }
      }

      if (ts.isSourceFile(resultNode)) {
        const newNodeArrayStatements = ts.factory.createNodeArray(
          sortStatements(resultNode.statements as unknown as _ts.Statement[]),
        )
        importNamesOfJestObj.length = 0

        return ts.factory.updateSourceFile(
          resultNode,
          newNodeArrayStatements,
          resultNode.isDeclarationFile,
          resultNode.referencedFiles,
          resultNode.typeReferenceDirectives,
          resultNode.hasNoDefaultLib,
          resultNode.libReferenceDirectives,
        )
      }

      return resultNode
    }

    return visitor
  }

  type TransformerFunction = _ts.Transformer<_ts.SourceFile>

  // returns the transformer factory
  return (ctx: _ts.TransformationContext): TransformerFunction =>
    logger.wrap({ [LogContexts.logLevel]: LogLevels.debug, call: null }, 'visitSourceFileNode(): hoist jest', (sf) =>
      ts.visitNode(sf, createVisitor(ctx, sf)),
    ) as TransformerFunction
}
