import { basename, normalize } from 'path'

import { LogContexts, Logger, LogLevels } from 'bs-logger'
import memoize from 'lodash.memoize'
import ts, {
  Bundle,
  CompilerOptions,
  CustomTransformerFactory,
  CustomTransformers,
  Diagnostic,
  DocumentRegistry,
  DocumentRegistryBucketKey,
  EmitOutput,
  LanguageService,
  LanguageServiceHost,
  ModuleResolutionCache,
  ModuleResolutionHost,
  ParsedCommandLine,
  Program,
  ResolutionMode,
  ResolvedModuleFull,
  ResolvedModuleWithFailedLookupLocations,
  SourceFile,
  TransformerFactory,
  TranspileOutput,
} from 'typescript'

import { JS_JSX_REGEX, LINE_FEED, TS_TSX_REGEX } from '../../constants'
import { isModernNodeModuleKind, tsTranspileModule } from '../../transpilers/typescript/transpile-module'
import type {
  StringMap,
  TsCompilerInstance,
  TsJestAstTransformer,
  TsJestCompileOptions,
  TTypeScript,
  CompiledOutput,
} from '../../types'
import { rootLogger, TsJestDiagnosticCodes } from '../../utils'
import { Errors, Helps, interpolate } from '../../utils/messages'
import { sha1 } from '../../utils/sha1'
import type { ConfigSet } from '../config/config-set'

import { updateOutput } from './compiler-utils'

const moduleKindNamesCache = new WeakMap<TTypeScript, ReadonlyMap<number, string>>()

const moduleKindName = (tsInstance: TTypeScript, kind: ts.ModuleKind | undefined): string => {
  if (kind === undefined) {
    return 'unset'
  }
  let names = moduleKindNamesCache.get(tsInstance)
  if (!names) {
    const moduleKind = tsInstance.ModuleKind
    names = new Map(
      (Object.keys(moduleKind) as Array<keyof typeof moduleKind>)
        .filter((name) => Number.isNaN(Number(name)))
        .map((name) => [moduleKind[name] as number, name]),
    )
    moduleKindNamesCache.set(tsInstance, names)
  }

  return names.get(kind) ?? String(kind)
}

const assertCompilerOptionsWithJestTransformMode = (
  compilerOptions: ts.CompilerOptions,
  isEsmMode: boolean,
  logger: Logger,
): void => {
  if (isEsmMode && compilerOptions.module === ts.ModuleKind.CommonJS) {
    logger.error(Errors.InvalidModuleKindForEsm)
  }
}

export class TsCompiler implements TsCompilerInstance {
  /**
   * Jest creates a compiler for each of its `projects`. This registry lets their language services reuse the same parsed
   * declaration files, i.e. the TypeScript libs and type packages, instead of keeping a copy for each project in memory.
   *
   * @internal
   */
  private static readonly _declarationFileRegistries = new Map<TTypeScript, DocumentRegistry>()
  protected readonly _logger: Logger
  protected readonly _ts: TTypeScript
  protected readonly _initialCompilerOptions: CompilerOptions
  protected _compilerOptions: CompilerOptions
  /**
   * @private
   */
  private _runtimeCacheFS: StringMap
  /**
   * @private
   */
  private _fileContentCache: StringMap | undefined
  /**
   * @internal
   */
  private readonly _parsedTsConfig: ParsedCommandLine
  /**
   * @internal
   */
  private readonly _fileVersionCache: Map<string, number> | undefined
  /**
   * @internal
   */
  private readonly _documentVersions = new Map<string, { content: string; version: string }>()
  /**
   * Test files which are already compiled and no longer need to be root files of the `Program`
   *
   * @internal
   */
  private readonly _releasedTestFileNames = new Set<string>()
  /**
   * One warning per overridden tsconfig value per process, so separate compiler
   * instances and repeated compilations do not repeat it for every file.
   *
   * @internal
   */
  private static readonly _warnedCompilerOptionOverrides = new Set<string>()
  /**
   * The test file to release when another one is compiled
   *
   * @internal
   */
  private _currentTestFileName: string | undefined
  /**
   * @internal
   */
  private readonly _cachedReadFile: LanguageServiceHost['readFile'] | undefined
  /**
   * @internal
   */
  private _projectVersion = 1
  /**
   * @internal
   */
  private _previousCompiledModuleKind: CompilerOptions['module']
  /**
   * @internal
   */
  private _languageService: LanguageService | undefined
  /**
   * @internal
   */
  private readonly _moduleResolutionHost: ModuleResolutionHost | undefined
  /**
   * @internal
   */
  private readonly _moduleResolutionCache: ModuleResolutionCache | undefined

  program: Program | undefined

