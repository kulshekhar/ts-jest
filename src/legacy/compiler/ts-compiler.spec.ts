import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, normalize } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, jest, test } from '@jest/globals'
import { LogLevels } from 'bs-logger'
import type { TsConfigJson } from 'type-fest'
import ts from 'typescript'

import { createConfigSet, makeCompiler } from '../../__helpers__/fakers'
import { logTargetMock } from '../../__helpers__/mocks'
import { tsTranspileModule } from '../../transpilers/typescript/transpile-module'
import type { DepGraphInfo, TsJestAstTransformer, TsJestTransformerOptions } from '../../types'
import { Errors, Helps, interpolate } from '../../utils/messages'

import { updateOutput } from './compiler-utils'
import { TsCompiler } from './ts-compiler'

jest.mock('typescript', () => {
  const actualModule = jest.requireActual('typescript') as typeof ts

  return {
    __esModule: true,
    ...actualModule,
    default: actualModule,
  }
})
jest.mock('../../transpilers/typescript/transpile-module', () => {
  const actualModule = jest.requireActual<typeof import('../../transpilers/typescript/transpile-module')>(
    '../../transpilers/typescript/transpile-module',
  )

  return {
    ...actualModule,
    tsTranspileModule: jest.fn(),
  }
})

const mockTsTranspileModule = jest.mocked(tsTranspileModule)

const mockFolder = join(process.cwd(), 'src', '__mocks__')

const baseTsJestConfig: TsJestTransformerOptions = {
  tsconfig: join(process.cwd(), 'tsconfig.json'),
}

const logTarget = logTargetMock()