  constructor(readonly configSet: ConfigSet, readonly runtimeCacheFS: StringMap) {
    this._ts = configSet.compilerModule
    this._logger = rootLogger.child({ namespace: 'ts-compiler' })
    this._parsedTsConfig = this.configSet.parsedTsConfig as ParsedCommandLine
    this._initialCompilerOptions = { ...this._parsedTsConfig.options }
    this._compilerOptions = { ...this._initialCompilerOptions }
    this._runtimeCacheFS = runtimeCacheFS
    if (!this.configSet.isolatedModules) {
      this._fileContentCache = new Map<string, string>()
      this._fileVersionCache = new Map<string, number>()
      this._cachedReadFile = this._logger.wrap(
        {
          namespace: 'ts:serviceHost',
          call: null,
          [LogContexts.logLevel]: LogLevels.trace,
        },
        'readFile',
        memoize(this._ts.sys.readFile),
      )
      /* istanbul ignore next */
      this._moduleResolutionHost = {
        fileExists: memoize(this._ts.sys.fileExists),
        readFile: this._cachedReadFile,
        directoryExists: memoize(this._ts.sys.directoryExists),
        getCurrentDirectory: () => this.configSet.cwd,
        realpath: this._ts.sys.realpath && memoize(this._ts.sys.realpath),
        getDirectories: memoize(this._ts.sys.getDirectories),
        useCaseSensitiveFileNames: () => this._ts.sys.useCaseSensitiveFileNames,
      }
      this._moduleResolutionCache = this._ts.createModuleResolutionCache(
        this.configSet.cwd,
        this._ts.sys.useCaseSensitiveFileNames ? (x) => x : (x) => x.toLowerCase(),
        this._initialCompilerOptions,
      )
      this._createLanguageService()
    }
  }

  getResolvedModules(fileContent: string, fileName: string, runtimeCacheFS: StringMap): string[] {
    // In watch mode, it is possible that the initial cacheFS becomes empty
    if (!this.runtimeCacheFS.size) {
      this._runtimeCacheFS = runtimeCacheFS
    }

    this._logger.debug({ fileName }, 'getResolvedModules(): resolve direct imported module paths')

    const importedModulePaths: string[] = Array.from(new Set(this._getImportedModulePaths(fileContent, fileName)))

    this._logger.debug(
      { fileName },
      'getResolvedModules(): resolve nested imported module paths from directed imported module paths',
    )

    importedModulePaths.forEach((importedModulePath) => {
      const resolvedFileContent = this._getFileContentFromCache(importedModulePath)
      importedModulePaths.push(
        ...this._getImportedModulePaths(resolvedFileContent, importedModulePath).filter(
          (modulePath) => !importedModulePaths.includes(modulePath),
        ),
      )
    })

    return importedModulePaths
  }

  /**
   * Apply ts-jest's runtime fixups on top of the user's compiler options before
   * handing them to the language service or transpiler.
   *
   * Two compiler-options now flow through dedicated helpers so the produced
   * options are always a TypeScript-valid combination:
   *
   *   - `moduleResolution` is delegated to `resolveCompatibleModuleResolution`,
   *     which preserves the user's value when it is valid alongside the
   *     `module` ts-jest forces at runtime (CommonJS on the CJS path, or
   *     ESNext / the user's original `module` on the ESM path) and otherwise
   *     substitutes a TypeScript-valid alternative. When the user has not set
   *     a value the historical Node10 default is kept, so unchanged tsconfigs
   *     see the exact same resolved options as before.
   *
   *   - `customConditions` is delegated to `preserveCustomConditionsIfCompatible`,
   *     which keeps the user's value only when the resolved
   *     `moduleResolution` supports it (`Bundler` / `Node16` / `NodeNext`)
   *     and clears it otherwise. The pre-#4198 code unconditionally cleared
   *     this option because the hardcoded `Node10` override always made it
   *     incompatible; that is no longer true.
   *
   * @see https://github.com/kulshekhar/ts-jest/issues/4198
   */
  private fixupCompilerOptionsForModuleKind(compilerOptions: CompilerOptions, isEsm: boolean): CompilerOptions {
    if (!isEsm) {
      const moduleResolution = this.resolveCompatibleModuleResolution(
        this._ts.ModuleKind.CommonJS,
        compilerOptions.moduleResolution,
      )

      return {
        ...compilerOptions,
        module: this._ts.ModuleKind.CommonJS,
        moduleResolution,
        customConditions: this.preserveCustomConditionsIfCompatible(moduleResolution, compilerOptions.customConditions),
      }
    }

    let moduleKind = compilerOptions.module ?? this._ts.ModuleKind.ESNext
    let esModuleInterop = compilerOptions.esModuleInterop
    if (isModernNodeModuleKind(moduleKind)) {
      esModuleInterop = true
      moduleKind = this._ts.ModuleKind.ESNext
    }

    const moduleResolution = this.resolveCompatibleModuleResolution(moduleKind, compilerOptions.moduleResolution)

    return {
      ...compilerOptions,
      module: moduleKind,
      esModuleInterop,
      moduleResolution,
      customConditions: this.preserveCustomConditionsIfCompatible(moduleResolution, compilerOptions.customConditions),
    }
  }

  /**
   * Pick a `moduleResolution` value that is valid alongside the `module` ts-jest
   * forces at runtime. Closes #4198: previously this was hardcoded to Node10 and
   * silently overrode whatever the user set in tsconfig, even when the user value
   * would have been valid (e.g. Bundler with module: ESNext, Classic with CommonJS).
   *
   * Substitution rules — each tied to a specific TypeScript diagnostic that the
   * resulting combination would otherwise raise. The "Bundler-compatible" set is
   * the one defined by `isBundlerCompatibleModuleKind` (ES2015 / ES2020 / ES2022
   * / ESNext / Preserve); everything else (CommonJS / AMD / UMD / System / None)
   * is treated as Bundler-incompatible across the full supported TS range.
   *
   *   - Node16 / NodeNext require `module: Node16` or `module: NodeNext` (TS5110).
   *     ts-jest never emits those module kinds, so these user-supplied values are
   *     substituted: to Bundler when the forced module is in the
   *     Bundler-compatible set, or to Node10 otherwise. (Pairing Bundler with a
   *     non-ES module raises TS5095, and Node10 is the only kind that has been
   *     valid with non-ES modules across every TypeScript version ts-jest
   *     supports.)
   *
   *   - User-supplied Bundler with a non-Bundler-compatible forced module is
   *     TS5095, substitute Node10. (TypeScript 6 relaxed this for
   *     `module: CommonJS` specifically; that relaxation is encoded inside
   *     `isBundlerCompatibleModuleKind` via a runtime version check, so on
   *     TS ≥ 6 user-supplied Bundler passes through unchanged on the CJS
   *     path.)
   *
   *   - Anything else (Node10 / Classic / unset) passes through or falls back
   *     to Node10. These pairings are valid with every forced module kind.
   *
   * Compatibility: `ModuleResolutionKind.Bundler` was introduced in
   * TypeScript 5.0. ts-jest declares `peerDependencies: { typescript: ">=4.3 <7" }`,
   * so the Bundler member is `undefined` at runtime on TypeScript 4.3 - 4.9.
   * The Node16/NodeNext substitution falls back to Node10 in that case
   * (`bundlerResolution` below) to keep the function deterministic across the
   * full supported range. Users on TypeScript < 5 can never have set Bundler in
   * tsconfig (the parser rejects it), so the user-supplied-Bundler branch is
   * unreachable there and needs no separate guard.
   */
  private resolveCompatibleModuleResolution(
    forcedModule: ts.ModuleKind,
    userResolution: ts.ModuleResolutionKind | undefined,
  ): ts.ModuleResolutionKind {
    const node10Default = this._ts.ModuleResolutionKind.Node10 ?? this._ts.ModuleResolutionKind.NodeJs

    if (userResolution === undefined) {
      return node10Default
    }

    const { Node16, NodeNext, Bundler } = this._ts.ModuleResolutionKind
    const bundlerResolution = Bundler ?? node10Default
    const canUseBundler = this.isBundlerCompatibleModuleKind(forcedModule)

    if (userResolution === Node16 || userResolution === NodeNext) {
      return canUseBundler ? bundlerResolution : node10Default
    }

    if (userResolution === Bundler && !canUseBundler) {
      return node10Default
    }

    return userResolution
  }

  /**
   * TypeScript pairs `moduleResolution: bundler` only with ES-module module
   * kinds (`ES2015` / `ES2020` / `ES2022` / `ESNext`) or `Preserve` (added in
   * TypeScript 5.4). Pairing `bundler` with `CommonJS`, `AMD`, `UMD`, `System`,
   * or `None` raises TS5095. Used by `resolveCompatibleModuleResolution` to
   * gate the `Node16` / `NodeNext` → `Bundler` substitution and the
   * user-supplied-`Bundler` pass-through, so neither path emits an invalid
   * pair when the user has selected a non-ES `module`.
   *
   * TypeScript 6.0 relaxed TS5095 for `module: CommonJS` specifically
   * (`CommonJS` + `Bundler` is a valid pair on TS ≥ 6); the other non-ES
   * module kinds (`AMD` / `UMD` / `System` / `None`) remain Bundler-incompatible
   * on every TypeScript version. The version is detected at runtime from
   * `this._ts.version` so the function stays correct across the full
   * peerDependency range (`>=4.3 <7`).
   *
   * @see https://www.typescriptlang.org/tsconfig/#moduleResolution
   */
  private isBundlerCompatibleModuleKind(moduleKind: ts.ModuleKind): boolean {
    const M = this._ts.ModuleKind
    if (moduleKind === M.ESNext || moduleKind === M.ES2015 || moduleKind === M.ES2020 || moduleKind === M.ES2022) {
      return true
    }

    // `ModuleKind.Preserve` was introduced in TypeScript 5.4; on older
    // TypeScript versions the property is `undefined` at runtime.
    if (M.Preserve !== undefined && moduleKind === M.Preserve) {
      return true
    }

    // TS 6 made `CommonJS` + `Bundler` a valid pair.
    if (moduleKind === M.CommonJS) {
      const tsMajor = parseInt(this._ts.version.split('.')[0], 10)

      return tsMajor >= 6
    }

    return false
  }