describe('TsCompiler', () => {
  afterEach(() => {
    // Release the files parsed for the compilers of the test
    // @ts-expect-error testing purpose
    TsCompiler._declarationFileRegistries.clear()
  })

  describe('getResolvedModules', () => {
    const fileName = join(mockFolder, 'thing.ts')

    test('should return undefined when file name is not known to compiler', () => {
      const compiler = makeCompiler({
        tsJestConfig: baseTsJestConfig,
      })

      expect(compiler.getResolvedModules('const foo = 1', fileName, new Map())).toEqual([])
    })

    test('should return undefined when it is isolatedModules true', () => {
      const compiler = makeCompiler({
        tsJestConfig: {
          ...baseTsJestConfig,
          tsconfig: {
            isolatedModules: true,
          },
        },
      })

      expect(compiler.getResolvedModules('const foo = 1', fileName, new Map())).toEqual([])
    })

    test('should return undefined when file has no resolved modules', () => {
      const jestCacheFS = new Map<string, string>()
      jestCacheFS.set(fileName, 'const foo = 1')
      const compiler = makeCompiler(
        {
          tsJestConfig: baseTsJestConfig,
        },
        jestCacheFS,
      )

      expect(compiler.getResolvedModules('const foo = 1', fileName, new Map())).toEqual([])
    })

    test('should return resolved modules when file has resolved modules', () => {
      const jestCacheFS = new Map<string, string>()
      const importedModule1 = join(mockFolder, 'thing1.ts')
      const importedModule2 = join(mockFolder, 'thing2.ts')
      const importedModule3 = join(mockFolder, 'babel-foo.config.js')
      const fileContentWithModules = readFileSync(fileName, 'utf-8')
      jestCacheFS.set(importedModule1, readFileSync(importedModule1, 'utf-8'))
      const compiler = makeCompiler(
        {
          tsJestConfig: baseTsJestConfig,
        },
        jestCacheFS,
      )

      expect(
        compiler
          .getResolvedModules(fileContentWithModules, fileName, new Map())
          .map((resolvedFileName) => normalize(resolvedFileName)),
      ).toEqual([importedModule3, importedModule1, importedModule2])
    })

    test.each([true, false])('uses the watch cache only when the initial cache is empty: %p', (initialCacheIsEmpty) => {
      const importedFile = join(mockFolder, 'thing1.ts')
      const nestedFile = join(mockFolder, 'thing2.ts')
      const initialCache = new Map(initialCacheIsEmpty ? [] : [[importedFile, 'export const value = 1']])
      const watchCache = new Map([
        [importedFile, "import './thing2'"],
        [nestedFile, 'export const value = 2'],
      ])
      const compiler = makeCompiler({ tsJestConfig: baseTsJestConfig }, initialCache)

      expect(compiler.getResolvedModules("import './thing1'", fileName, watchCache).map(normalize)).toEqual(
        initialCacheIsEmpty ? [importedFile, nestedFile] : [importedFile],
      )
    })

    test('deduplicates local imports and excludes unresolved and external library imports', () => {
      const importedFile = join(mockFolder, 'thing1.ts')
      const nestedFile = join(mockFolder, 'thing2.ts')
      const compiler = makeCompiler(
        { tsJestConfig: baseTsJestConfig },
        new Map([
          [importedFile, "import './thing2'"],
          [nestedFile, 'export const value = 2'],
        ]),
      )

      expect(
        compiler
          .getResolvedModules(
            "import './thing1'\nimport './thing1'\nimport './thing2'\nimport './missing-module'\nimport 'typescript'",
            fileName,
            new Map(),
          )
          .map(normalize),
      ).toEqual([importedFile, nestedFile])
    })
  })

  describe('language service host', () => {
    function createCompilerWithHost({
      fileNames = [],
      runtimeCache = new Map<string, string>(),
      sys = ts.sys,
    }: {
      fileNames?: string[]
      runtimeCache?: Map<string, string>
      sys?: typeof ts.sys
    } = {}) {
      const service = {
        getProgram: jest.fn<ts.LanguageService['getProgram']>(),
        getEmitOutput: jest.fn<ts.LanguageService['getEmitOutput']>().mockReturnValue({
          emitSkipped: false,
          diagnostics: [],
          outputFiles: [{ name: 'output.js', text: 'var value = 1', writeByteOrderMark: false }],
        }),
        getSemanticDiagnostics: jest.fn<ts.LanguageService['getSemanticDiagnostics']>().mockReturnValue([]),
        getSyntacticDiagnostics: jest.fn<ts.LanguageService['getSyntacticDiagnostics']>().mockReturnValue([]),
      }
      const createLanguageService = jest
        .fn<typeof ts.createLanguageService>()
        .mockReturnValue(service as unknown as ts.LanguageService)
      const createModuleResolutionCache = jest.fn(ts.createModuleResolutionCache)
      const configSet = createConfigSet({
        tsJestConfig: {
          ...baseTsJestConfig,
          tsconfig: { isolatedModules: false, sourceMap: false },
        },
        compilerModule: { ...ts, sys, createLanguageService, createModuleResolutionCache },
      })
      configSet.parsedTsConfig.fileNames = fileNames
      const compiler = new TsCompiler(configSet, runtimeCache)
      const [host] = createLanguageService.mock.calls[0]

      return { compiler, host, service, createModuleResolutionCache }
    }

    test('tracks only non-test TypeScript roots and reports unknown script versions as undefined', () => {
      const fileName = join(mockFolder, 'empty.ts')
      const testFile = join(mockFolder, 'thing.spec.ts')
      const jsFile = join(mockFolder, 'babel-foo.config.js')
      const { host } = createCompilerWithHost({ fileNames: [fileName, testFile, jsFile] })

      expect(host.getScriptFileNames()).toEqual([fileName])
      expect(host.getScriptVersion(`${mockFolder}/nested/../empty.ts`)).toBe('0')
      expect(host.getScriptVersion(testFile)).toBeUndefined()
      expect(host.getProjectVersion?.()).toBe('1')
    })

    test.each(['export const value = 1', ''])('caches runtime snapshots, including empty source: %p', (contents) => {
      const fileName = join(mockFolder, 'virtual.ts')
      const runtimeCache = new Map([[fileName, contents]])
      const readFile = jest.fn<typeof ts.sys.readFile>()
      const { host } = createCompilerWithHost({
        fileNames: [fileName],
        runtimeCache,
        sys: { ...ts.sys, readFile },
      })
      const snapshot = host.getScriptSnapshot(`${mockFolder}/nested/../virtual.ts`)

      expect(snapshot?.getText(0, snapshot.getLength())).toBe(contents)
      expect(host.getScriptVersion(fileName)).toBe('1')
      runtimeCache.set(fileName, 'export const changed = true')
      const cachedSnapshot = host.getScriptSnapshot(fileName)
      expect(cachedSnapshot?.getText(0, cachedSnapshot.getLength())).toBe(contents)
      expect(readFile).not.toHaveBeenCalled()
    })

    test('memoizes filesystem reads and leaves missing snapshots and versions undefined', () => {
      const fileName = join(mockFolder, 'empty.ts')
      const missingFile = join(mockFolder, 'missing-script.ts')
      const readFile = jest.fn(ts.sys.readFile)
      const { host } = createCompilerWithHost({ sys: { ...ts.sys, readFile } })

      expect(host.readFile(fileName)).toBe('')
      expect(host.readFile(fileName)).toBe('')
      const snapshot = host.getScriptSnapshot(fileName)
      expect(snapshot?.getLength()).toBe(0)
      expect(readFile.mock.calls.filter(([name]) => name === fileName)).toHaveLength(1)
      expect(host.getScriptSnapshot(missingFile)).toBeUndefined()
      expect(host.getScriptVersion(missingFile)).toBeUndefined()
      expect(host.getScriptFileNames()).toEqual([fileName])
    })

    test('exposes filesystem operations, transformer factories, and current compilation settings to TypeScript', () => {
      const fileName = join(mockFolder, 'empty.ts')
      const { compiler, host } = createCompilerWithHost()
      const transform = jest.fn<ts.TransformerFactory<ts.SourceFile>>()
      const options = { enabled: true }
      const factory = jest.fn<TsJestAstTransformer['before'][number]['factory']>().mockReturnValue(transform)
      compiler.configSet.resolvedTransformers.before = [{ name: 'custom', version: 1, options, factory }]

      expect(host.useCaseSensitiveFileNames?.()).toBe(ts.sys.useCaseSensitiveFileNames)
      expect(host.getCurrentDirectory()).toBe(compiler.configSet.cwd)
      expect(host.getNewLine?.()).toBe('\n')
      expect(host.fileExists(fileName)).toBe(true)
      expect(host.directoryExists?.(mockFolder)).toBe(true)
      expect(host.getDirectories?.(mockFolder)).toEqual(ts.sys.getDirectories(mockFolder))
      expect(host.readDirectory?.(mockFolder, ['.ts'], undefined, ['empty.ts']).map(normalize)).toEqual([fileName])
      expect(host.realpath?.(fileName)).toBe(ts.sys.realpath?.(fileName))
      expect(host.getDefaultLibFileName(host.getCompilationSettings())).toBe(
        ts.getDefaultLibFilePath(host.getCompilationSettings()),
      )
      expect(host.getCustomTransformers?.()).toEqual({ before: [transform], after: [], afterDeclarations: [] })
      expect(factory).toHaveBeenCalledWith(compiler, options)

      expect(
        compiler.getCompiledOutput('const value = 1', fileName, {
          depGraphs: new Map(),
          supportsStaticESM: false,
          watchMode: false,
        }),
      ).toEqual({ code: 'var value = 1', diagnostics: [] })
      expect(host.getCompilationSettings().module).toBe(ts.ModuleKind.CommonJS)
      expect(host.getProjectVersion?.()).toBe('2')
    })

    test.each([true, false])(
      'respects host case sensitivity for module resolution cache entries: %p',
      (useCaseSensitiveFileNames) => {
        const { compiler, host, createModuleResolutionCache } = createCompilerWithHost({
          sys: { ...ts.sys, useCaseSensitiveFileNames, realpath: undefined },
        })
        const resolutionCache = createModuleResolutionCache.mock.results[0].value as ts.ModuleResolutionCache
        const directory = join(mockFolder, 'MixedCase')
        const originalDirectoryCache = resolutionCache.getOrCreateCacheForDirectory(directory, undefined)
        const lowerCaseDirectoryCache = resolutionCache.getOrCreateCacheForDirectory(directory.toLowerCase(), undefined)

        if (useCaseSensitiveFileNames) {
          expect(originalDirectoryCache).not.toBe(lowerCaseDirectoryCache)
        } else {
          expect(originalDirectoryCache).toBe(lowerCaseDirectoryCache)
        }
        expect(host.useCaseSensitiveFileNames?.()).toBe(useCaseSensitiveFileNames)
        expect(host.realpath).toBeUndefined()
        // @ts-expect-error testing purpose: inspect the host passed to TypeScript module resolution
        const resolutionHost = compiler._moduleResolutionHost as ts.ModuleResolutionHost
        expect(resolutionHost.getCurrentDirectory?.()).toBe(compiler.configSet.cwd)
        expect((resolutionHost.useCaseSensitiveFileNames as () => boolean)()).toBe(useCaseSensitiveFileNames)
        expect(resolutionHost.realpath).toBeUndefined()
      },
    )
  })

  describe('module resolution after a CommonJS compile', () => {
    const tempRoots: string[] = []

    afterEach(() => {
      for (const root of tempRoots.splice(0)) {
        rmSync(root, { recursive: true, force: true })
      }
    })

    function createPackageWithExports(): { root: string; library: string } {
      // the native variant expands Windows 8.3 short names (e.g. RUNNER~1) like the TS module resolver does
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ts-jest-resolution-')))
      tempRoots.push(root)
      const library = join(root, 'node_modules', 'library')
      mkdirSync(join(library, 'foo'), { recursive: true })
      writeFileSync(
        join(library, 'package.json'),
        JSON.stringify({ name: 'library', exports: { './foo': { types: './root.d.ts', default: './root.js' } } }),
      )
      writeFileSync(join(library, 'root.d.ts'), "export declare const thing: 'root'\n")
      writeFileSync(join(library, 'nested.d.ts'), "export declare const thing: 'nested'\n")
      writeFileSync(join(library, 'foo', 'package.json'), JSON.stringify({ types: '../nested.d.ts' }))

      return { root, library }
    }

    function resolveFoo(compiler: TsCompiler, containingFile: string): string | undefined {
      // @ts-expect-error testing purpose: invoking private methods directly
      const resolutionMode = compiler._getResolutionMode(containingFile)

      // @ts-expect-error testing purpose: invoking private methods directly
      const resolvedFileName = compiler._resolveModuleName('library/foo', containingFile, resolutionMode).resolvedModule
        ?.resolvedFileName

      // TypeScript always reports forward slashes, even on Windows
      return resolvedFileName === undefined ? undefined : normalize(resolvedFileName)
    }

    function compileCommonJs(compiler: TsCompiler, root: string): void {
      const setupFile = join(root, 'setup.ts')
      writeFileSync(setupFile, 'export const setup = 1\n')
      compiler.getCompiledOutput('export const setup = 1\n', setupFile, {
        depGraphs: new Map(),
        supportsStaticESM: false,
        watchMode: false,
      })
    }

    const tsJestConfig: TsJestTransformerOptions = {
      tsconfig: { module: 'es2020', moduleResolution: 'bundler' },
    }

    test('resolves package exports with the tsconfig module resolution when a file was compiled first', () => {
      const { root, library } = createPackageWithExports()
      const testFile = join(root, 'thing.test.ts')
      const compiler = makeCompiler({ tsJestConfig })

      compileCommonJs(compiler, root)

      expect(resolveFoo(compiler, testFile)).toBe(join(library, 'root.d.ts'))
    })

    test('resolves package exports the same way before and after a file is compiled', () => {
      const { root, library } = createPackageWithExports()
      const testFile = join(root, 'thing.test.ts')
      const compiler = makeCompiler({ tsJestConfig })

      expect(resolveFoo(compiler, testFile)).toBe(join(library, 'root.d.ts'))
      compileCommonJs(compiler, root)
      expect(resolveFoo(compiler, testFile)).toBe(join(library, 'root.d.ts'))
    })
  })

  describe('_resolveModuleName', () => {
    const fileName = join(mockFolder, 'thing.ts')
    const node10 = ts.ModuleResolutionKind.Node10 ?? ts.ModuleResolutionKind.NodeJs
    const modernModuleResolutions = (
      [
        ['Node16', ts.ModuleResolutionKind.Node16],
        ['NodeNext', ts.ModuleResolutionKind.NodeNext],
        ['Bundler', ts.ModuleResolutionKind.Bundler],
      ] as const
    ).filter(([, moduleResolution]) => moduleResolution !== undefined)

    function buildCompilerWithResolverSpies(): {
      compiler: TsCompiler
      resolveSpy: jest.Mock
      getImpliedSpy: jest.Mock
      getEmitModuleResolutionKindSpy: jest.Mock
    } {
      if (typeof ts.getImpliedNodeFormatForFile !== 'function') {
        throw new Error(
          'ts.getImpliedNodeFormatForFile is required for these tests; the dev TypeScript version must be >= 4.5',
        )
      }
      const compiler = makeCompiler({ tsJestConfig: baseTsJestConfig })
      const resolveSpy = jest.fn().mockReturnValue({
        resolvedModule: undefined,
        failedLookupLocations: [],
      } as unknown as ts.ResolvedModuleWithFailedLookupLocations)
      const getImpliedSpy = jest.fn(ts.getImpliedNodeFormatForFile) as unknown as jest.Mock
      const getEmitModuleResolutionKind = (
        ts as typeof ts & {
          getEmitModuleResolutionKind(compilerOptions: ts.CompilerOptions): ts.ModuleResolutionKind
        }
      ).getEmitModuleResolutionKind
      const getEmitModuleResolutionKindSpy = jest.fn(getEmitModuleResolutionKind) as unknown as jest.Mock
      const tsProxy = {
        ...ts,
        resolveModuleName: resolveSpy,
        getImpliedNodeFormatForFile: getImpliedSpy,
        getEmitModuleResolutionKind: getEmitModuleResolutionKindSpy,
      } as unknown as typeof ts
      // @ts-expect-error testing purpose: replace the ts reference on this compiler instance only
      compiler._ts = tsProxy

      return { compiler, resolveSpy, getImpliedSpy, getEmitModuleResolutionKindSpy }
    }

    // Module resolution uses the compiler options from tsconfig, see #5216.
    function setCompilerOptions(compiler: TsCompiler, compilerOptions: ts.CompilerOptions): void {
      // @ts-expect-error testing purpose: replacing private compiler options
      compiler._initialCompilerOptions = { ...compiler._initialCompilerOptions, ...compilerOptions }
    }

    test.each(modernModuleResolutions)(
      'passes the resolutionMode argument from getImpliedNodeFormatForFile to resolveModuleName for %s',
      (_description, moduleResolution) => {
        const { compiler, resolveSpy, getImpliedSpy, getEmitModuleResolutionKindSpy } = buildCompilerWithResolverSpies()
        const fakeMode = ts.ModuleKind.ESNext
        getImpliedSpy.mockReturnValue(fakeMode)
        setCompilerOptions(compiler, { moduleResolution })

        // @ts-expect-error testing purpose: invoking a private method directly
        compiler._getImportedModulePaths("import 'lodash'", fileName)

        expect(getImpliedSpy).toHaveBeenCalledTimes(1)
        expect(resolveSpy).toHaveBeenCalledTimes(1)
        const call = resolveSpy.mock.calls[0]
        expect(call).toHaveLength(7)
        expect(call[0]).toBe('lodash')
        expect(call[1]).toBe(fileName)
        expect(call[5]).toBeUndefined()
        expect(call[6]).toBe(fakeMode)
        expect(getEmitModuleResolutionKindSpy).toHaveBeenCalledWith(expect.objectContaining({ moduleResolution }))
      },
    )

    test('calls getImpliedNodeFormatForFile with the importing file, host, and compiler options', () => {
      const { compiler, getImpliedSpy } = buildCompilerWithResolverSpies()
      getImpliedSpy.mockReturnValue(ts.ModuleKind.ESNext)
      setCompilerOptions(compiler, { moduleResolution: ts.ModuleResolutionKind.Node16 })
      // Clear calls made by the language service during compiler construction.
      getImpliedSpy.mockClear()

      // @ts-expect-error testing purpose: invoking a private method directly
      compiler._getImportedModulePaths("import 'lodash'", fileName)

      const callsForOurFile = getImpliedSpy.mock.calls.filter((c: unknown[]) => c[0] === fileName)
      expect(callsForOurFile).toHaveLength(1)
      const call = callsForOurFile[0]
      expect(call[0]).toBe(fileName)
      // @ts-expect-error testing purpose: inspecting the private module resolution cache
      expect(call[1]).toBe(compiler._moduleResolutionCache?.getPackageJsonInfoCache())
      expect(call[2]).toBeDefined()
      expect(call[3]).toBeDefined()
    })

    test.each([
      ['Node10', node10],
      ['Classic', ts.ModuleResolutionKind.Classic],
    ] as const)('skips getImpliedNodeFormatForFile for explicit %s', (_description, moduleResolution) => {
      const { compiler, resolveSpy, getImpliedSpy } = buildCompilerWithResolverSpies()
      setCompilerOptions(compiler, { moduleResolution })

      // @ts-expect-error testing purpose: invoking a private method directly
      compiler._getImportedModulePaths("import 'lodash'", fileName)

      expect(getImpliedSpy).not.toHaveBeenCalled()
      expect(resolveSpy).toHaveBeenCalledTimes(1)
      expect(resolveSpy.mock.calls[0][6]).toBeUndefined()
    })

    test.each([
      ['TypeScript 5 CommonJS', ts.ModuleKind.CommonJS, node10, false],
      ['TypeScript 6 AMD', ts.ModuleKind.AMD, ts.ModuleResolutionKind.Classic, false],
      ['Node16', ts.ModuleKind.Node16, ts.ModuleResolutionKind.Node16, true],
      ['NodeNext', ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext, true],
      ['Preserve', ts.ModuleKind.Preserve, ts.ModuleResolutionKind.Bundler, true],
      ['TypeScript 6 CommonJS', ts.ModuleKind.CommonJS, ts.ModuleResolutionKind.Bundler, true],
    ] as const)(
      'handles implicit module resolution for %s',
      (_description, module, effectiveModuleResolution, usesResolutionMode) => {
        const { compiler, resolveSpy, getImpliedSpy, getEmitModuleResolutionKindSpy } = buildCompilerWithResolverSpies()
        const fakeMode = ts.ModuleKind.ESNext
        getImpliedSpy.mockReturnValue(fakeMode)
        getEmitModuleResolutionKindSpy.mockReturnValue(effectiveModuleResolution)
        setCompilerOptions(compiler, { module, moduleResolution: undefined })

        // @ts-expect-error testing purpose: invoking a private method directly
        compiler._getImportedModulePaths("import 'lodash'", fileName)

        expect(getEmitModuleResolutionKindSpy).toHaveBeenCalledWith(
          expect.objectContaining({ module, moduleResolution: undefined }),
        )
        expect(getImpliedSpy).toHaveBeenCalledTimes(Number(usesResolutionMode))
        expect(resolveSpy.mock.calls[0][6]).toBe(usesResolutionMode ? fakeMode : undefined)
      },
    )

    test('passes resolutionMode = undefined when getImpliedNodeFormatForFile is not available (TypeScript < 4.5)', () => {
      const compiler = makeCompiler({ tsJestConfig: baseTsJestConfig })
      const resolveSpy = jest.fn().mockReturnValue({
        resolvedModule: undefined,
        failedLookupLocations: [],
      } as unknown as ts.ResolvedModuleWithFailedLookupLocations)
      const tsProxyWithoutHelper = {
        ...ts,
        resolveModuleName: resolveSpy,
        getImpliedNodeFormatForFile: undefined,
      } as unknown as typeof ts
      // @ts-expect-error testing purpose
      compiler._ts = tsProxyWithoutHelper
      setCompilerOptions(compiler, { moduleResolution: ts.ModuleResolutionKind.Node16 })

      // @ts-expect-error testing purpose
      compiler._getImportedModulePaths("import 'lodash'", fileName)

      expect(resolveSpy).toHaveBeenCalledTimes(1)
      const call = resolveSpy.mock.calls[0]
      expect(call).toHaveLength(7)
      expect(call[6]).toBeUndefined()
    })

    test.each([
      ['/some/file.mts', ts.ModuleKind.ESNext],
      ['/some/file.cts', ts.ModuleKind.CommonJS],
    ] as const)('derives the actual resolutionMode for explicit %s extensions', (containingFile, expectedMode) => {
      const { compiler, resolveSpy } = buildCompilerWithResolverSpies()
      setCompilerOptions(compiler, { moduleResolution: ts.ModuleResolutionKind.Node16 })

      // @ts-expect-error testing purpose
      compiler._getImportedModulePaths("import 'lodash'", containingFile)

      expect(resolveSpy.mock.calls[0][6]).toBe(expectedMode)
    })

    test('derives resolutionMode once for every import in a containing file', () => {
      const { compiler, resolveSpy, getImpliedSpy } = buildCompilerWithResolverSpies()
      const fakeMode = ts.ModuleKind.ESNext
      getImpliedSpy.mockReturnValue(fakeMode)
      setCompilerOptions(compiler, { moduleResolution: ts.ModuleResolutionKind.Node16 })
      getImpliedSpy.mockClear()

      // @ts-expect-error testing purpose: invoking a private method directly
      compiler._getImportedModulePaths("import 'lodash'\nimport 'typescript'", fileName)

      expect(getImpliedSpy).toHaveBeenCalledTimes(1)
      expect(resolveSpy).toHaveBeenCalledTimes(2)
      expect(resolveSpy.mock.calls.every((call: unknown[]) => call[6] === fakeMode)).toBe(true)
    })

    test('does not derive resolutionMode for a file without imports', () => {
      const { compiler, resolveSpy, getImpliedSpy } = buildCompilerWithResolverSpies()
      setCompilerOptions(compiler, { moduleResolution: ts.ModuleResolutionKind.Node16 })
      getImpliedSpy.mockClear()

      // @ts-expect-error testing purpose: invoking a private method directly
      compiler._getImportedModulePaths('const value = 1', fileName)

      expect(getImpliedSpy).not.toHaveBeenCalled()
      expect(resolveSpy).not.toHaveBeenCalled()
    })

    test('derives resolutionMode once for a language service module batch', () => {
      const { compiler, resolveSpy, getImpliedSpy } = buildCompilerWithResolverSpies()
      const fakeMode = ts.ModuleKind.ESNext
      let serviceHost: ts.LanguageServiceHost | undefined
      getImpliedSpy.mockReturnValue(fakeMode)
      setCompilerOptions(compiler, { moduleResolution: ts.ModuleResolutionKind.Node16 })

      // @ts-expect-error testing purpose: replace TypeScript language service creation to inspect its host
      compiler._ts = {
        // @ts-expect-error testing purpose: read the compiler-local TypeScript proxy
        ...compiler._ts,
        createLanguageService: jest.fn((host: ts.LanguageServiceHost) => {
          serviceHost = host

          return { getProgram: jest.fn() } as unknown as ts.LanguageService
        }),
      }
      // @ts-expect-error testing purpose: recreate the service with the instrumented TypeScript proxy
      compiler._createLanguageService()
      getImpliedSpy.mockClear()
      resolveSpy.mockClear()

      const resolveModuleNames = serviceHost?.resolveModuleNames as (
        moduleNames: string[],
        containingFile: string,
      ) => Array<ts.ResolvedModuleFull | undefined>
      resolveModuleNames(['lodash', 'typescript'], fileName)

      expect(getImpliedSpy).toHaveBeenCalledTimes(1)
      expect(resolveSpy).toHaveBeenCalledTimes(2)
      expect(resolveSpy.mock.calls.every((call: unknown[]) => call[6] === fakeMode)).toBe(true)

      getImpliedSpy.mockClear()
      resolveModuleNames([], fileName)
      expect(getImpliedSpy).not.toHaveBeenCalled()
    })
  })

  describe('getCompiledOutput', () => {
    describe('isolatedModules true', () => {
      const fileName = join(mockFolder, 'thing.ts')
      const fileContent = 'const bar = 1'

      test.each([
        {
          useESM: true,
          babelConfig: true,
          supportsStaticESM: false,
          module: 'CommonJS',
        },
        {
          useESM: true,
          babelConfig: false,
          supportsStaticESM: true,
          module: 'ESNext',
        },
        {
          useESM: true,
          babelConfig: false,
          supportsStaticESM: false,
          module: 'CommonJS',
        },
        {
          useESM: false,
          babelConfig: false,
          supportsStaticESM: true,
          module: 'CommonJS',
        },
      ])('should transpile code with config %p', ({ useESM, babelConfig, supportsStaticESM, module }) => {
        const compiler = makeCompiler({
          tsJestConfig: {
            ...baseTsJestConfig,
            useESM,
            babelConfig,
            tsconfig: {
              isolatedModules: true,
              customConditions: ['my-condition'],
              module,
            } as TsConfigJson,
          },
        })
        const transformersStub = {
          before: [],
          after: [],
          afterDeclarations: [],
        }
        const transpileMock = mockTsTranspileModule.mockReturnValueOnce({
          sourceMapText: '{}',
          outputText: 'var bar = 1',
          diagnostics: [],
        })
        // @ts-expect-error testing purpose
        compiler._makeTransformers = jest.fn().mockReturnValueOnce(transformersStub)
        compiler.getCompiledOutput(fileContent, fileName, {
          depGraphs: new Map(),
          supportsStaticESM,
          watchMode: false,
        })

        expect(transpileMock).toHaveBeenCalled()
        const usedCompilerOptions = transpileMock.mock.calls.at(-1)?.[1].compilerOptions as ts.CompilerOptions
        expect({
          module: usedCompilerOptions.module,
          esModuleInterop: usedCompilerOptions.esModuleInterop,
          allowSyntheticDefaultImports: usedCompilerOptions.allowSyntheticDefaultImports,
          customConditions: usedCompilerOptions.customConditions,
        }).toMatchSnapshot()
      })

      test.each([true, false])('should report diagnostics if shouldReportDiagnostics is %p', (shouldReport) => {
        const compiler = makeCompiler({
          tsJestConfig: {
            ...baseTsJestConfig,
            useESM: false,
            tsconfig: {
              isolatedModules: true,
              module: 'CommonJS',
            },
          },
        })
        compiler.configSet.raiseDiagnostics = jest.fn()
        compiler.configSet.shouldReportDiagnostics = jest
          .fn<typeof compiler.configSet.shouldReportDiagnostics>()
          .mockReturnValue(shouldReport)
        const compileOutput = {
          sourceMapText: '{}',
          outputText: 'var bar = 1',
          diagnostics: [
            {
              category: ts.DiagnosticCategory.Error,
              code: 123,
              messageText: 'An error occurs',
              file: undefined,
              start: 0,
              length: 1,
            },
          ],
        } satisfies ts.TranspileOutput
        mockTsTranspileModule.mockReturnValueOnce(compileOutput)
        compiler.getCompiledOutput(fileContent, fileName, {
          depGraphs: new Map(),
          supportsStaticESM: true,
          watchMode: false,
        })

        if (shouldReport) {
          expect(compiler.configSet.raiseDiagnostics).toHaveBeenCalledWith(
            compileOutput.diagnostics,
            fileName,
            // @ts-expect-error testing purpose
            compiler._logger,
          )
        } else {
          expect(compiler.configSet.raiseDiagnostics).not.toHaveBeenCalled()
        }
      })

      test('should ignore TS5107 only when TypeScript 6 sees ts-jest injected Node10 resolution', () => {
        const compiler = makeCompiler({
          tsJestConfig: {
            tsconfig: join(mockFolder, 'tsconfig-no-module-resolution.json'),
          },
        })
        const injectedDefaultDiagnostic: ts.Diagnostic = {
          category: ts.DiagnosticCategory.Error,
          code: 5107,
          messageText: "Option 'moduleResolution=node10' is deprecated.",
          file: undefined,
          start: undefined,
          length: undefined,
        }
        const unrelatedDeprecation: ts.Diagnostic = {
          category: ts.DiagnosticCategory.Error,
          code: 5101,
          messageText: "Option 'baseUrl' is deprecated.",
          file: undefined,
          start: undefined,
          length: undefined,
        }
        const transpileModule = jest.fn().mockReturnValue({
          outputText: 'var bar = 1',
          diagnostics: [injectedDefaultDiagnostic, unrelatedDeprecation],
        })
        // @ts-expect-error testing purpose: simulate the TypeScript 6 compatibility package
        compiler._ts = { ...ts, version: '6.0.0' }
        mockTsTranspileModule.mockReturnValueOnce(transpileModule())
        compiler.configSet.raiseDiagnostics = jest.fn()

        compiler.getCompiledOutput(fileContent, fileName, {
          depGraphs: new Map(),
          supportsStaticESM: false,
          watchMode: false,
        })

        expect(compiler.configSet.raiseDiagnostics).toHaveBeenCalledWith(
          [unrelatedDeprecation],
          fileName,
          // @ts-expect-error testing purpose
          compiler._logger,
        )
      })

      test('should preserve TS5107 when the user explicitly selects Node10 resolution', () => {
        const compiler = makeCompiler({
          tsJestConfig: {
            tsconfig: {
              isolatedModules: true,
              module: 'CommonJS',
              moduleResolution: 'Node10',
            },
          },
        })
        const diagnostic: ts.Diagnostic = {
          category: ts.DiagnosticCategory.Error,
          code: 5107,
          messageText: "Option 'moduleResolution=node10' is deprecated.",
          file: undefined,
          start: undefined,
          length: undefined,
        }
        // @ts-expect-error testing purpose: simulate the TypeScript 6 compatibility package
        compiler._ts = { ...ts, version: '6.0.0' }
        mockTsTranspileModule.mockReturnValueOnce({ outputText: 'var bar = 1', diagnostics: [diagnostic] })
        compiler.configSet.raiseDiagnostics = jest.fn()

        compiler.getCompiledOutput(fileContent, fileName, {
          depGraphs: new Map(),
          supportsStaticESM: false,
          watchMode: false,
        })

        expect(compiler.configSet.raiseDiagnostics).toHaveBeenCalledWith(
          [diagnostic],
          fileName,
          // @ts-expect-error testing purpose
          compiler._logger,
        )
      })

      test.each(['Node16', 'NodeNext'] as const)(
        'preserves TS5107 target deprecation for %s with implicit module resolution',
        (module) => {
          const folder = mkdtempSync(join(tmpdir(), 'ts-jest-modern-node-diagnostics-'))
          const tsconfig = join(folder, 'tsconfig.json')
          writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { isolatedModules: true, module, target: 'ES5' } }))
          try {
            const compiler = makeCompiler({ tsJestConfig: { tsconfig } })
            const diagnostic: ts.Diagnostic = {
              category: ts.DiagnosticCategory.Error,
              code: 5107,
              messageText: "Option 'target=ES5' is deprecated.",
              file: undefined,
              start: undefined,
              length: undefined,
            }
            // @ts-expect-error testing purpose: simulate the TypeScript 6 compatibility package
            compiler._ts = { ...ts, version: '6.0.0' }
            mockTsTranspileModule.mockReturnValueOnce({ outputText: 'var bar = 1', diagnostics: [diagnostic] })
            compiler.configSet.raiseDiagnostics = jest.fn()

            compiler.getCompiledOutput(fileContent, fileName, {
              depGraphs: new Map(),
              supportsStaticESM: false,
              watchMode: false,
            })

            expect(compiler.configSet.raiseDiagnostics).toHaveBeenCalledWith([diagnostic], fileName, expect.anything())
          } finally {
            rmSync(folder, { recursive: true, force: true })
          }
        },
      )

      test.each([undefined, []])('accepts TypeScript 6 output without deprecation diagnostics: %p', (diagnostics) => {
        const compiler = makeCompiler({
          tsJestConfig: { tsconfig: join(mockFolder, 'tsconfig-no-module-resolution.json') },
        })
        // @ts-expect-error testing purpose: simulate the TypeScript 6 compatibility package
        compiler._ts = { ...ts, version: '6.0.0' }
        compiler.configSet.raiseDiagnostics = jest.fn()
        mockTsTranspileModule.mockReturnValueOnce({ outputText: 'var bar = 1', diagnostics })

        expect(
          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM: false,
            watchMode: false,
          }),
        ).toEqual({ code: 'var bar = 1' })
        if (diagnostics) {
          expect(compiler.configSet.raiseDiagnostics).toHaveBeenCalledWith(diagnostics, fileName, expect.anything())
        } else {
          expect(compiler.configSet.raiseDiagnostics).not.toHaveBeenCalled()
        }
      })

      test('logs the CommonJS configuration error when Jest requests ESM output', () => {
        const compiler = makeCompiler({
          tsJestConfig: {
            useESM: true,
            tsconfig: { isolatedModules: true, module: 'CommonJS' },
          },
        })
        mockTsTranspileModule.mockReturnValueOnce({ outputText: 'var bar = 1' })

        expect(
          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM: true,
            watchMode: false,
          }),
        ).toEqual({ code: 'var bar = 1' })
        expect(logTarget.filteredLines(LogLevels.error)).toEqual(
          expect.arrayContaining([expect.stringContaining(Errors.InvalidModuleKindForEsm)]),
        )
      })

      test('sets the transpiler program before creating custom transformers', () => {
        const compiler = makeCompiler({ tsJestConfig: { tsconfig: { isolatedModules: true } } })
        const program = ts.createProgram([], {})
        const transform = jest.fn<ts.TransformerFactory<ts.SourceFile>>()
        const programsSeenByFactory: Array<ts.Program | undefined> = []
        const factory = jest.fn(() => {
          programsSeenByFactory.push(compiler.program)

          return transform
        })
        compiler.configSet.resolvedTransformers.before = [{ name: 'custom', version: 1, factory }]
        mockTsTranspileModule.mockReturnValueOnce({ outputText: 'var bar = 1' })
        compiler.getCompiledOutput(fileContent, fileName, {
          depGraphs: new Map(),
          supportsStaticESM: false,
          watchMode: false,
        })
        const createTransformers = mockTsTranspileModule.mock.calls.at(-1)?.[1].transformers as (
          program: ts.Program,
        ) => ts.CustomTransformers

        expect(createTransformers(program)).toEqual({ before: [transform], after: [], afterDeclarations: [] })
        expect(programsSeenByFactory).toEqual([program])
        expect(compiler.program).toBe(program)
      })

      it.each(['CommonJS', 'ESNext', 'Node16', 'NodeNext'])(
        'should use tsTranspileModule when module kind is %s',
        (module) => {
          const compiler = makeCompiler({
            tsJestConfig: {
              ...baseTsJestConfig,
              tsconfig: {
                isolatedModules: true,
                module,
                moduleResolution: module === 'Node16' || module === 'NodeNext' ? module : undefined,
              },
            },
          })
          mockTsTranspileModule.mockReturnValueOnce({
            outputText: '',
          })

          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM: true,
            watchMode: false,
          })

          expect(mockTsTranspileModule).toHaveBeenCalled()
          expect(mockTsTranspileModule.mock.calls[0][2]).toBe(compiler.configSet.compilerModule)
        },
      )
    })

    describe('isolatedModules false', () => {
      const fileName = join(mockFolder, 'thing.ts')
      const fileContent = 'const bar = 1'
      const jsOutput = 'var bar = 1'
      const sourceMap = '{}'

      test('should return the original js content for js file with allowJs false and show warning log', () => {
        const configSet = createConfigSet({
          tsJestConfig: {
            ...baseTsJestConfig,
            tsconfig: {
              allowJs: false,
            },
          },
        })
        const compiler = new TsCompiler(configSet, new Map())

        expect(
          compiler.getCompiledOutput('const foo = 1', 'foo.js', {
            supportsStaticESM: false,
            depGraphs: new Map(),
            watchMode: false,
          }),
        ).toEqual({
          code: 'const foo = 1',
        })
        expect(logTarget.filteredLines(LogLevels.warn)).toEqual(
          expect.arrayContaining([
            expect.stringContaining(interpolate(Errors.GotJsFileButAllowJsFalse, { path: 'foo.js' })),
          ]),
        )
      })

      test.each([
        {
          useESM: true,
          supportsStaticESM: true,
          moduleValue: 'ESNext',
          expectedModule: ts.ModuleKind.ESNext,
          expectedEsModuleInterop: false,
          // ESM path with forced module: ESNext — Bundler from ts-jest's tsconfig
          // is compatible and passes through.
          expectedModuleResolution: ts.ModuleResolutionKind.Bundler,
          // moduleResolution Bundler supports customConditions; the user's value
          // flows through unchanged.
          expectedCustomConditions: ['my-condition'],
        },
        {
          useESM: true,
          supportsStaticESM: false,
          moduleValue: 'ESNext',
          expectedModule: ts.ModuleKind.CommonJS,
          expectedEsModuleInterop: false,
          // CJS path (useESM but no static ESM support) with forced module: CommonJS.
          // Bundler is incompatible with CommonJS on TypeScript ≤ 5 (TS5095), so it
          // is substituted to Node10.
          expectedModuleResolution: ts.ModuleResolutionKind.Node10,
          // moduleResolution Node10 does not support customConditions (TS5098),
          // so the option is cleared.
          expectedCustomConditions: undefined,
        },
        {
          useESM: false,
          supportsStaticESM: true,
          moduleValue: 'ESNext',
          expectedModule: ts.ModuleKind.CommonJS,
          expectedEsModuleInterop: false,
          // Same CJS-path substitution as above.
          expectedModuleResolution: ts.ModuleResolutionKind.Node10,
          expectedCustomConditions: undefined,
        },
      ])(
        'should compile codes with useESM %p',
        ({
          useESM,
          supportsStaticESM,
          moduleValue,
          expectedModule,
          expectedEsModuleInterop,
          expectedModuleResolution,
          expectedCustomConditions,
        }) => {
          const configSet = createConfigSet({
            tsJestConfig: {
              ...baseTsJestConfig,
              useESM,
              tsconfig: {
                module: moduleValue as TsConfigJson.CompilerOptions['module'],
                esModuleInterop: false,
                customConditions: ['my-condition'],
              },
            },
          })
          const emptyFile = join(mockFolder, 'empty.ts')
          configSet.parsedTsConfig.fileNames.push(emptyFile)
          const compiler = new TsCompiler(configSet, new Map())
          // @ts-expect-error testing purpose
          compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
            outputFiles: [{ text: sourceMap }, { text: jsOutput }],
            emitSkipped: false,
          } as ts.EmitOutput)
          // @ts-expect-error testing purpose
          compiler.getDiagnostics = jest.fn().mockReturnValue([])

          const output = compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM,
            watchMode: false,
          })

          // @ts-expect-error testing purpose
          const usedCompilerOptions = compiler._compilerOptions

          expect(usedCompilerOptions.module).toBe(expectedModule)
          expect(usedCompilerOptions.esModuleInterop).toBe(expectedEsModuleInterop)
          // baseTsJestConfig points at ts-jest's own tsconfig.json which sets
          // moduleResolution to Bundler. After #4198 the compiler preserves that value
          // when compatible with the forced module, and otherwise substitutes a
          // compatible value — see fixupCompilerOptionsForModuleKind for the rules.
          expect(usedCompilerOptions.moduleResolution).toBe(expectedModuleResolution)
          expect(usedCompilerOptions.customConditions).toEqual(expectedCustomConditions)
          expect(output).toEqual({
            code: updateOutput(jsOutput, fileName, sourceMap),
            diagnostics: [],
          })

          // @ts-expect-error testing purpose
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
          compiler._languageService!.getSemanticDiagnostics(fileName)

          // @ts-expect-error testing purpose
          expect(compiler._fileContentCache.has(emptyFile)).toBe(true)
        },
      )

      test('should compile codes for ESM mode and show warning with modern Node module', () => {
        const configSet = createConfigSet({
          tsJestConfig: {
            ...baseTsJestConfig,
            useESM: true,
            tsconfig: {
              module: 'NodeNext',
              esModuleInterop: false,
              customConditions: ['my-condition'],
            },
          },
        })
        const emptyFile = join(mockFolder, 'empty.ts')
        configSet.parsedTsConfig.fileNames.push(emptyFile)
        const compiler = new TsCompiler(configSet, new Map())
        // @ts-expect-error testing purpose
        compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
          outputFiles: [{ text: sourceMap }, { text: jsOutput }],
          emitSkipped: false,
        } as ts.EmitOutput)
        // @ts-expect-error testing purpose
        compiler.getDiagnostics = jest.fn().mockReturnValue([])

        const output = compiler.getCompiledOutput(fileContent, fileName, {
          depGraphs: new Map(),
          supportsStaticESM: true,
          watchMode: false,
        })

        // @ts-expect-error testing purpose
        const usedCompilerOptions = compiler._compilerOptions

        expect(usedCompilerOptions.module).toBe(ts.ModuleKind.ESNext)
        expect(usedCompilerOptions.esModuleInterop).toBe(true)
        // moduleResolution Bundler supports customConditions; the user's value
        // (`['my-condition']` set above) flows through unchanged.
        expect(usedCompilerOptions.customConditions).toEqual(['my-condition'])
        // baseTsJestConfig points at ts-jest's own tsconfig.json which sets
        // moduleResolution to Bundler. After #4198 the compiler preserves that value
        // instead of forcing it to Node10 — see fixupCompilerOptionsForModuleKind.
        expect(usedCompilerOptions.moduleResolution).toBe(ts.ModuleResolutionKind.Bundler)
        expect(output).toEqual({
          code: updateOutput(jsOutput, fileName, sourceMap),
          diagnostics: [],
        })
        expect(logTarget.filteredLines(LogLevels.warn)).toEqual(
          expect.arrayContaining([expect.stringContaining(Helps.UsingModernNodeResolution)]),
        )

        // @ts-expect-error testing purpose
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        compiler._languageService!.getSemanticDiagnostics(fileName)

        // @ts-expect-error testing purpose
        expect(compiler._fileContentCache.has(emptyFile)).toBe(true)
      })

      // Closes #4198. Each row is a `moduleResolution` value the user explicitly sets in
      // their tsconfig. The CJS path forces `module: CommonJS`, which TypeScript binds
      // tightly to a small set of compatible resolutions on TS < 6:
      //   - Node10 / Classic: pass through (always valid with CommonJS)
      //   - Node16 / NodeNext: substitute → Node10 (TS5110 forbids them with CommonJS)
      //   - Bundler: substitute → Node10 (TS5095 forbids CommonJS+Bundler on TS < 6)
      // The TS >= 6 path is covered separately below.
      test.each([
        { moduleResolutionValue: 'Bundler', expectedKind: ts.ModuleResolutionKind.Node10 },
        { moduleResolutionValue: 'Node16', expectedKind: ts.ModuleResolutionKind.Node10 },
        { moduleResolutionValue: 'NodeNext', expectedKind: ts.ModuleResolutionKind.Node10 },
        { moduleResolutionValue: 'Classic', expectedKind: ts.ModuleResolutionKind.Classic },
        { moduleResolutionValue: 'Node10', expectedKind: ts.ModuleResolutionKind.Node10 },
      ])(
        'should resolve user-supplied moduleResolution %p compatibly for non-ESM compilation on TypeScript < 6',
        ({ moduleResolutionValue, expectedKind }) => {
          const configSet = createConfigSet({
            tsJestConfig: {
              ...baseTsJestConfig,
              tsconfig: {
                module: 'CommonJS',
                moduleResolution: moduleResolutionValue as TsConfigJson.CompilerOptions['moduleResolution'],
              },
            },
          })
          const emptyFile = join(mockFolder, 'empty.ts')
          configSet.parsedTsConfig.fileNames.push(emptyFile)
          const compiler = new TsCompiler(configSet, new Map())
          // @ts-expect-error testing purpose
          compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
            outputFiles: [{ text: sourceMap }, { text: jsOutput }],
            emitSkipped: false,
          } as ts.EmitOutput)
          // @ts-expect-error testing purpose
          compiler.getDiagnostics = jest.fn().mockReturnValue([])

          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM: false,
            watchMode: false,
          })

          // @ts-expect-error testing purpose
          const usedCompilerOptions = compiler._compilerOptions

          expect(usedCompilerOptions.moduleResolution).toBe(expectedKind)
        },
      )

      // TS 6 relaxed TS5095 to allow `module: CommonJS` paired with
      // `moduleResolution: Bundler`. The CJS path now honors that: user-supplied
      // Bundler is preserved instead of substituted to Node10, and Node16/NodeNext
      // substitute to Bundler (matching the ESM-path substitution above) rather
      // than Node10. The TS version is simulated by handing the compiler a ts-like
      // proxy whose `version` reports 6.x; the real `ts` module is untouched.
      test.each([
        { moduleResolutionValue: 'Bundler', expectedKind: ts.ModuleResolutionKind.Bundler },
        { moduleResolutionValue: 'Node16', expectedKind: ts.ModuleResolutionKind.Bundler },
        { moduleResolutionValue: 'NodeNext', expectedKind: ts.ModuleResolutionKind.Bundler },
        { moduleResolutionValue: 'Classic', expectedKind: ts.ModuleResolutionKind.Classic },
        { moduleResolutionValue: 'Node10', expectedKind: ts.ModuleResolutionKind.Node10 },
      ])(
        'should resolve user-supplied moduleResolution %p compatibly for non-ESM compilation on TypeScript >= 6',
        ({ moduleResolutionValue, expectedKind }) => {
          const configSet = createConfigSet({
            tsJestConfig: {
              ...baseTsJestConfig,
              tsconfig: {
                module: 'CommonJS',
                moduleResolution: moduleResolutionValue as TsConfigJson.CompilerOptions['moduleResolution'],
              },
            },
          })
          const emptyFile = join(mockFolder, 'empty.ts')
          configSet.parsedTsConfig.fileNames.push(emptyFile)
          const compiler = new TsCompiler(configSet, new Map())
          // @ts-expect-error testing purpose: replace the ts reference on this compiler
          compiler._ts = { ...ts, version: '6.0.0' } as unknown as typeof ts
          // @ts-expect-error testing purpose
          compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
            outputFiles: [{ text: sourceMap }, { text: jsOutput }],
            emitSkipped: false,
          } as ts.EmitOutput)
          // @ts-expect-error testing purpose
          compiler.getDiagnostics = jest.fn().mockReturnValue([])

          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM: false,
            watchMode: false,
          })

          // @ts-expect-error testing purpose
          const usedCompilerOptions = compiler._compilerOptions

          expect(usedCompilerOptions.moduleResolution).toBe(expectedKind)
        },
      )

      // Closes #4198 (ESM path). The ESM path forces `module: ESNext` whenever the user
      // had a modern Node module kind. ESNext pairs cleanly with Bundler/Node10/Classic
      // but not with Node16/NodeNext (TS5110), so those two are substituted to Bundler
      // — non-deprecated, broadly compatible, and the closest semantic match.
      test.each([
        { moduleResolutionValue: 'Bundler', expectedKind: ts.ModuleResolutionKind.Bundler },
        { moduleResolutionValue: 'Node16', expectedKind: ts.ModuleResolutionKind.Bundler },
        { moduleResolutionValue: 'NodeNext', expectedKind: ts.ModuleResolutionKind.Bundler },
        { moduleResolutionValue: 'Classic', expectedKind: ts.ModuleResolutionKind.Classic },
        { moduleResolutionValue: 'Node10', expectedKind: ts.ModuleResolutionKind.Node10 },
      ])(
        'should resolve user-supplied moduleResolution %p compatibly for ESM compilation',
        ({ moduleResolutionValue, expectedKind }) => {
          const configSet = createConfigSet({
            tsJestConfig: {
              ...baseTsJestConfig,
              useESM: true,
              tsconfig: {
                module: 'ESNext',
                moduleResolution: moduleResolutionValue as TsConfigJson.CompilerOptions['moduleResolution'],
              },
            },
          })
          const emptyFile = join(mockFolder, 'empty.ts')
          configSet.parsedTsConfig.fileNames.push(emptyFile)
          const compiler = new TsCompiler(configSet, new Map())
          // @ts-expect-error testing purpose
          compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
            outputFiles: [{ text: sourceMap }, { text: jsOutput }],
            emitSkipped: false,
          } as ts.EmitOutput)
          // @ts-expect-error testing purpose
          compiler.getDiagnostics = jest.fn().mockReturnValue([])

          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM: true,
            watchMode: false,
          })

          // @ts-expect-error testing purpose
          const usedCompilerOptions = compiler._compilerOptions

          expect(usedCompilerOptions.moduleResolution).toBe(expectedKind)
        },
      )

      // Regression coverage for the case where ts-jest is running against a
      // TypeScript version (4.3 - 4.9) that predates ModuleResolutionKind.Bundler.
      // The peerDependency range is `>=4.3 <7`, so this matters: on those
      // versions `ts.ModuleResolutionKind.Bundler` is `undefined` at runtime
      // and the ESM-path Node16/NodeNext substitution must fall back to Node10
      // rather than returning an undefined moduleResolution. Simulated by
      // constructing a ts-like module whose ModuleResolutionKind has Bundler
      // stripped, then exercising the private resolver directly.
      describe('moduleResolution fallback when ModuleResolutionKind.Bundler is unavailable (TypeScript < 5.0)', () => {
        /**
         * Build a TsCompiler whose `_ts` reference simulates a TypeScript runtime
         * predating `ModuleResolutionKind.Bundler` (TS 4.3 - 4.9). Used by the
         * tests in this describe block to verify the ESM-path Node16/NodeNext
         * substitution falls back to Node10 rather than returning `undefined`
         * when Bundler is missing from the runtime enum.
         */
        function buildCompilerWithoutBundler(): TsCompiler {
          const configSet = createConfigSet({ tsJestConfig: baseTsJestConfig })
          const compiler = new TsCompiler(configSet, new Map())
          const tsLikeWithoutBundler = {
            ...ts,
            ModuleResolutionKind: { ...ts.ModuleResolutionKind, Bundler: undefined },
          } as unknown as typeof ts
          // @ts-expect-error testing purpose: replace the ts reference to simulate a runtime where Bundler is missing
          compiler._ts = tsLikeWithoutBundler

          return compiler
        }

        test.each([ts.ModuleResolutionKind.Node16, ts.ModuleResolutionKind.NodeNext])(
          'returns Node10 (not undefined) when the user supplies %p on the ESM path',
          (userKind) => {
            const compiler = buildCompilerWithoutBundler()
            // @ts-expect-error testing purpose: invoking a private method directly
            const resolved = compiler.resolveCompatibleModuleResolution(ts.ModuleKind.ESNext, userKind)
            expect(resolved).toBe(ts.ModuleResolutionKind.Node10)
          },
        )

        test('returns Node10 when the user supplies Node16/NodeNext on the CJS path (no behavior change)', () => {
          const compiler = buildCompilerWithoutBundler()
          // @ts-expect-error testing purpose: invoking a private method directly
          const resolved = compiler.resolveCompatibleModuleResolution(
            ts.ModuleKind.CommonJS,
            ts.ModuleResolutionKind.NodeNext,
          )
          expect(resolved).toBe(ts.ModuleResolutionKind.Node10)
        })

        test('preserves explicitly supplied Node10/Classic (the user-supplied-Bundler branch is unreachable on TS < 5)', () => {
          const compiler = buildCompilerWithoutBundler()
          for (const userKind of [ts.ModuleResolutionKind.Node10, ts.ModuleResolutionKind.Classic]) {
            // @ts-expect-error testing purpose: invoking a private method directly
            const cjs = compiler.resolveCompatibleModuleResolution(ts.ModuleKind.CommonJS, userKind)
            // @ts-expect-error testing purpose: invoking a private method directly
            const esm = compiler.resolveCompatibleModuleResolution(ts.ModuleKind.ESNext, userKind)
            expect(cjs).toBe(userKind)
            expect(esm).toBe(userKind)
          }
        })
      })

      // TypeScript pairs `moduleResolution: bundler` only with the ES-module
      // module kinds (`ES2015` / `ES2020` / `ES2022` / `ESNext`) or `Preserve`.
      // Pairing it with `CommonJS`, `AMD`, `UMD`, `System`, or `None` raises
      // TS5095 — verified empirically on TypeScript 5.9.3 with `tsc -p` against
      // each `module` value. These tests pin the compatibility check that gates
      // the Node16/NodeNext substitution and the user-supplied Bundler
      // pass-through, so neither path emits an invalid pair when the user's
      // `module` is non-ES.
      describe('moduleResolution compatibility — Bundler-incompatible module kinds', () => {
        const incompatibleKinds = [
          ['AMD', ts.ModuleKind.AMD],
          ['UMD', ts.ModuleKind.UMD],
          ['System', ts.ModuleKind.System],
          ['None', ts.ModuleKind.None],
          ['CommonJS', ts.ModuleKind.CommonJS],
        ] as const

        const remappedToNode10 = [
          ['Node16', ts.ModuleResolutionKind.Node16],
          ['NodeNext', ts.ModuleResolutionKind.NodeNext],
          ['Bundler', ts.ModuleResolutionKind.Bundler],
        ] as const

        test.each(
          incompatibleKinds.flatMap(([moduleName, moduleKind]) =>
            remappedToNode10.map(([resolutionName, userResolution]) => ({
              moduleName,
              moduleKind,
              resolutionName,
              userResolution,
            })),
          ),
        )(
          'falls back to Node10 when forced module=$moduleName paired with user resolution=$resolutionName',
          ({ moduleKind, userResolution }) => {
            const configSet = createConfigSet({ tsJestConfig: baseTsJestConfig })
            const compiler = new TsCompiler(configSet, new Map())
            // @ts-expect-error testing purpose: invoking a private method directly
            const resolved = compiler.resolveCompatibleModuleResolution(moduleKind, userResolution)
            expect(resolved).toBe(ts.ModuleResolutionKind.Node10)
          },
        )

        test.each(incompatibleKinds)(
          'preserves explicitly compatible user resolution (Node10 / Classic) on forced module=%s',
          (_moduleName, moduleKind) => {
            const configSet = createConfigSet({ tsJestConfig: baseTsJestConfig })
            const compiler = new TsCompiler(configSet, new Map())
            for (const userKind of [ts.ModuleResolutionKind.Node10, ts.ModuleResolutionKind.Classic]) {
              // @ts-expect-error testing purpose: invoking a private method directly
              const resolved = compiler.resolveCompatibleModuleResolution(moduleKind, userKind)
              expect(resolved).toBe(userKind)
            }
          },
        )
      })

      // Positive coverage for the Bundler-compatible side of the same
      // compatibility check. ES-family modules + `Preserve` (TS 5.4+) are the
      // only kinds TypeScript accepts alongside `moduleResolution: bundler`,
      // so Node16/NodeNext should substitute to Bundler and explicitly-set
      // Bundler should pass through unchanged.
      describe('moduleResolution compatibility — Bundler-compatible module kinds', () => {
        // `ModuleKind.Preserve` was introduced in TypeScript 5.4; on older
        // TypeScript versions the property is `undefined` at runtime. Skip
        // that row when the enum value is missing so the test never invokes
        // `resolveCompatibleModuleResolution(undefined, ...)`, mirroring the
        // production guard in `isBundlerCompatibleModuleKind`.
        const compatibleKinds = [
          ['ES2015', ts.ModuleKind.ES2015] as const,
          ['ES2020', ts.ModuleKind.ES2020] as const,
          ['ES2022', ts.ModuleKind.ES2022] as const,
          ['ESNext', ts.ModuleKind.ESNext] as const,
          ...(ts.ModuleKind.Preserve !== undefined ? [['Preserve', ts.ModuleKind.Preserve] as const] : []),
        ] as const

        test.each(
          compatibleKinds.flatMap(([moduleName, moduleKind]) =>
            [
              ['Node16', ts.ModuleResolutionKind.Node16],
              ['NodeNext', ts.ModuleResolutionKind.NodeNext],
              ['Bundler', ts.ModuleResolutionKind.Bundler],
            ].map(([resolutionName, userResolution]) => ({
              moduleName,
              moduleKind,
              resolutionName,
              userResolution,
            })),
          ),
        )(
          'resolves to Bundler when forced module=$moduleName paired with user resolution=$resolutionName',
          ({ moduleKind, userResolution }) => {
            const configSet = createConfigSet({ tsJestConfig: baseTsJestConfig })
            const compiler = new TsCompiler(configSet, new Map())
            // @ts-expect-error testing purpose: invoking a private method directly
            const resolved = compiler.resolveCompatibleModuleResolution(moduleKind, userResolution)
            expect(resolved).toBe(ts.ModuleResolutionKind.Bundler)
          },
        )

        test.each(compatibleKinds)(
          'preserves Node10 / Classic as the user-supplied value on forced module=%s',
          (_moduleName, moduleKind) => {
            const configSet = createConfigSet({ tsJestConfig: baseTsJestConfig })
            const compiler = new TsCompiler(configSet, new Map())
            for (const userKind of [ts.ModuleResolutionKind.Node10, ts.ModuleResolutionKind.Classic]) {
              // @ts-expect-error testing purpose: invoking a private method directly
              const resolved = compiler.resolveCompatibleModuleResolution(moduleKind, userKind)
              expect(resolved).toBe(userKind)
            }
          },
        )
      })

      // End-to-end coverage that walks the full `getCompiledOutput` path with
      // a non-ES `module` selection. Pins that `fixupCompilerOptionsForModuleKind`
      // produces a TypeScript-valid `module` + `moduleResolution` pair (no
      // TS5095 in real consumer compilation) when the user has selected
      // `module: AMD` and a modern `moduleResolution`.
      test('full flow: module=AMD + moduleResolution=NodeNext lands on (AMD, Node10)', () => {
        const configSet = createConfigSet({
          tsJestConfig: {
            ...baseTsJestConfig,
            useESM: true,
            tsconfig: {
              module: 'AMD',
              moduleResolution: 'NodeNext',
              esModuleInterop: false,
            },
          },
        })
        const emptyFile = join(mockFolder, 'empty.ts')
        configSet.parsedTsConfig.fileNames.push(emptyFile)
        const compiler = new TsCompiler(configSet, new Map())
        // @ts-expect-error testing purpose
        compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
          outputFiles: [{ text: sourceMap }, { text: jsOutput }],
          emitSkipped: false,
        } as ts.EmitOutput)
        // @ts-expect-error testing purpose
        compiler.getDiagnostics = jest.fn().mockReturnValue([])

        compiler.getCompiledOutput(fileContent, fileName, {
          depGraphs: new Map(),
          supportsStaticESM: true,
          watchMode: false,
        })

        // @ts-expect-error testing purpose
        const usedCompilerOptions = compiler._compilerOptions

        expect(usedCompilerOptions.module).toBe(ts.ModuleKind.AMD)
        expect(usedCompilerOptions.moduleResolution).toBe(ts.ModuleResolutionKind.Node10)
      })

      // `customConditions` is only valid alongside `moduleResolution: bundler`,
      // `node16`, or `nodenext` — TypeScript raises TS5098 otherwise (verified
      // empirically against TypeScript 5.9.3 with `tsc -p`). Before #4198 the
      // surrounding `fixupCompilerOptionsForModuleKind` cleared
      // `customConditions` unconditionally because the hardcoded `Node10`
      // override always made it incompatible. After the fix, the resolved
      // `moduleResolution` can be `Bundler` (e.g. user has `Node16`/`NodeNext`
      // paired with an ES-family `module`), so the user's `customConditions`
      // must flow through unchanged in that case rather than being silently
      // dropped. These tests pin both directions.
      describe('customConditions preservation', () => {
        function buildCompilerWithCustomConditions(
          moduleValue: TsConfigJson.CompilerOptions['module'],
          moduleResolutionValue: TsConfigJson.CompilerOptions['moduleResolution'],
          useESM: boolean,
          supportsStaticESM: boolean,
        ): { compiler: TsCompiler; usedCompilerOptions: ts.CompilerOptions } {
          const configSet = createConfigSet({
            tsJestConfig: {
              ...baseTsJestConfig,
              useESM,
              tsconfig: {
                module: moduleValue,
                moduleResolution: moduleResolutionValue,
                customConditions: ['my-condition'],
              },
            },
          })
          const emptyFile = join(mockFolder, 'empty.ts')
          configSet.parsedTsConfig.fileNames.push(emptyFile)
          const compiler = new TsCompiler(configSet, new Map())
          // @ts-expect-error testing purpose
          compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
            outputFiles: [{ text: sourceMap }, { text: jsOutput }],
            emitSkipped: false,
          } as ts.EmitOutput)
          // @ts-expect-error testing purpose
          compiler.getDiagnostics = jest.fn().mockReturnValue([])

          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM,
            watchMode: false,
          })

          // @ts-expect-error testing purpose
          return { compiler, usedCompilerOptions: compiler._compilerOptions }
        }

        // ESM path with an ES-family forced module: the substitution lands on
        // `Bundler`, which supports `customConditions` — preserve it.
        test.each([
          ['ESNext', 'NodeNext'],
          ['ESNext', 'Node16'],
          ['ESNext', 'Bundler'],
        ] as const)(
          'preserves customConditions on ESM path when module=%p + user resolution=%p resolves to Bundler',
          (moduleValue, resolutionValue) => {
            const { usedCompilerOptions } = buildCompilerWithCustomConditions(
              moduleValue as TsConfigJson.CompilerOptions['module'],
              resolutionValue as TsConfigJson.CompilerOptions['moduleResolution'],
              true,
              true,
            )
            expect(usedCompilerOptions.moduleResolution).toBe(ts.ModuleResolutionKind.Bundler)
            expect(usedCompilerOptions.customConditions).toEqual(['my-condition'])
          },
        )

        // ESM path with a non-ES forced module (AMD/UMD/System/None): the
        // substitution lands on `Node10`, which does NOT support
        // `customConditions` — clear it to avoid TS5098 in real consumer
        // compilation.
        test.each([
          ['AMD', 'NodeNext'],
          ['UMD', 'NodeNext'],
          ['System', 'Node16'],
          ['None', 'Bundler'],
        ] as const)(
          'clears customConditions on ESM path when module=%p + user resolution=%p resolves to Node10',
          (moduleValue, resolutionValue) => {
            const { usedCompilerOptions } = buildCompilerWithCustomConditions(
              moduleValue as TsConfigJson.CompilerOptions['module'],
              resolutionValue as TsConfigJson.CompilerOptions['moduleResolution'],
              true,
              true,
            )
            expect(usedCompilerOptions.moduleResolution).toBe(ts.ModuleResolutionKind.Node10)
            expect(usedCompilerOptions.customConditions).toBeUndefined()
          },
        )

        // CJS path: forced module is `CommonJS`, which is not in the
        // Bundler-compatible allowlist on the supported TS range, so the
        // resolved value is always `Node10` (or `Classic` if explicitly
        // chosen). Either way, `customConditions` must be cleared.
        test.each([
          ['CommonJS', 'NodeNext'],
          ['CommonJS', 'Bundler'],
          ['CommonJS', 'Node10'],
        ] as const)(
          'clears customConditions on CJS path when module=%p + user resolution=%p',
          (moduleValue, resolutionValue) => {
            const { usedCompilerOptions } = buildCompilerWithCustomConditions(
              moduleValue as TsConfigJson.CompilerOptions['module'],
              resolutionValue as TsConfigJson.CompilerOptions['moduleResolution'],
              false,
              false,
            )
            expect(usedCompilerOptions.moduleResolution).toBe(ts.ModuleResolutionKind.Node10)
            expect(usedCompilerOptions.customConditions).toBeUndefined()
          },
        )

        // Direct unit test for the helper — pins the TypeScript-rule mapping
        // independently of the call sites, so a future change to the helper
        // (e.g. adding the TS6 CommonJS+Bundler relaxation) doesn't have to
        // re-discover which resolution kinds support customConditions.
        //
        // Skip enum members that don't exist on the active TypeScript runtime
        // (`Bundler` was introduced in TS 5.0; `Node16` / `NodeNext` in TS
        // 4.7). Without these guards the equality check inside the helper —
        // `resolved === R.Bundler` — would compare `undefined === undefined`
        // on older TS and silently pass for the wrong reason.
        test('preserveCustomConditionsIfCompatible returns input only for Bundler / Node16 / NodeNext', () => {
          const compiler = new TsCompiler(createConfigSet({ tsJestConfig: baseTsJestConfig }), new Map())
          const userValue = ['my-condition']
          const supportedCases: ReadonlyArray<readonly [ts.ModuleResolutionKind, string[]]> = [
            ...(ts.ModuleResolutionKind.Bundler !== undefined
              ? [[ts.ModuleResolutionKind.Bundler, userValue] as const]
              : []),
            ...(ts.ModuleResolutionKind.Node16 !== undefined
              ? [[ts.ModuleResolutionKind.Node16, userValue] as const]
              : []),
            ...(ts.ModuleResolutionKind.NodeNext !== undefined
              ? [[ts.ModuleResolutionKind.NodeNext, userValue] as const]
              : []),
          ]
          const unsupportedCases: ReadonlyArray<readonly [ts.ModuleResolutionKind, undefined]> = [
            [ts.ModuleResolutionKind.Node10, undefined],
            [ts.ModuleResolutionKind.Classic, undefined],
          ]
          const cases = [...supportedCases, ...unsupportedCases]
          // Sanity-check the matrix did not collapse to only the
          // unsupportedCases on a TS runtime where every supported kind is
          // missing — that would silently weaken this test.
          expect(supportedCases.length).toBeGreaterThan(0)
          for (const [resolved, expected] of cases) {
            // @ts-expect-error testing purpose: invoking a private method directly
            const result = compiler.preserveCustomConditionsIfCompatible(resolved, userValue)
            expect(result).toEqual(expected)
          }
        })

        test('preserveCustomConditionsIfCompatible returns undefined when user did not set customConditions', () => {
          const compiler = new TsCompiler(createConfigSet({ tsJestConfig: baseTsJestConfig }), new Map())
          // Same TS-version-availability guard as the test above: only iterate
          // over enum kinds that are defined at runtime so the helper is
          // never invoked with an `undefined` argument on older TS.
          const definedResolutionKinds = (
            [
              ts.ModuleResolutionKind.Bundler,
              ts.ModuleResolutionKind.Node16,
              ts.ModuleResolutionKind.NodeNext,
              ts.ModuleResolutionKind.Node10,
              ts.ModuleResolutionKind.Classic,
            ] as const
          ).filter((kind): kind is ts.ModuleResolutionKind => kind !== undefined)
          for (const resolved of definedResolutionKinds) {
            // @ts-expect-error testing purpose: invoking a private method directly
            const result = compiler.preserveCustomConditionsIfCompatible(resolved, undefined)
            expect(result).toBeUndefined()
          }
        })
      })

      test('should show a warning message and return original file content for non ts/tsx files if emitSkipped is true', () => {
        const compiler = makeCompiler({
          tsJestConfig: { ...baseTsJestConfig, tsconfig: { allowJs: true } },
        })
        // @ts-expect-error testing purpose
        compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
          outputFiles: [{ text: sourceMap }, { text: jsOutput }],
          emitSkipped: true,
        } as ts.EmitOutput)
        // @ts-expect-error testing purpose
        compiler._logger.warn = jest.fn()
        // @ts-expect-error testing purpose
        compiler.getDiagnostics = jest.fn().mockReturnValue([])
        const fileToCheck = fileName.replace('.ts', '.js')

        const output = compiler.getCompiledOutput(fileContent, fileToCheck, {
          depGraphs: new Map(),
          supportsStaticESM: false,
          watchMode: false,
        })

        // @ts-expect-error testing purpose
        expect(compiler._logger.warn).toHaveBeenCalled()
        // @ts-expect-error testing purpose
        expect(compiler._logger.warn).toHaveBeenCalledWith(
          interpolate(Errors.CannotProcessFileReturnOriginal, { file: fileToCheck }),
        )
        expect(output).toEqual({
          code: updateOutput(fileContent, fileToCheck),
        })
      })

      test.each([fileName, fileName.replace('.ts', '.tsx')])(
        'should throw error for ts/tsx files if emitSkipped is true',
        (fileToCheck) => {
          const compiler = makeCompiler({
            tsJestConfig: { ...baseTsJestConfig },
          })
          // @ts-expect-error testing purpose
          compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
            outputFiles: [{ text: sourceMap }, { text: jsOutput }],
            emitSkipped: true,
          } as ts.EmitOutput)
          // @ts-expect-error testing purpose
          compiler._logger.warn = jest.fn()
          // @ts-expect-error testing purpose
          compiler.getDiagnostics = jest.fn().mockReturnValue([])

          // @ts-expect-error testing purpose
          expect(compiler._logger.warn).not.toHaveBeenCalled()
          expect(() =>
            compiler.getCompiledOutput(fileContent, fileToCheck, {
              depGraphs: new Map(),
              supportsStaticESM: false,
              watchMode: false,
            }),
          ).toThrow()
        },
      )

      test('should throw the generic error when emitSkipped is true without error diagnostics', () => {
        const compiler = makeCompiler({
          tsJestConfig: { ...baseTsJestConfig },
        })
        // @ts-expect-error testing purpose
        compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
          outputFiles: [],
          emitSkipped: true,
          diagnostics: [],
        } as ts.EmitOutput)
        // @ts-expect-error testing purpose
        compiler.getDiagnostics = jest.fn().mockReturnValue([])

        expect(() =>
          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM: false,
            watchMode: false,
          }),
        ).toThrow(interpolate(Errors.CannotProcessFile, { file: fileName }))
      })

      test('should throw emit error diagnostics for ts files if emitSkipped is true', () => {
        const compiler = makeCompiler({
          tsJestConfig: { ...baseTsJestConfig },
        })
        // @ts-expect-error testing purpose
        compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
          outputFiles: [],
          emitSkipped: true,
          diagnostics: [
            {
              category: ts.DiagnosticCategory.Warning,
              code: 1111,
              messageText: 'Some warning',
              file: undefined,
              start: undefined,
              length: undefined,
            },
            {
              category: ts.DiagnosticCategory.Error,
              code: 2322,
              messageText: "Type 'string' is not assignable to type 'number'.",
              file: undefined,
              start: undefined,
              length: undefined,
            },
          ],
        } as ts.EmitOutput)
        // @ts-expect-error testing purpose
        compiler.getDiagnostics = jest.fn().mockReturnValue([])

        let thrown: unknown
        try {
          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM: false,
            watchMode: false,
          })
        } catch (error) {
          thrown = error
        }

        expect(thrown).toBeInstanceOf(Error)
        expect((thrown as Error).message).toContain("error TS2322: Type 'string' is not assignable to type 'number'.")
        expect((thrown as Error).message).not.toContain('TS1111')
        expect((thrown as Error).message).not.toContain('outDir')
      })

      test('should report the type error instead of the generic error with noEmitOnError in ESM mode', () => {
        const compiler = makeCompiler({
          tsJestConfig: {
            useESM: true,
            tsconfig: {
              noEmitOnError: true,
            },
          },
        })

        expect(() =>
          compiler.getCompiledOutput("const foo: number = 'bar'", fileName, {
            depGraphs: new Map(),
            supportsStaticESM: true,
            watchMode: false,
          }),
        ).toThrow("error TS2322: Type 'string' is not assignable to type 'number'.")
      })

      test('should throw error when there are no outputFiles', () => {
        const compiler = makeCompiler({
          tsJestConfig: {
            tsconfig: { module: 'CommonJS' },
          },
        })
        // @ts-expect-error testing purpose
        compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
          outputFiles: [],
          emitSkipped: false,
        } as ts.EmitOutput)
        // @ts-expect-error testing purpose
        compiler.getDiagnostics = jest.fn().mockReturnValue([])

        expect(() =>
          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs: new Map(),
            supportsStaticESM: false,
            watchMode: false,
          }),
        ).toThrow(
          new TypeError(
            interpolate(Errors.UnableToRequireDefinitionFile, {
              file: basename(fileName),
            }),
          ),
        )
      })

      describe('cross-compile module kind tracking', () => {
        const targetFile = join(mockFolder, 'thing.ts')
        const otherFile = join(mockFolder, 'thing1.ts')
        const stubbedEmit = {
          outputFiles: [{ text: sourceMap }, { text: jsOutput }],
          emitSkipped: false,
        } as ts.EmitOutput

        function buildCompiler(): TsCompiler {
          const configSet = createConfigSet({
            tsJestConfig: {
              ...baseTsJestConfig,
              useESM: true,
              tsconfig: { module: 'ESNext' } as TsConfigJson,
            },
          })
          configSet.parsedTsConfig.fileNames.push(targetFile)
          const compiler = new TsCompiler(configSet, new Map())
          // @ts-expect-error testing purpose
          compiler._languageService.getEmitOutput = jest.fn().mockReturnValue(stubbedEmit)
          // @ts-expect-error testing purpose
          compiler.getDiagnostics = jest.fn().mockReturnValue([])
          // Pre-seed so the only bump trigger left is the module-kind-change check.
          // @ts-expect-error testing purpose
          compiler._fileContentCache.set(targetFile, fileContent)
          // @ts-expect-error testing purpose
          compiler._fileVersionCache.set(targetFile, 1)

          return compiler
        }

        test('should bump project version when consecutive compiles produce different module kinds', () => {
          const compiler = buildCompiler()
          compiler.getCompiledOutput('const a = 1', otherFile, {
            depGraphs: new Map(),
            supportsStaticESM: false,
            watchMode: false,
          })
          // @ts-expect-error testing purpose
          expect(compiler._compilerOptions.module).toBe(ts.ModuleKind.CommonJS)
          // @ts-expect-error testing purpose
          const versionAfterFirstCompile = compiler._projectVersion

          compiler.getCompiledOutput(fileContent, targetFile, {
            depGraphs: new Map(),
            supportsStaticESM: true,
            watchMode: false,
          })
          // @ts-expect-error testing purpose
          expect(compiler._compilerOptions.module).toBe(ts.ModuleKind.ESNext)

          // @ts-expect-error testing purpose
          expect(compiler._projectVersion).toBeGreaterThan(versionAfterFirstCompile)
        })

        test('should not bump project version when consecutive compiles share the same module kind', () => {
          const compiler = buildCompiler()
          compiler.getCompiledOutput(fileContent, targetFile, {
            depGraphs: new Map(),
            supportsStaticESM: true,
            watchMode: false,
          })
          // @ts-expect-error testing purpose
          expect(compiler._compilerOptions.module).toBe(ts.ModuleKind.ESNext)
          // @ts-expect-error testing purpose
          const versionAfterFirstCompile = compiler._projectVersion

          compiler.getCompiledOutput(fileContent, targetFile, {
            depGraphs: new Map(),
            supportsStaticESM: true,
            watchMode: false,
          })
          // @ts-expect-error testing purpose
          expect(compiler._compilerOptions.module).toBe(ts.ModuleKind.ESNext)

          // @ts-expect-error testing purpose
          expect(compiler._projectVersion).toBe(versionAfterFirstCompile)
        })
      })
    })
  })

  describe('_makeTransformers', () => {
    test('should return the transformers object which contains before, after and afterDeclarations transformers', () => {
      const compiler = makeCompiler({
        tsJestConfig: {
          ...baseTsJestConfig,
          useESM: false,
          tsconfig: {
            isolatedModules: true,
          },
        },
      })
      const transformerStub = join(mockFolder, 'dummy-transformer.js')
      console.log = jest.fn()

      // @ts-expect-error testing purpose
      const transformers = compiler._makeTransformers({
        before: [
          {
            name: 'dummy-transformer',
            version: 1,
            factory: require(transformerStub).factory,
          },
        ],
        after: [
          {
            name: 'dummy-transformer',
            version: 1,
            factory: require(transformerStub).factory,
          },
        ],
        afterDeclarations: [
          {
            name: 'dummy-transformer',
            version: 1,
            factory: require(transformerStub).factory,
          },
        ],
      })

      expect(transformers.before?.length).toEqual(1)
      expect(transformers.after?.length).toEqual(1)
      expect(transformers.afterDeclarations?.length).toEqual(1)
    })
  })

  describe('_updateMemoryCache', () => {
    const fileName = join(mockFolder, 'thing.ts')
    const fileContent = 'const bar = 1'
    const compiler = makeCompiler({
      tsJestConfig: {
        ...baseTsJestConfig,
        tsconfig: {
          isolatedModules: true,
        },
      },
    })
    const fileContentCache = new Map<string, string>()
    const fileVersionCache = new Map<string, number>()

    beforeEach(() => {
      // @ts-expect-error testing purpose
      compiler._projectVersion = 1
      /**
       * This is to ensure that `compilerOptions` value and `_parsedTsConfig.fileNames` are always like
       * when compiler instance is created since here we only create compiler instance once for all the tests below.
       */
      // @ts-expect-error testing purpose.
      compiler._compilerOptions = { ...compiler._initialCompilerOptions }
      // @ts-expect-error testing purpose.
      compiler._parsedTsConfig.fileNames = []
      fileContentCache.clear()
      fileVersionCache.clear()
    })

    test('should increase project version if processing file is not in _fileContentCache', () => {
      // @ts-expect-error testing purpose
      compiler._fileContentCache = fileContentCache
      // @ts-expect-error testing purpose
      compiler._fileVersionCache = fileVersionCache

      // @ts-expect-error testing purpose
      compiler._updateMemoryCache(fileContent, fileName)

      // @ts-expect-error testing purpose
      expect(compiler._projectVersion).toEqual(2)
    })

    test('should increase project version if processing file is not in _fileVersionCache', () => {
      fileContentCache.set(fileName, fileContent)
      // @ts-expect-error testing purpose
      compiler._fileContentCache = fileContentCache
      // @ts-expect-error testing purpose
      compiler._fileVersionCache = fileVersionCache

      // @ts-expect-error testing purpose
      compiler._updateMemoryCache(fileContent, fileName)

      // @ts-expect-error testing purpose
      expect(compiler._projectVersion).toEqual(2)
    })

    test('should increase project version if module value has changed', () => {
      fileContentCache.set(fileName, fileContent)
      fileVersionCache.set(fileName, 1)
      // @ts-expect-error testing purpose
      compiler._fileContentCache = fileContentCache
      // @ts-expect-error testing purpose
      compiler._fileVersionCache = fileVersionCache

      // @ts-expect-error testing purpose
      compiler._updateMemoryCache(fileContent, fileName, false)

      // @ts-expect-error testing purpose
      expect(compiler._projectVersion).toEqual(2)
    })

    test('should increase project version if processing file version is 0', () => {
      fileContentCache.set(fileName, fileContent)
      fileVersionCache.set(fileName, 0)
      // @ts-expect-error testing purpose
      compiler._fileContentCache = fileContentCache
      // @ts-expect-error testing purpose
      compiler._fileVersionCache = fileVersionCache

      // @ts-expect-error testing purpose
      compiler._updateMemoryCache(fileContent, fileName)

      // @ts-expect-error testing purpose
      expect(compiler._projectVersion).toEqual(2)
    })

    test(
      'should increase file version in _fileVersionCache as well as ' +
        'update file content in _fileContentCache for processing file if previous ' +
        'content is not the same as new content and increase project version',
      () => {
        const newContent = 'const foo = 1'
        fileContentCache.set(fileName, fileContent)
        fileVersionCache.set(fileName, 1)
        // @ts-expect-error testing purpose
        compiler._fileContentCache = fileContentCache
        // @ts-expect-error testing purpose
        compiler._fileVersionCache = fileVersionCache

        // @ts-expect-error testing purpose
        compiler._updateMemoryCache(newContent, fileName)

        // @ts-expect-error testing purpose
        expect(compiler._fileVersionCache.get(fileName)).toEqual(2)
        // @ts-expect-error testing purpose
        expect(compiler._fileContentCache.get(fileName)).toEqual(newContent)
        // @ts-expect-error testing purpose
        expect(compiler._projectVersion).toEqual(2)
      },
    )

    test(
      'should only increase project version if the previous content is the ' +
        'same as current content and the processing file is not in the list of compiler file names',
      () => {
        fileContentCache.set(fileName, fileContent)
        fileVersionCache.set(fileName, 1)
        // @ts-expect-error testing purpose
        compiler._fileContentCache = fileContentCache
        // @ts-expect-error testing purpose
        compiler._fileVersionCache = fileVersionCache
        // @ts-expect-error testing purpose
        compiler._parsedTsConfig.fileNames = []

        // @ts-expect-error testing purpose
        compiler._updateMemoryCache(fileContent, fileName)

        // @ts-expect-error testing purpose
        expect(compiler._fileVersionCache.get(fileName)).toEqual(1)
        // @ts-expect-error testing purpose
        expect(compiler._fileContentCache.get(fileName)).toEqual(fileContent)

        // @ts-expect-error testing purpose
        expect(compiler._projectVersion).toEqual(2)
      },
    )

    test(
      'should not increase project version if the previous content is ' +
        'the same as current content and the processing file is in the list of compiler file names',
      () => {
        fileContentCache.set(fileName, fileContent)
        fileVersionCache.set(fileName, 1)
        // @ts-expect-error testing purpose
        compiler._fileContentCache = fileContentCache
        // @ts-expect-error testing purpose
        compiler._fileVersionCache = fileVersionCache
        // @ts-expect-error testing purpose
        compiler._parsedTsConfig.fileNames = [fileName]

        // @ts-expect-error testing purpose
        compiler._updateMemoryCache(fileContent, fileName)

        // @ts-expect-error testing purpose
        expect(compiler._fileVersionCache.get(fileName)).toEqual(1)
        // @ts-expect-error testing purpose
        expect(compiler._fileContentCache.get(fileName)).toEqual(fileContent)

        // @ts-expect-error testing purpose
        expect(compiler._projectVersion).toEqual(1)
      },
    )
  })

  describe('compiled test files', () => {
    const projectDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ts-jest-test-files-')))
    const moduleFile = join(projectDir, 'released.ts')
    const testFile1 = join(projectDir, 'released-1.spec.ts')
    const testFile2 = join(projectDir, 'released-2.spec.ts')
    const testFile3 = join(projectDir, 'released-3.spec.ts')
    const jsTestFile = join(projectDir, 'released-js.spec.js')
    const compileOptions = { depGraphs: new Map<string, DepGraphInfo>(), supportsStaticESM: false, watchMode: false }

    afterAll(() => {
      rmSync(projectDir, { recursive: true, force: true })
    })

    const setup = (files: Record<string, string>, tsconfig: TsConfigJson.CompilerOptions = {}) => {
      Object.entries(files).forEach(([fileName, content]) => writeFileSync(fileName, content))
      const jestCacheFS = new Map(Object.entries(files))
      const compiler = makeCompiler(
        { tsJestConfig: { tsconfig: { module: 'CommonJS', types: [], lib: ['ES2015'], ...tsconfig } } },
        jestCacheFS,
      )
      // like a tsconfig which includes the test files
      // @ts-expect-error testing purpose
      compiler._parsedTsConfig.fileNames = Object.keys(files)

      return {
        compile: (fileName: string, content = files[fileName]) => {
          jestCacheFS.set(fileName, content)

          return compiler.getCompiledOutput(content, fileName, compileOptions)
        },
        filesInProgram: () => {
          // @ts-expect-error testing purpose
          const program = compiler._languageService?.getProgram()

          return Object.keys(files).filter((fileName) => !!program?.getSourceFile(fileName))
        },
      }
    }

    test('should not stay in the program after another test file is compiled', () => {
      const { compile, filesInProgram } = setup({
        [moduleFile]: 'export const foo = 1',
        [testFile1]: `import { foo } from './released'; export const a: number = foo`,
        [testFile2]: `export const b = 1`,
      })

      compile(testFile1)
      compile(moduleFile)

      expect(filesInProgram()).toEqual([moduleFile, testFile1])

      compile(testFile2)

      expect(filesInProgram()).toEqual([moduleFile, testFile2])
    })

    test('should be type checked again when compiled again', () => {
      const { compile, filesInProgram } = setup({
        [testFile1]: 'export const a: number = 1',
        [testFile2]: 'export const b: number = 1',
      })
      const firstOutput = compile(testFile1).code
      compile(testFile2)

      expect(compile(testFile1).code).toEqual(firstOutput)
      expect(filesInProgram()).toEqual([testFile1])

      compile(testFile2)

      expect(() => compile(testFile1, `export const a: number = 'a'`)).toThrow('TS2322')
    })

    test('should be loaded again when another file imports it', () => {
      const { compile, filesInProgram } = setup({
        [testFile1]: 'export const a = 1',
        [testFile2]: 'export const b = 1',
        [moduleFile]: `import { a } from './released-1.spec'; export const foo: string = a`,
      })
      compile(testFile1)
      compile(testFile2)

      expect(() => compile(moduleFile)).toThrow('TS2322')
      expect(filesInProgram()).toEqual([testFile1, testFile2, moduleFile])
    })

    test('should stay in the program when it was imported before its first compile', () => {
      const { compile, filesInProgram } = setup({
        [testFile1]: 'export interface Opts { a: number }; export const a = 1',
        [testFile2]: `export {}; declare module './released-1.spec' { interface Opts { b: number } }`,
        [testFile3]: `import { a, Opts } from './released-1.spec'; export const c: Opts = { a }`,
      })

      compile(testFile3)
      compile(testFile1)

      expect(() => compile(testFile2)).not.toThrow()
      expect(filesInProgram()).toEqual([testFile1, testFile2])
    })

    test('should stay in the program when it is imported after it was released', () => {
      const { compile, filesInProgram } = setup({
        [testFile1]: 'export const a = 1',
        [testFile2]: 'export const b = 1',
        [testFile3]: `import { a } from './released-1.spec'; export const c: number = a`,
      })

      compile(testFile1)
      compile(testFile2)

      expect(filesInProgram()).toEqual([testFile2])

      compile(testFile3)
      compile(testFile2)

      expect(filesInProgram()).toEqual([testFile1, testFile2])
    })

    test('should stay in the program when it is a JavaScript module which assigns globals', () => {
      const { compile, filesInProgram } = setup(
        {
          [jsTestFile]: 'export {}; global.MyNs = {}; MyNs.foo = function () { return 1 }',
          [testFile1]: 'export const a: number = MyNs.foo()',
        },
        { allowJs: true, outDir: join(projectDir, 'out') },
      )

      compile(jsTestFile)

      expect(() => compile(testFile1)).not.toThrow()
      expect(filesInProgram()).toEqual([jsTestFile, testFile1])
    })

    test.each([
      ['is not a module', 'interface Shared { foo: string }'],
      ['has a global augmentation', 'export {}; declare global { interface Shared { foo: string } }'],
      [
        'has a module augmentation',
        `import './released'; declare module './released' { interface Local { foo: string } }`,
      ],
    ])('should stay in the program when it %s', (_, content) => {
      const { compile, filesInProgram } = setup({
        [moduleFile]: 'export interface Local { bar: string }',
        [testFile1]: content,
        [testFile2]: 'export const b = 1',
      })

      compile(testFile1)
      compile(testFile2)

      expect(filesInProgram()).toEqual(expect.arrayContaining([testFile1, testFile2]))
    })
  })

  describe('declaration files shared between compilers', () => {
    const projectDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ts-jest-shared-files-')))
    const libFile = join(ts.getDefaultLibFilePath({}), '..', 'lib.es5.d.ts')
    const declarationFile = join(projectDir, 'types.d.ts')
    const sourceFile = join(projectDir, 'source.ts')
    const usageFile = join(projectDir, 'usage.ts')
    const files = {
      [declarationFile]: 'export type Foo = number',
      [sourceFile]: 'export class Service { private foo = 1 }',
      [usageFile]: `import type { Foo } from './types'; import { Service } from './source';
        export const foo: Foo = 1; export const bar = new Service()['foo']`,
    }
    const compileOptions = { depGraphs: new Map<string, DepGraphInfo>(), supportsStaticESM: false, watchMode: false }

    afterAll(() => {
      rmSync(projectDir, { recursive: true, force: true })
    })

    const setup = ({
      overrides = {},
      tsconfig = {},
      tsModule = ts,
    }: {
      overrides?: Record<string, string>
      tsconfig?: TsConfigJson.CompilerOptions
      tsModule?: typeof ts
    } = {}) => {
      const projectFiles: Record<string, string> = { ...files, ...overrides }
      Object.entries(projectFiles).forEach(([fileName, content]) => writeFileSync(fileName, content))
      const compiler = new TsCompiler(
        createConfigSet({
          tsJestConfig: { tsconfig: { module: 'CommonJS', types: [], lib: ['ES2015'], ...tsconfig } },
          compilerModule: tsModule,
        }),
        new Map(Object.entries(projectFiles)),
      )

      return {
        compile: (fileName: string, content = projectFiles[fileName]) =>
          compiler.getCompiledOutput(content, fileName, compileOptions),
        getSourceFile: (fileName: string) => {
          // @ts-expect-error testing purpose
          const file = compiler._languageService?.getProgram()?.getSourceFile(fileName)
          if (!file) throw new Error(`${fileName} is not in the program`)

          return file
        },
      }
    }

    test('should be parsed once, unlike source files', () => {
      const project1 = setup()
      const project2 = setup({ tsconfig: { strict: false, alwaysStrict: true, outDir: join(projectDir, 'out') } })

      project1.compile(usageFile)
      project2.compile(usageFile)

      expect(project2.getSourceFile(libFile) === project1.getSourceFile(libFile)).toBe(true)
      expect(project2.getSourceFile(declarationFile) === project1.getSourceFile(declarationFile)).toBe(true)
      expect(project2.getSourceFile(sourceFile) === project1.getSourceFile(sourceFile)).toBe(false)
    })

    test('should be parsed for each compiler with TypeScript < 5.3', () => {
      const tsModule = { ...ts, version: '5.2.2' } as unknown as typeof ts
      const project1 = setup({ tsModule })
      const project2 = setup({ tsModule })

      project1.compile(usageFile)
      project2.compile(usageFile)

      expect(project2.getSourceFile(libFile) === project1.getSourceFile(libFile)).toBe(false)
    })

    test('should not hide errors of source files which are used in another project', () => {
      const project1 = setup({ tsconfig: { noUnusedLocals: true } })
      const project2 = setup({ tsconfig: { noUnusedLocals: true } })

      expect(() => project1.compile(usageFile)).not.toThrow()
      expect(() => project2.compile(sourceFile)).toThrow('TS6133')
    })

    test('should use the content each compiler has', () => {
      const project1 = setup()
      const project2 = setup({ overrides: { [declarationFile]: 'export type Foo = string' } })

      expect(() => project1.compile(usageFile)).not.toThrow()
      expect(() => project2.compile(usageFile)).toThrow('TS2322')
      expect(() => project1.compile(usageFile, `${files[usageFile]};`)).not.toThrow()
      expect(project1.getSourceFile(declarationFile).text).toBe(files[declarationFile])
    })
  })

  describe('getDiagnostics', () => {
    const fileName = join(mockFolder, 'thing.ts')
    const fileName1 = join(mockFolder, 'thing1.ts')
    const fileContent = 'const bar = 1'
    const jsOutput = 'var bar = 1'
    const sourceMap = '{}'

    test('rechecks reportable importers in watch mode and preserves diagnostic order', () => {
      const ignoredImporter = join(mockFolder, 'ignored.ts')
      const unrelatedFile = join(mockFolder, 'unrelated.ts')
      const runtimeCache = new Map([[fileName1, 'export const value = 1']])
      const compiler = makeCompiler({ tsJestConfig: { tsconfig: { module: 'CommonJS' } } }, runtimeCache)
      const diagnostic = (code: number): ts.Diagnostic => ({
        category: ts.DiagnosticCategory.Error,
        code,
        messageText: `Diagnostic ${code}`,
        file: undefined,
        start: undefined,
        length: undefined,
      })
      const originalDiagnostic = diagnostic(2322)
      const importerSemanticDiagnostic = diagnostic(2339)
      const importerSyntacticDiagnostic: ts.DiagnosticWithLocation = {
        ...diagnostic(1005),
        file: ts.createSourceFile(fileName1, 'export const value = 1', ts.ScriptTarget.ESNext),
        start: 0,
        length: 1,
      }
      const getSemanticDiagnostics = jest
        .fn<ts.LanguageService['getSemanticDiagnostics']>()
        .mockImplementation((file) => (file === fileName ? [originalDiagnostic] : [importerSemanticDiagnostic]))
      const getSyntacticDiagnostics = jest
        .fn<ts.LanguageService['getSyntacticDiagnostics']>()
        .mockImplementation((file) => (file === fileName ? [] : [importerSyntacticDiagnostic]))
      // @ts-expect-error testing purpose: replace language service diagnostics with deterministic results
      compiler._languageService.getSemanticDiagnostics = getSemanticDiagnostics
      // @ts-expect-error testing purpose: replace language service diagnostics with deterministic results
      compiler._languageService.getSyntacticDiagnostics = getSyntacticDiagnostics
      // @ts-expect-error testing purpose: isolate emit from the diagnostic checks
      compiler._languageService.getEmitOutput = jest.fn().mockReturnValue({
        emitSkipped: false,
        outputFiles: [{ text: sourceMap }, { text: jsOutput }],
      })
      compiler.configSet.raiseDiagnostics = jest.fn()
      compiler.configSet.shouldReportDiagnostics = jest
        .fn<typeof compiler.configSet.shouldReportDiagnostics>()
        .mockImplementation((file) => file !== ignoredImporter)
      const depGraphs = new Map<string, DepGraphInfo>([
        [fileName1, { fileContent: 'export const value = 1', resolvedModuleNames: [fileName] }],
        [ignoredImporter, { fileContent: '', resolvedModuleNames: [fileName] }],
        [unrelatedFile, { fileContent: '', resolvedModuleNames: [join(mockFolder, 'other.ts')] }],
      ])

      compiler.getCompiledOutput(fileContent, fileName, {
        depGraphs,
        supportsStaticESM: false,
        watchMode: true,
      })

      expect(getSemanticDiagnostics.mock.calls).toEqual([[fileName], [fileName1]])
      expect(getSyntacticDiagnostics.mock.calls).toEqual([[fileName], [fileName1]])
      expect(compiler.configSet.raiseDiagnostics).toHaveBeenCalledTimes(2)
      expect(compiler.configSet.raiseDiagnostics).toHaveBeenNthCalledWith(
        1,
        [originalDiagnostic],
        fileName,
        expect.anything(),
      )
      expect(compiler.configSet.raiseDiagnostics).toHaveBeenNthCalledWith(
        2,
        [importerSemanticDiagnostic, importerSyntacticDiagnostic],
        fileName,
        expect.anything(),
      )
    })

    test.each([true, false])(
      'should/should not report diagnostics if shouldReportDiagnostics is %p in non-watch mode',
      (shouldReport) => {
        const compiler = makeCompiler({
          tsJestConfig: {
            tsconfig: { module: 'CommonJS' },
          },
        })
        compiler.configSet.raiseDiagnostics = jest.fn()
        compiler.configSet.shouldReportDiagnostics = jest
          .fn<typeof compiler.configSet.shouldReportDiagnostics>()
          .mockReturnValue(shouldReport)
        // @ts-expect-error testing purpose
        compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
          outputFiles: [{ text: sourceMap }, { text: jsOutput }],
          emitSkipped: false,
        } as ts.EmitOutput)
        const diagnostics = [
          {
            category: ts.DiagnosticCategory.Error,
            code: 123,
            messageText: 'An error occurs',
            file: undefined,
            start: 0,
            length: 1,
          },
          {
            category: ts.DiagnosticCategory.Error,
            code: 456,
            messageText: 'An error occurs',
            file: undefined,
            start: 0,
            length: 1,
          },
        ]
        // @ts-expect-error testing purpose
        compiler._languageService?.getSemanticDiagnostics = jest.fn().mockReturnValueOnce([diagnostics[0]])
        // @ts-expect-error testing purpose
        compiler._languageService?.getSyntacticDiagnostics = jest.fn().mockReturnValueOnce([diagnostics[1]])
        compiler.getCompiledOutput(fileContent, fileName, {
          depGraphs: new Map(),
          supportsStaticESM: false,
          watchMode: false,
        })

        if (shouldReport) {
          // @ts-expect-error testing purpose
          expect(compiler._languageService?.getSemanticDiagnostics).toHaveBeenCalledWith(fileName)
          // @ts-expect-error testing purpose
          expect(compiler._languageService?.getSyntacticDiagnostics).toHaveBeenCalledWith(fileName)
          expect(compiler.configSet.raiseDiagnostics).toHaveBeenCalledWith(
            diagnostics,
            fileName,
            // @ts-expect-error testing purpose
            compiler._logger,
          )
        } else {
          // @ts-expect-error testing purpose
          expect(compiler._languageService?.getSemanticDiagnostics).not.toHaveBeenCalled()
          // @ts-expect-error testing purpose
          expect(compiler._languageService?.getSyntacticDiagnostics).not.toHaveBeenCalled()
          expect(compiler.configSet.raiseDiagnostics).not.toHaveBeenCalled()
        }
      },
    )

    test(
      'should/should not report diagnostics in watch mode when shouldReportDiagnostics is %p ' +
        'and processing file is used by other files',
      () => {
        const compiler = makeCompiler({
          tsJestConfig: {
            tsconfig: { module: 'CommonJS' },
            useESM: false,
          },
        })
        const depGraphs = new Map<string, DepGraphInfo>()
        depGraphs.set(fileName1, {
          fileContent,
          resolvedModuleNames: [fileName],
        })
        const diagnostics = [
          {
            category: ts.DiagnosticCategory.Error,
            code: 123,
            messageText: 'An error occurs',
            file: undefined,
            start: 0,
            length: 1,
          },
          {
            category: ts.DiagnosticCategory.Error,
            code: 456,
            messageText: 'An error occurs',
            file: undefined,
            start: 0,
            length: 1,
          },
        ]
        compiler.configSet.raiseDiagnostics = jest.fn()
        compiler.configSet.shouldReportDiagnostics = jest
          .fn<typeof compiler.configSet.shouldReportDiagnostics>()
          .mockReturnValue(false)
        // @ts-expect-error testing purpose
        compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
          outputFiles: [{ text: sourceMap }, { text: jsOutput }],
          emitSkipped: false,
        } as ts.EmitOutput)
        // @ts-expect-error testing purpose
        compiler._getFileContentFromCache = jest.fn()
        // @ts-expect-error testing purpose
        compiler._languageService?.getSemanticDiagnostics = jest.fn().mockImplementation((fileToGet) => {
          return fileToGet === fileName ? [] : [diagnostics[0]]
        })
        // @ts-expect-error testing purpose
        compiler._languageService?.getSyntacticDiagnostics = jest.fn().mockImplementation((fileToGet) => {
          return fileToGet === fileName ? [] : [diagnostics[1]]
        })

        compiler.getCompiledOutput(fileContent, fileName, {
          depGraphs,
          supportsStaticESM: false,
          watchMode: true,
        })

        // @ts-expect-error testing purpose
        expect(compiler._languageService?.getSemanticDiagnostics).not.toHaveBeenCalled()
        // @ts-expect-error testing purpose
        expect(compiler._languageService?.getSyntacticDiagnostics).not.toHaveBeenCalled()
        expect(compiler.configSet.raiseDiagnostics).not.toHaveBeenCalled()
      },
    )

    test('should not report diagnostics in watch mode when processing file is not used by other files', () => {
      const compiler = makeCompiler({
        tsJestConfig: {
          tsconfig: {
            module: 'CommonJS',
          },
        },
      })
      const depGraphs = new Map<string, DepGraphInfo>()
      depGraphs.set(fileName1, {
        fileContent,
        resolvedModuleNames: ['bar.ts'],
      })
      compiler.configSet.raiseDiagnostics = jest.fn()
      compiler.configSet.shouldReportDiagnostics = jest
        .fn<typeof compiler.configSet.shouldReportDiagnostics>()
        .mockReturnValue(false)
      // @ts-expect-error testing purpose
      compiler._languageService.getEmitOutput = jest.fn().mockReturnValueOnce({
        outputFiles: [{ text: sourceMap }, { text: jsOutput }],
        emitSkipped: false,
      } as ts.EmitOutput)
      // @ts-expect-error testing purpose
      compiler._getFileContentFromCache = jest.fn()
      // @ts-expect-error testing purpose
      compiler._languageService?.getSemanticDiagnostics = jest.fn().mockReturnValueOnce([])
      // @ts-expect-error testing purpose
      compiler._languageService?.getSyntacticDiagnostics = jest.fn().mockReturnValueOnce([])

      compiler.getCompiledOutput(fileContent, fileName, {
        depGraphs,
        supportsStaticESM: false,
        watchMode: true,
      })

      // @ts-expect-error testing purpose
      expect(compiler._languageService?.getSemanticDiagnostics).not.toHaveBeenCalled()
      // @ts-expect-error testing purpose
      expect(compiler._languageService?.getSyntacticDiagnostics).not.toHaveBeenCalled()
      expect(compiler.configSet.raiseDiagnostics).not.toHaveBeenCalled()
    })

    it.each(['NodeNext', 'Node16', 'Node18'] as TsConfigJson.CompilerOptions['module'][])(
      'should not fail test when getting diagnostics about using modern Node module %s',
      (moduleValue) => {
        const compiler = makeCompiler({
          tsJestConfig: {
            tsconfig: {
              module: moduleValue as TsConfigJson.CompilerOptions['module'],
            },
          },
        })
        const depGraphs = new Map<string, DepGraphInfo>()
        depGraphs.set(fileName1, {
          fileContent,
          resolvedModuleNames: ['bar.ts'],
        })
        jest.spyOn(compiler.configSet, 'raiseDiagnostics')

        expect(() =>
          compiler.getCompiledOutput(fileContent, fileName, {
            depGraphs,
            supportsStaticESM: false,
            watchMode: true,
          }),
        ).not.toThrow()
      },
    )
  })
})