  /**
   * Pass `customConditions` through unchanged when the resolved
   * `moduleResolution` is one of the kinds that supports it (`Bundler`,
   * `Node16`, `NodeNext`); strip it otherwise. TypeScript raises TS5098
   * when `customConditions` is paired with any other resolution kind
   * (verified empirically against TypeScript 5.9.3 with `tsc -p`).
   *
   * Before #4198 the surrounding `fixupCompilerOptionsForModuleKind`
   * unconditionally cleared `customConditions` because the hardcoded
   * `Node10` override always made it incompatible. After #4198 the
   * resolved `moduleResolution` can be `Bundler` (e.g. when the user
   * has `Node16`/`NodeNext` paired with an ES-family `module`), so we
   * need to preserve the user's `customConditions` in that case rather
   * than silently dropping it.
   *
   * @see https://www.typescriptlang.org/tsconfig/#customConditions
   */
  private preserveCustomConditionsIfCompatible(
    resolvedModuleResolution: ts.ModuleResolutionKind,
    userCustomConditions: string[] | undefined,
  ): string[] | undefined {
    const R = this._ts.ModuleResolutionKind
    const supportsCustomConditions =
      resolvedModuleResolution === R.Bundler ||
      resolvedModuleResolution === R.Node16 ||
      resolvedModuleResolution === R.NodeNext

    return supportsCustomConditions ? userCustomConditions : undefined
  }

  /**
   * ts-jest replaces some tsconfig values so Jest can load the result, for
   * example `module: NodeNext` becomes `CommonJS` unless ESM mode is on.
   * Say so once, with the docs link, instead of changing the file quietly.
   *
   * @internal
   */
  private warnWhenCompilerOptionOverridden(option: string, from: string, to: string): void {
    if (from === to || TsCompiler._warnedCompilerOptionOverrides.has(option)) {
      return
    }

    TsCompiler._warnedCompilerOptionOverrides.add(option)
    this._logger.warn(interpolate(Errors.OverriddenCompilerOption, { option, from, to }))
  }

  getCompiledOutput(fileContent: string, fileName: string, options: TsJestCompileOptions): CompiledOutput {
    const isEsmMode = this.configSet.useESM && options.supportsStaticESM
    this._compilerOptions = this.fixupCompilerOptionsForModuleKind(this._initialCompilerOptions, isEsmMode)
    const moduleKind = this._initialCompilerOptions.module
    const currentModuleKind = this._compilerOptions.module
    const isSkippedJsFile =
      Boolean(this._languageService) && JS_JSX_REGEX.test(fileName) && !this._compilerOptions.allowJs
    const usesFixedUpCompilerOptions =
      !isSkippedJsFile &&
      (Boolean(this._languageService) || !isModernNodeModuleKind(this._initialCompilerOptions.module))
    if (usesFixedUpCompilerOptions) {
      this.warnWhenCompilerOptionOverridden(
        'module',
        moduleKindName(this._ts, moduleKind),
        moduleKindName(this._ts, currentModuleKind),
      )
    }
    // Without this, a Program rebuilt for one compile's module kind would be
    // reused on the next compile when that compile expects a different kind.
    const moduleKindChangedSinceLastCompile =
      this._previousCompiledModuleKind !== undefined && this._previousCompiledModuleKind !== currentModuleKind
    this._previousCompiledModuleKind = currentModuleKind
    if (this._languageService) {
      if (JS_JSX_REGEX.test(fileName) && !this._compilerOptions.allowJs) {
        this._logger.warn({ fileName: fileName }, interpolate(Errors.GotJsFileButAllowJsFalse, { path: fileName }))

        return {
          code: fileContent,
        }
      }

      this._logger.debug({ fileName }, 'getCompiledOutput(): compiling using language service')

      // Must set memory cache before attempting to compile
      this._updateMemoryCache(
        fileContent,
        fileName,
        currentModuleKind === moduleKind && !moduleKindChangedSinceLastCompile,
      )
      const output: EmitOutput = this._languageService.getEmitOutput(fileName)
      const diagnostics = this.getDiagnostics(fileName)
      if (isModernNodeModuleKind(this._initialCompilerOptions.module)) {
        this.configSet.raiseDiagnostics([
          {
            category: this._ts.DiagnosticCategory.Message,
            code: TsJestDiagnosticCodes.ModernNodeModule,
            messageText: Helps.UsingModernNodeResolution,
            file: undefined,
            start: undefined,
            length: undefined,
          },
        ])
      }
      if (!isEsmMode && diagnostics.length) {
        this.configSet.raiseDiagnostics(diagnostics, fileName, this._logger)
        if (options.watchMode) {
          this._logger.debug({ fileName }, '_doTypeChecking(): starting watch mode computing diagnostics')

          for (const entry of options.depGraphs.entries()) {
            const normalizedModuleNames = entry[1].resolvedModuleNames.map((moduleName) => normalize(moduleName))
            const fileToReTypeCheck = entry[0]
            if (normalizedModuleNames.includes(fileName) && this.configSet.shouldReportDiagnostics(fileToReTypeCheck)) {
              this._logger.debug(
                { fileToReTypeCheck },
                '_doTypeChecking(): computing diagnostics using language service',
              )

              this._updateMemoryCache(this._getFileContentFromCache(fileToReTypeCheck), fileToReTypeCheck)
              const importedModulesDiagnostics = [
                // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                ...this._languageService!.getSemanticDiagnostics(fileToReTypeCheck),
                // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                ...this._languageService!.getSyntacticDiagnostics(fileToReTypeCheck),
              ]
              // will raise or just warn diagnostics depending on config
              this.configSet.raiseDiagnostics(importedModulesDiagnostics, fileName, this._logger)
            }
          }
        }
      }
      if (output.emitSkipped) {
        if (TS_TSX_REGEX.test(fileName)) {
          // When emit is skipped because of errors (e.g. `noEmitOnError: true`), surface the actual
          // errors instead of the generic message, otherwise the real cause stays hidden.
          const emitErrors = (output.diagnostics ?? []).filter(
            (diagnostic) => diagnostic.category === this._ts.DiagnosticCategory.Error,
          )
          if (emitErrors.length) {
            throw this.configSet.createTsError(emitErrors)
          }

          throw new Error(interpolate(Errors.CannotProcessFile, { file: fileName }))
        } else {
          this._logger.warn(interpolate(Errors.CannotProcessFileReturnOriginal, { file: fileName }))

          return {
            code: fileContent,
          }
        }
      }
      // Throw an error when requiring `.d.ts` files.
      if (!output.outputFiles.length) {
        throw new TypeError(
          interpolate(Errors.UnableToRequireDefinitionFile, {
            file: basename(fileName),
          }),
        )
      }
      const { outputFiles } = output

      return this._compilerOptions.sourceMap
        ? {
            code: updateOutput(outputFiles[1].text, fileName, outputFiles[0].text),
            diagnostics,
          }
        : {
            code: updateOutput(outputFiles[0].text, fileName),
            diagnostics,
          }
    } else {
      this._logger.debug({ fileName }, 'getCompiledOutput(): compiling as isolated module')

      assertCompilerOptionsWithJestTransformMode(this._initialCompilerOptions, isEsmMode, this._logger)

      const result = this._transpileOutput(fileContent, fileName)
      if (result.diagnostics && this.configSet.shouldReportDiagnostics(fileName)) {
        this.configSet.raiseDiagnostics(result.diagnostics, fileName, this._logger)
      }

      return {
        code: updateOutput(result.outputText, fileName, result.sourceMapText),
      }
    }
  }

  protected _transpileOutput(fileContent: string, fileName: string): TranspileOutput {
    /**
     * @deprecated
     *
     * This code path should be removed in the next major version to benefit from checking on compiler options
     */
    if (!isModernNodeModuleKind(this._initialCompilerOptions.module)) {
      const result = this._ts.transpileModule(fileContent, {
        fileName,
        transformers: this._makeTransformers(this.configSet.resolvedTransformers),
        compilerOptions: this._compilerOptions,
        reportDiagnostics: this.configSet.shouldReportDiagnostics(fileName),
      })
      const diagnostics = this._filterDiagnosticsFromTsJestDefaults(result.diagnostics)

      return diagnostics === result.diagnostics ? result : { ...result, diagnostics }
    }

    return tsTranspileModule(fileContent, {
      fileName,
      transformers: (program) => {
        this.program = program

        return this._makeTransformers(this.configSet.resolvedTransformers)
      },
      compilerOptions: this._initialCompilerOptions,
      reportDiagnostics: fileName ? this.configSet.shouldReportDiagnostics(fileName) : false,
    })
  }

  /**
   * TypeScript 6 reports TS5107 when ts-jest's historical default of
   * `moduleResolution: Node10` is passed to `transpileModule`. The diagnostic
   * is an implementation detail when ts-jest injected that value, but remains
   * actionable when the user selected Node10 themselves.
   */
  private _filterDiagnosticsFromTsJestDefaults(diagnostics: Diagnostic[] | undefined): Diagnostic[] | undefined {
    // `Node10` was exposed as `NodeJs` (with the same value) by older supported TypeScript releases.
    const node10 = this._ts.ModuleResolutionKind.Node10 ?? 2
    const tsMajor = Number.parseInt(this._ts.version.split('.')[0], 10)
    const hasInjectedNode10 =
      tsMajor >= 6 &&
      this._initialCompilerOptions.moduleResolution === undefined &&
      this._compilerOptions.moduleResolution === node10

    if (!hasInjectedNode10 || !diagnostics?.some((diagnostic) => diagnostic.code === 5107)) {
      return diagnostics
    }

    return diagnostics.filter((diagnostic) => diagnostic.code !== 5107)
  }

  protected _makeTransformers(customTransformers: TsJestAstTransformer): CustomTransformers {
    return {
      before: customTransformers.before.map((beforeTransformer) =>
        beforeTransformer.factory(this, beforeTransformer.options),
      ) as Array<TransformerFactory<SourceFile> | CustomTransformerFactory>,
      after: customTransformers.after.map((afterTransformer) =>
        afterTransformer.factory(this, afterTransformer.options),
      ) as Array<TransformerFactory<SourceFile> | CustomTransformerFactory>,
      afterDeclarations: customTransformers.afterDeclarations.map((afterDeclarations) =>
        afterDeclarations.factory(this, afterDeclarations.options),
      ) as Array<TransformerFactory<SourceFile | Bundle>>,
    }
  }

  /**
   * @internal
   */
  private _createLanguageService(): void {
    // Initialize memory cache for typescript compiler
    this._parsedTsConfig.fileNames
      .filter((fileName) => TS_TSX_REGEX.test(fileName) && !this.configSet.isTestFile(fileName))
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      .forEach((fileName) => this._fileVersionCache!.set(fileName, 0))
    /* istanbul ignore next */
    const serviceHost: LanguageServiceHost = {
      useCaseSensitiveFileNames: () => this._ts.sys.useCaseSensitiveFileNames,
      getProjectVersion: () => String(this._projectVersion),
      getScriptFileNames: () =>
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        [...this._fileVersionCache!.keys()].filter((fileName) => !this._releasedTestFileNames.has(fileName)),
      getScriptVersion: (fileName: string) => {
        const normalizedFileName = normalize(fileName)
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        const version = this._fileVersionCache!.get(normalizedFileName)

        // We need to return `undefined` and not a string here because TypeScript will use
        // `getScriptVersion` and compare against their own version - which can be `undefined`.
        // If we don't return `undefined` it results in `undefined === "undefined"` and run
        // `createProgram` again (which is very slow). Using a `string` assertion here to avoid
        // TypeScript errors from the function signature (expects `(x: string) => string`).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return version === undefined ? (undefined as any as string) : this._getDocumentVersion(normalizedFileName)
      },
      getScriptSnapshot: (fileName: string) => {
        const normalizedFileName = normalize(fileName)
        const hit = this._isFileInCache(normalizedFileName)
        // A released test file is only read again when another file imports it, so it is a shared file from now on
        this._releasedTestFileNames.delete(normalizedFileName)

        this._logger.trace({ normalizedFileName, cacheHit: hit }, 'getScriptSnapshot():', 'cache', hit ? 'hit' : 'miss')

        // Read file content from either memory cache or Jest runtime cache or fallback to file system read
        if (!hit) {
          const fileContent =
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            this._fileContentCache!.get(normalizedFileName) ??
            this._runtimeCacheFS.get(normalizedFileName) ??
            this._cachedReadFile?.(normalizedFileName) ??
            undefined
          if (fileContent !== undefined) {
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            this._fileContentCache!.set(normalizedFileName, fileContent)
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            this._fileVersionCache!.set(normalizedFileName, 1)
          }
        }
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        const contents = this._fileContentCache!.get(normalizedFileName)

        if (contents === undefined) return

        return this._ts.ScriptSnapshot.fromString(contents)
      },
      fileExists: memoize(this._ts.sys.fileExists),
      readFile: this._cachedReadFile ?? this._ts.sys.readFile,
      readDirectory: memoize(this._ts.sys.readDirectory),
      getDirectories: memoize(this._ts.sys.getDirectories),
      directoryExists: memoize(this._ts.sys.directoryExists),
      realpath: this._ts.sys.realpath && memoize(this._ts.sys.realpath),
      getNewLine: () => LINE_FEED,
      getCurrentDirectory: () => this.configSet.cwd,
      getCompilationSettings: () => this._compilerOptions,
      getDefaultLibFileName: () => this._ts.getDefaultLibFilePath(this._compilerOptions),
      getCustomTransformers: () => this._makeTransformers(this.configSet.resolvedTransformers),
      resolveModuleNames: (moduleNames: string[], containingFile: string): Array<ResolvedModuleFull | undefined> => {
        if (moduleNames.length === 0) {
          return []
        }

        const resolutionMode = this._getResolutionMode(containingFile)

        return moduleNames.map(
          (moduleName) => this._resolveModuleName(moduleName, containingFile, resolutionMode).resolvedModule,
        )
      },
    }

    this._logger.debug('created language service')

    this._languageService = this._ts.createLanguageService(serviceHost, this._createDocumentRegistry())
    this.program = this._languageService.getProgram()
  }

  /**
   * Only declaration files are shared. TypeScript keeps results of binding and checking in the parsed files, e.g. which
   * declarations are used, and transformers can modify them, so source files must stay separate for each project.
   *
   * @internal
   */
  private _createDocumentRegistry(): DocumentRegistry {
    const createRegistry = () => this._ts.createDocumentRegistry(this._ts.sys.useCaseSensitiveFileNames)
    const registry = createRegistry()
    // Before TypeScript 5.3, parsed files also keep the modules which are resolved for the project
    const [major, minor] = this._ts.version.split('.').map(Number)
    if (major < 5 || (major === 5 && minor < 3)) return registry

    const declarationFileRegistry = TsCompiler._declarationFileRegistries.get(this._ts) ?? createRegistry()
    TsCompiler._declarationFileRegistries.set(this._ts, declarationFileRegistry)
    const registryOf = (fileName: string) => (/\.d\.[cm]?ts$/i.test(fileName) ? declarationFileRegistry : registry)

    return {
      ...registry,
      acquireDocumentWithKey: (fileName, ...args) => registryOf(fileName).acquireDocumentWithKey(fileName, ...args),
      updateDocumentWithKey: (fileName, ...args) => registryOf(fileName).updateDocumentWithKey(fileName, ...args),
      releaseDocumentWithKey: (
        path: ts.Path,
        key: DocumentRegistryBucketKey,
        scriptKind?: ts.ScriptKind,
        impliedNodeFormat?: ResolutionMode,
      ) =>
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        registryOf(path).releaseDocumentWithKey(path, key, scriptKind!, impliedNodeFormat),
    }
  }

  /**
   * Declaration files are shared with other compilers and only parsed again when their version is different, so the
   * version must depend on the content and not on how many times this compiler has seen the file change.
   *
   * @internal
   */
  private _getDocumentVersion(fileName: string): string {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const content = this._fileContentCache!.get(fileName) ?? ''
    let document = this._documentVersions.get(fileName)
    if (document?.content !== content) {
      document = { content, version: sha1(fileName, content) }
      this._documentVersions.set(fileName, document)
    }

    return document.version
  }

  /**
   * @internal
   */
  private _getFileContentFromCache(filePath: string): string {
    const normalizedFilePath = normalize(filePath)
    let resolvedFileContent = this._runtimeCacheFS.get(normalizedFilePath)
    if (!resolvedFileContent) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      resolvedFileContent = this._moduleResolutionHost!.readFile(normalizedFilePath)!
      this._runtimeCacheFS.set(normalizedFilePath, resolvedFileContent)
    }

    return resolvedFileContent
  }

  /**
   * @internal
   */
  private _getImportedModulePaths(resolvedFileContent: string, containingFile: string): string[] {
    const importedFiles = this._ts.preProcessFile(resolvedFileContent, true, true).importedFiles

    if (importedFiles.length === 0) {
      return []
    }

    const resolutionMode = this._getResolutionMode(containingFile)

    return importedFiles
      .map((importedFile) => {
        const { resolvedModule } = this._resolveModuleName(importedFile.fileName, containingFile, resolutionMode)
        /* istanbul ignore next already covered  */
        const resolvedFileName = resolvedModule?.resolvedFileName

        /* istanbul ignore next already covered  */
        return resolvedFileName && !resolvedModule?.isExternalLibraryImport ? resolvedFileName : ''
      })
      .filter((resolveFileName) => !!resolveFileName)
  }

  /**
   * @internal
   */
  private _getResolutionMode(containingFile: string): ResolutionMode {
    const getImpliedNodeFormat = this._ts.getImpliedNodeFormatForFile

    if (typeof getImpliedNodeFormat !== 'function') {
      return undefined
    }

    // @ts-expect-error internal TypeScript API
    const moduleResolution = this._ts.getEmitModuleResolutionKind(this._initialCompilerOptions)

    const { Classic, Node10, NodeJs } = this._ts.ModuleResolutionKind

    if (moduleResolution === (Node10 ?? NodeJs) || moduleResolution === Classic) {
      return undefined
    }

    return getImpliedNodeFormat(
      containingFile,
      this._moduleResolutionCache?.getPackageJsonInfoCache?.(),
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      this._moduleResolutionHost!,
      this._initialCompilerOptions,
    )
  }

  /**
   * Resolve modules with the compiler options from tsconfig, not with the ones
   * `fixupCompilerOptionsForModuleKind` derives for each compile. Those adapt options
   * such as `module` and `moduleResolution` to what ts-jest emits, e.g. Node10 instead
   * of Bundler on the CommonJS path, and switching between them made imports resolve
   * differently depending on whether another file had been compiled first, i.e.
   * on the state of Jest's cache.
   *
   * @see https://github.com/kulshekhar/ts-jest/issues/5216
   * @internal
   */
  private _resolveModuleName(
    moduleNameToResolve: string,
    containingFile: string,
    resolutionMode: ResolutionMode,
  ): ResolvedModuleWithFailedLookupLocations {
    return this._ts.resolveModuleName(
      moduleNameToResolve,
      containingFile,
      this._initialCompilerOptions,
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      this._moduleResolutionHost!,
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      this._moduleResolutionCache!,
      undefined,
      resolutionMode,
    )
  }

  /**
   * @internal
   */
  private _isFileInCache(fileName: string): boolean {
    return (
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      this._fileContentCache!.has(fileName) &&
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      this._fileVersionCache!.has(fileName) &&
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      this._fileVersionCache!.get(fileName) !== 0
    )
  }

  /**
   * Jest runs each test file once, so keeping every compiled test file in the `Program` makes memory usage grow with
   * the number of test files. Release the previous test file when moving on to another one. Its content and version stay
   * cached, so it can become a root file again or be loaded through an import.
   *
   * A file which was loaded through an import, e.g. a helper in `__tests__`, is shared with other files, so it stays in
   * the `Program` like any other source file.
   *
   * @returns `true` when a released test file becomes a root file again, which requires a new `Program`
   *
   * @internal
   */
  private _trackTestFile(fileName: string): boolean {
    if (fileName === this._currentTestFileName || !this.configSet.isTestFile(fileName)) return false

    if (this._currentTestFileName) {
      const sourceFile = this._languageService?.getProgram()?.getSourceFile(this._currentTestFileName)
      if (sourceFile && !this._hasGlobalDeclarations(sourceFile)) {
        this._releasedTestFileNames.add(this._currentTestFileName)
      }
    }
    const isReleased = this._releasedTestFileNames.delete(fileName)
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const isShared = !isReleased && this._fileVersionCache!.has(fileName)
    this._currentTestFileName = isShared ? undefined : fileName

    return isReleased
  }

  /**
   * Whether other files can see declarations of this file without importing it
   *
   * @internal
   */
  private _hasGlobalDeclarations(sourceFile: SourceFile): boolean {
    // Globals inferred from assignments in a JavaScript file, e.g. `global.Foo = {}; Foo.bar = 1`
    const { jsGlobalAugmentations } = sourceFile as SourceFile & { jsGlobalAugmentations?: ts.SymbolTable }

    return (
      !this._ts.isExternalModule(sourceFile) ||
      !!jsGlobalAugmentations?.size ||
      // `declare global {}` or `declare module 'foo' {}`
      sourceFile.statements.some(
        (statement) =>
          this._ts.isModuleDeclaration(statement) &&
          (this._ts.isStringLiteral(statement.name) || statement.name.text === 'global'),
      )
    )
  }

  /**
   * @internal
   */
  private _updateMemoryCache(contents: string, fileName: string, isModuleKindTheSame = true): void {
    this._logger.debug({ fileName }, 'updateMemoryCache: update memory cache for language service')

    let shouldIncrementProjectVersion = this._trackTestFile(fileName)
    const hit = this._isFileInCache(fileName)
    if (!hit) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      this._fileVersionCache!.set(fileName, 1)
      shouldIncrementProjectVersion = true
    } else {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const prevVersion = this._fileVersionCache!.get(fileName)!
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const previousContents = this._fileContentCache!.get(fileName)
      // Avoid incrementing cache when nothing has changed.
      if (previousContents !== contents) {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        this._fileVersionCache!.set(fileName, prevVersion + 1)
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        this._fileContentCache!.set(fileName, contents)
        shouldIncrementProjectVersion = true
      }
      /**
       * When a file is from node_modules or referenced to a referenced project and jest wants to transform it, we need
       * to make sure that the Program is updated with this information
       */
      if (!this._parsedTsConfig.fileNames.includes(fileName) || !isModuleKindTheSame) {
        shouldIncrementProjectVersion = true
      }
    }

    if (shouldIncrementProjectVersion) this._projectVersion++
  }

  /**
   * @internal
   */
  private getDiagnostics(fileName: string): Diagnostic[] {
    const diagnostics: Diagnostic[] = []
    if (this.configSet.shouldReportDiagnostics(fileName)) {
      this._logger.debug({ fileName }, '_doTypeChecking(): computing diagnostics using language service')

      // Get the relevant diagnostics - this is 3x faster than `getPreEmitDiagnostics`.
      diagnostics.push(
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        ...this._languageService!.getSemanticDiagnostics(fileName),
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        ...this._languageService!.getSyntacticDiagnostics(fileName),
      )
    }

    return diagnostics
  }
}
