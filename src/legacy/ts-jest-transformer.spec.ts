import fs from 'fs'
import path from 'path'

import { LogLevels } from 'bs-logger'
import { removeSync } from 'fs-extra'

import { dedent, omitLeadingWhitespace } from '../__helpers__/dedent-string'
import { logTargetMock } from '../__helpers__/mocks'
import type { TsJestTransformOptions } from '../types'
import { importer } from '../utils/importer'

import { TsJestCompiler } from './compiler'
import { TsJestTransformer } from './ts-jest-transformer'

const SOURCE_MAPPING_PREFIX = 'sourceMappingURL='

const logTarget = logTargetMock()
const cacheDir = path.join(process.cwd(), 'tmp')
const baseTransformOptions: TsJestTransformOptions = {
  config: {
    testMatch: [],
    testRegex: [],
    extensionsToTreatAsEsm: [],
  },
  cacheFS: new Map(),
} as any // eslint-disable-line @typescript-eslint/no-explicit-any

const stringifyContentPathRegexCases = [
  { name: 'sources', first: /\.html$/, second: /\.txt$/, filePath: 'template.txt' },
  { name: 'flags', first: /\.html$/, second: /\.html$/i, filePath: 'template.HTML' },
  { name: 'string and RegExp values', first: '/\\.html$/', second: /\.html$/, filePath: 'template.html' },
]

beforeEach(() => {
  logTarget.clear()
})

describe('TsJestTransformer', () => {
  describe('_configsFor', () => {
    const obj1 = {
      config: { cwd: process.cwd(), extensionsToTreatAsEsm: [], globals: {}, testMatch: [], testRegex: [] },
      cacheFS: new Map(),
    }

    test('should cache necessary things', () => {
      // @ts-expect-error testing purpose
      new TsJestTransformer()._configsFor(obj1)

      // @ts-expect-error testing purpose
      expect(Object.keys(TsJestTransformer._cachedConfigSets[0])).toMatchInlineSnapshot(`
        [
          "jestConfig",
          "transformerOptions",
          "configSet",
          "transformerCfgStr",
          "compiler",
          "depGraphs",
          "watchMode",
          "optionsValidated",
        ]
      `)
    })

    test(
      'should return the same config set for same values with different jest config objects' +
        ' but their serialized versions are the same',
      () => {
        const obj2 = { ...obj1, config: { ...obj1.config, globals: Object.create(null) } }
        // @ts-expect-error testing purpose
        const cs1 = new TsJestTransformer()._configsFor(obj1)
        // @ts-expect-error testing purpose
        const cs2 = new TsJestTransformer()._configsFor(obj2)

        expect(cs2).toBe(cs1)
      },
    )

    test('should return the same config set for same values with jest config objects', () => {
      const obj2 = { ...obj1 }
      // @ts-expect-error testing purpose
      const cs1 = new TsJestTransformer()._configsFor(obj1)
      // @ts-expect-error testing purpose
      const cs2 = new TsJestTransformer()._configsFor(obj2)

      expect(cs2).toBe(cs1)
    })
    test('should separate config sets for different transformer tuple options', () => {
      // @ts-expect-error testing purpose
      TsJestTransformer._cachedConfigSets = []
      const isolated = new TsJestTransformer({ tsconfig: { isolatedModules: true } })
      const typeChecked = new TsJestTransformer({ tsconfig: { isolatedModules: false } })
      // @ts-expect-error testing purpose
      const isolatedConfigSet = isolated._configsFor(baseTransformOptions)
      // @ts-expect-error testing purpose
      const typeCheckedConfigSet = typeChecked._configsFor({
        ...baseTransformOptions,
        config: { ...baseTransformOptions.config },
      })

      expect(typeCheckedConfigSet).not.toBe(isolatedConfigSet)
      expect(isolatedConfigSet.isolatedModules).toBe(true)
      expect(typeCheckedConfigSet.isolatedModules).toBe(false)
    })

    test('should inherit globals options while preserving tuple overrides and input config', () => {
      // @ts-expect-error testing purpose
      TsJestTransformer._cachedConfigSets = []
      const globalsRegex = /\.txt$/
      const transformOptions = {
        ...baseTransformOptions,
        config: {
          ...baseTransformOptions.config,
          globals: {
            unrelated: 'retained',
            'ts-jest': {
              tsconfig: { isolatedModules: true, allowJs: true },
              stringifyContentPathRegex: globalsRegex,
            },
          },
        },
      }
      const transformer = new TsJestTransformer({ stringifyContentPathRegex: /\.html$/i })
      // @ts-expect-error testing purpose
      const configSet = transformer._configsFor(transformOptions)

      expect(configSet.parsedTsConfig.options).toMatchObject({ isolatedModules: true, allowJs: true })
      expect(configSet.shouldStringifyContent('template.HTML')).toBe(true)
      expect(configSet.shouldStringifyContent('template.txt')).toBe(false)
      expect(transformOptions.config.globals).toEqual({
        unrelated: 'retained',
        'ts-jest': {
          tsconfig: { isolatedModules: true, allowJs: true },
          stringifyContentPathRegex: globalsRegex,
        },
      })
      expect(logTarget.filteredLines(LogLevels.warn)).toHaveLength(1)
    })

    describe.each([
      { name: 'same', transformOptions: baseTransformOptions },
      {
        name: 'equivalent',
        transformOptions: { ...baseTransformOptions, config: { ...baseTransformOptions.config } },
      },
    ])('RegExp tuple options with $name Jest config objects', ({ transformOptions }) => {
      beforeEach(() => {
        // @ts-expect-error testing purpose
        TsJestTransformer._cachedConfigSets = []
      })

      test.each(stringifyContentPathRegexCases)(
        'should separate config sets for different $name',
        ({ first, second, filePath }) => {
          const firstTransformer = new TsJestTransformer({
            tsconfig: { isolatedModules: true },
            stringifyContentPathRegex: first,
          })
          const secondTransformer = new TsJestTransformer({
            tsconfig: { isolatedModules: true },
            stringifyContentPathRegex: second,
          })
          // @ts-expect-error testing purpose
          const firstConfigSet = firstTransformer._configsFor(baseTransformOptions)
          // @ts-expect-error testing purpose
          const secondConfigSet = secondTransformer._configsFor(transformOptions)

          expect(secondConfigSet).not.toBe(firstConfigSet)
          expect(firstConfigSet.shouldStringifyContent(filePath)).toBe(false)
          expect(secondTransformer.process('content', filePath, transformOptions).code).toBe('module.exports="content"')
        },
      )

      test('should reuse config sets for equivalent RegExp values', () => {
        const firstTransformer = new TsJestTransformer({
          tsconfig: { isolatedModules: true },
          stringifyContentPathRegex: /\.html$/i,
        })
        const secondTransformer = new TsJestTransformer({
          tsconfig: { isolatedModules: true },
          stringifyContentPathRegex: /\.html$/i,
        })
        // @ts-expect-error testing purpose
        const firstConfigSet = firstTransformer._configsFor(baseTransformOptions)
        // @ts-expect-error testing purpose
        const secondConfigSet = secondTransformer._configsFor(transformOptions)

        expect(secondConfigSet).toBe(firstConfigSet)
      })
    })

    describe('options validation', () => {
      let consoleWarnSpy: jest.SpyInstance

      beforeEach(() => {
        consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
        // @ts-expect-error testing purpose
        TsJestTransformer._cachedConfigSets = []
      })

      afterEach(() => {
        consoleWarnSpy.mockRestore()
      })

      test('should warn on unknown transformer tuple options', () => {
        const transformer = new TsJestTransformer({
          tsconfig: false,
          astTransformer: ['dummy-transformer'],
        })
        // @ts-expect-error testing purpose
        transformer._configsFor(baseTransformOptions)

        expect(consoleWarnSpy).toHaveBeenCalledTimes(1)
        expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('astTransformer'))
      })

      test('should not warn on deprecated backported options as unknown options', () => {
        const transformer = new TsJestTransformer({
          tsConfig: false,
        })
        // @ts-expect-error testing purpose
        transformer._configsFor(baseTransformOptions)

        const warnings = logTarget.filteredLines(LogLevels.warn)
        expect(warnings.some((line) => line.includes('tsConfig') && line.includes('deprecated'))).toBe(true)
        expect(consoleWarnSpy).not.toHaveBeenCalled()
      })

      test('should not warn on custom options forwarded by a TsJestTransformer subclass', () => {
        class CustomTransformer extends TsJestTransformer {
          readonly customFlag: boolean

          constructor(options?: Record<string, unknown>) {
            super(options)
            this.customFlag = Boolean(options?.customFlag)
          }
        }

        const customTransformer = new CustomTransformer({
          tsconfig: false,
          customFlag: true,
        })
        // @ts-expect-error testing purpose
        customTransformer._configsFor(baseTransformOptions)

        expect(customTransformer.customFlag).toBe(true)
        expect(consoleWarnSpy).not.toHaveBeenCalled()
      })

      test('should validate options once when a subclass created the cached config set first', () => {
        class CustomTransformer extends TsJestTransformer {}
        const transformerOptions = {
          tsconfig: false,
          astTransformer: ['dummy-transformer'],
        }

        // @ts-expect-error testing purpose
        new CustomTransformer(transformerOptions)._configsFor(baseTransformOptions)

        expect(consoleWarnSpy).not.toHaveBeenCalled()

        // @ts-expect-error testing purpose
        new TsJestTransformer(transformerOptions)._configsFor(baseTransformOptions)
        // @ts-expect-error testing purpose
        new TsJestTransformer(transformerOptions)._configsFor(baseTransformOptions)

        // @ts-expect-error testing purpose
        expect(TsJestTransformer._cachedConfigSets).toHaveLength(1)
        expect(consoleWarnSpy).toHaveBeenCalledTimes(1)
        expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('astTransformer'))
      })
    })
  })

  describe('getCacheKey', () => {
    let tr: TsJestTransformer
    const input = {
      fileContent: 'export default "foo"',
      fileName: 'foo.ts',
      transformOptions: {
        configString: '{"foo": "bar"}',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: { foo: 'bar', testMatch: [], testRegex: [], extensionsToTreatAsEsm: [] } as any,
        instrument: false,
        rootDir: '/foo',
        cacheFS: new Map(),
      },
    } as any // eslint-disable-line @typescript-eslint/no-explicit-any
    const transformOptionsWithCache = {
      ...input.transformOptions,
      config: {
        ...input.transformOptions.config,
        cache: true,
        cacheDirectory: cacheDir,
      },
    }

    beforeEach(() => {
      // @ts-expect-error testing purpose
      TsJestTransformer._cachedConfigSets = []
      tr = new TsJestTransformer()
    })

    afterEach(() => {
      removeSync(cacheDir)
      jest.restoreAllMocks()
    })

    test('should be different for each argument value', () => {
      const keys = [
        tr.getCacheKey(input.fileContent, input.fileName, input.transformOptions),
        tr.getCacheKey(input.fileContent, 'bar.ts', input.transformOptions),
        tr.getCacheKey(input.fileContent, input.fileName, {
          ...input.transformOptions,
          config: { ...input.transformOptions.config, instrument: true },
        }),
        tr.getCacheKey(input.fileContent, input.fileName, {
          ...input.transformOptions,
          supportsStaticESM: true,
        }),
        tr.getCacheKey(input.fileContent, input.fileName, {
          ...input.transformOptions,
          config: { ...input.transformOptions.config, rootDir: '/bar' },
        }),
      ]

      // each key should have correct length
      for (const key of keys) {
        expect(key).toHaveLength(40)
      }
      // unique array should have same length
      expect(keys.filter((k, i, all) => all.indexOf(k) === i)).toHaveLength(keys.length)
    })

    test('should be the same with the same file content', () => {
      jest.spyOn(TsJestCompiler.prototype, 'getResolvedModules').mockReturnValueOnce([])

      const cacheKey1 = tr.getCacheKey(input.fileContent, input.fileName, transformOptionsWithCache)
      const cacheKey2 = tr.getCacheKey(input.fileContent, input.fileName, transformOptionsWithCache)

      expect(cacheKey1).toEqual(cacheKey2)
      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenCalledTimes(1)
      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenCalledWith(
        input.fileContent,
        input.fileName,
        new Map(),
      )
    })

    test.each(stringifyContentPathRegexCases)(
      'should be different for RegExp tuple options with different $name',
      ({ first, second }) => {
        const firstTransformer = new TsJestTransformer({
          tsconfig: { isolatedModules: true },
          stringifyContentPathRegex: first,
        })
        const firstKey = firstTransformer.getCacheKey(input.fileContent, input.fileName, input.transformOptions)
        // Rebuild the config set to verify the output fingerprint independently of config-set reuse.
        // @ts-expect-error testing purpose
        TsJestTransformer._cachedConfigSets = []
        const secondTransformer = new TsJestTransformer({
          tsconfig: { isolatedModules: true },
          stringifyContentPathRegex: second,
        })
        const secondKey = secondTransformer.getCacheKey(input.fileContent, input.fileName, input.transformOptions)

        expect(secondKey).not.toBe(firstKey)
      },
    )

    test('should be the same for equivalent RegExp tuple options', () => {
      const firstTransformer = new TsJestTransformer({
        tsconfig: { isolatedModules: true },
        stringifyContentPathRegex: /\.html$/i,
      })
      const firstKey = firstTransformer.getCacheKey(input.fileContent, input.fileName, input.transformOptions)
      // @ts-expect-error testing purpose
      TsJestTransformer._cachedConfigSets = []
      const secondTransformer = new TsJestTransformer({
        tsconfig: { isolatedModules: true },
        stringifyContentPathRegex: /\.html$/i,
      })
      const secondKey = secondTransformer.getCacheKey(input.fileContent, input.fileName, input.transformOptions)

      expect(secondKey).toBe(firstKey)
    })

    test('should be different between isolatedModules true and isolatedModules false', () => {
      jest.spyOn(TsJestCompiler.prototype, 'getResolvedModules').mockReturnValueOnce([])

      const cacheKey1 = tr.getCacheKey(input.fileContent, input.fileName, {
        ...input.transformOptions,
        config: {
          ...input.transformOptions.config,
          globals: { 'ts-jest': { isolatedModules: true } },
        },
      })

      jest.spyOn(TsJestCompiler.prototype, 'getResolvedModules').mockReturnValueOnce([])
      const tr1 = new TsJestTransformer()
      const cacheKey2 = tr1.getCacheKey(input.fileContent, input.fileName, transformOptionsWithCache)

      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenCalledTimes(1)
      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenCalledWith(
        input.fileContent,
        input.fileName,
        new Map(),
      )
      expect(cacheKey1).not.toEqual(cacheKey2)
    })

    test('should be different between supportsStaticESM true and supportsStaticESM false', () => {
      jest.spyOn(TsJestCompiler.prototype, 'getResolvedModules').mockReturnValueOnce([])

      const cacheKey1 = tr.getCacheKey(input.fileContent, input.fileName, {
        ...transformOptionsWithCache,
        supportsStaticESM: true,
      })

      jest.spyOn(TsJestCompiler.prototype, 'getResolvedModules').mockReturnValueOnce([])
      const tr1 = new TsJestTransformer()
      const cacheKey2 = tr1.getCacheKey(input.fileContent, input.fileName, transformOptionsWithCache)

      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenCalledTimes(1)
      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenCalledWith(
        input.fileContent,
        input.fileName,
        new Map(),
      )
      expect(cacheKey1).not.toEqual(cacheKey2)
    })

    test('should be different with different file content for the same file', () => {
      jest.spyOn(TsJestCompiler.prototype, 'getResolvedModules').mockReturnValueOnce([])

      const cacheKey1 = tr.getCacheKey(input.fileContent, input.fileName, transformOptionsWithCache)

      jest.spyOn(TsJestCompiler.prototype, 'getResolvedModules').mockReturnValueOnce([])
      const newFileContent = 'const foo = 1'
      const cacheKey2 = tr.getCacheKey(newFileContent, input.fileName, transformOptionsWithCache)

      expect(cacheKey1).not.toEqual(cacheKey2)
      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenCalledTimes(2)
      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenNthCalledWith(
        1,
        input.fileContent,
        input.fileName,
        new Map(),
      )
      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenNthCalledWith(
        2,
        newFileContent,
        input.fileName,
        new Map(),
      )
    })

    test('should be different with non existed imported modules', () => {
      jest
        .spyOn(TsJestCompiler.prototype, 'getResolvedModules')
        .mockReturnValueOnce([path.join(process.cwd(), 'src', '__mocks__', 'thing.ts')])

      const cacheKey1 = tr.getCacheKey(input.fileContent, input.fileName, transformOptionsWithCache)

      jest.spyOn(fs, 'existsSync').mockReturnValueOnce(false)
      const cacheKey2 = tr.getCacheKey(input.fileContent, input.fileName, transformOptionsWithCache)

      expect(cacheKey1).not.toEqual(cacheKey2)
      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenCalledTimes(1)
      expect(TsJestCompiler.prototype.getResolvedModules).toHaveBeenCalledWith(
        input.fileContent,
        input.fileName,
        new Map(),
      )
    })
  })

  describe('getCacheKeyAsync', () => {
    test('should call `getCacheKey` method', async () => {
      const sourceText = 'const foo = 1'
      const sourcePath = 'foo.ts'
      const tr = new TsJestTransformer()
      tr.getCacheKey = jest.fn()

      await tr.getCacheKeyAsync(sourceText, sourcePath, baseTransformOptions)

      expect(tr.getCacheKey).toHaveBeenCalledWith(sourceText, sourcePath, baseTransformOptions)
    })
  })

  describe('process', () => {
    let tr!: TsJestTransformer

    beforeEach(() => {
      tr = new TsJestTransformer({})
      jest.spyOn(TsJestCompiler.prototype, 'getResolvedModules').mockReturnValueOnce([])
    })

    test('should process input as stringified content with content matching stringifyContentPathRegex option', () => {
      const filePath = 'foo.html'
      const fileContent = '<h1>Hello World</h1>'
      const transformOptions = {
        ...baseTransformOptions,
        config: {
          ...baseTransformOptions.config,
          globals: {
            'ts-jest': {
              stringifyContentPathRegex: '\\.html$',
            },
          },
        },
      }
      tr.getCacheKey(fileContent, filePath, transformOptions)

      const result = tr.process(fileContent, filePath, transformOptions)

      expect(result).toMatchInlineSnapshot(`
        {
          "code": "module.exports="<h1>Hello World</h1>"",
        }
      `)
    })

    test('should process type definition input', () => {
      const fileContent = 'type Foo = number'
      const filePath = 'foo.d.ts'
      tr.getCacheKey(fileContent, filePath, baseTransformOptions)
      const result = tr.process(fileContent, filePath, baseTransformOptions)

      expect(result).toEqual({
        code: '',
      })
    })

    test('should allow detection of ts-jest', () => {
      expect(process.env.TS_JEST).toBe('1')
    })

    test.each(['foo.ts', 'foo.tsx', 'foo.cts', 'foo.mts', 'foo.mtsx'])('should process ts/tsx file', (filePath) => {
      const fileContent = 'const foo = 1'
      const output = 'var foo = 1'
      tr.getCacheKey(fileContent, filePath, baseTransformOptions)
      jest.spyOn(TsJestCompiler.prototype, 'getCompiledOutput').mockReturnValueOnce({
        code: output,
      })

      const result = tr.process(fileContent, filePath, baseTransformOptions)

      expect(result).toEqual({
        code: output,
      })
    })

    test.each(['foo.js', 'foo.jsx', 'foo.cjs', 'foo.mjs', 'foo.mjsx'])(
      'should process js/jsx file with allowJs true',
      (filePath) => {
        const fileContent = 'const foo = 1'
        const output = 'var foo = 1'
        const transformOptions = {
          ...baseTransformOptions,
          config: {
            ...baseTransformOptions.config,
            globals: {
              'ts-jest': { tsconfig: { allowJs: true } },
            },
          },
        }
        tr.getCacheKey(fileContent, filePath, transformOptions)
        logTarget.clear()
        jest.spyOn(TsJestCompiler.prototype, 'getCompiledOutput').mockReturnValueOnce({
          code: output,
        })

        const result = tr.process(fileContent, filePath, transformOptions)

        expect(result).toEqual({
          code: output,
        })
      },
    )

    test('should process file with unknown extension and show warning message without babel-jest', () => {
      const fileContent = 'foo'
      const filePath = 'foo.bar'
      const transformOptions = {
        ...baseTransformOptions,
        config: {
          ...baseTransformOptions.config,
          globals: {
            'ts-jest': { tsconfig: { allowJs: true } },
          },
        },
      }
      tr.getCacheKey(fileContent, filePath, transformOptions)
      logTarget.clear()

      const result = tr.process(fileContent, filePath, transformOptions)

      expect(result).toEqual({
        code: fileContent,
      })
      expect(logTarget.lines[1]).toMatchInlineSnapshot(`
        "[level:40] Got a unknown file type to compile (file: foo.bar). To fix this, in your Jest config change the \`transform\` key which value is \`ts-jest\` so that it does not match this kind of files anymore.
        "
      `)
    })

    test.each(['foo.bar', 'foo.js'])('should process file with babel-jest', (filePath) => {
      const fileContent = 'foo'
      const transformOptions = {
        ...baseTransformOptions,
        config: {
          ...baseTransformOptions.config,
          globals: {
            'ts-jest': { babelConfig: true },
          },
        },
      }
      tr.getCacheKey(fileContent, filePath, transformOptions)
      logTarget.clear()

      const result = tr.process('foo', filePath, transformOptions)

      expect(result.code.substring(0, result.code.indexOf(SOURCE_MAPPING_PREFIX))).toMatchSnapshot()
      if (filePath === 'foo.bar') {
        expect(logTarget.filteredLines(LogLevels.warn)[0]).toMatchSnapshot()
      }
    })

    test('should use afterHook file', () => {
      importer.tryTheseOr = jest.fn().mockReturnValueOnce({ afterProcess: () => 'foo' })
      process.env.TS_JEST_HOOKS = __filename

      const fileContent = 'type Foo = number'
      const filePath = 'foo.d.ts'

      expect(tr.process(fileContent, filePath, baseTransformOptions)).toEqual('foo')

      delete process.env.TS_JEST_HOOKS
    })

    it.each([
      {
        filePath: 'my-project/node_modules/foo.js',
        expectedResult: `exports.default = foo;`,
      },
      {
        filePath: 'my-project/node_modules/foo.mjs',
        expectedResult: `exports.default = foo;`,
      },
    ])('should transpile js file from node_modules for CJS', ({ filePath, expectedResult }) => {
      const result = tr.process(
        `
          function foo() {
            return 1
          }

          export default foo;
        `,
        filePath,
        baseTransformOptions,
      )

      expect(omitLeadingWhitespace(result.code)).toContain(expectedResult)
    })

    it('should transpile .mjs file with import statements from node_modules to CJS without SyntaxError', () => {
      const result = tr.process(
        `
          import { LensList } from "./lens-list.mjs";
          export default LensList;
        `,
        'my-project/node_modules/rettime/build/index.mjs',
        baseTransformOptions,
      )

      expect(omitLeadingWhitespace(result.code)).toContain(`require("./lens-list.mjs")`)
      expect(omitLeadingWhitespace(result.code)).not.toContain('import {')
    })

    it('should transpile js file from node_modules for ESM', () => {
      const result = tr.process(
        `
          function foo() {
            return 1
          }

          module.exports = foo;
        `,
        'my-project/node_modules/foo.js',
        {
          ...baseTransformOptions,
          supportsStaticESM: true,
          transformerConfig: {
            useESM: true,
            tsconfig: {
              module: 'ESNext',
              target: 'ESNext',
            },
          },
        },
      )

      expect(omitLeadingWhitespace(result.code)).toContain(dedent`
        module.exports = foo;
      `)
    })
  })

  describe('processAsync', () => {
    test('should call `process` method', async () => {
      const sourceText = 'const foo = 1'
      const sourcePath = 'foo.ts'
      const tr = new TsJestTransformer()
      // @ts-expect-error `processWithTs` is private
      tr.processWithTs = jest.fn().mockReturnValueOnce('var foo = 1')
      const transformOptions = {
        ...baseTransformOptions,
        config: {
          ...baseTransformOptions.config,
          globals: {
            'ts-jest': {
              babelConfig: true,
            },
          },
        },
      }
      // @ts-expect-error `_configsFor` is private
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const babelJest = tr._configsFor(transformOptions).babelJestTransformer!
      jest.spyOn(babelJest, 'processAsync').mockResolvedValue({
        code: 'var foo = 1',
      })

      await tr.processAsync(sourceText, sourcePath, transformOptions)

      // @ts-expect-error `processWithTs` is private
      expect(tr.processWithTs).toHaveBeenCalledWith(sourceText, sourcePath, transformOptions)
      expect(babelJest.processAsync).toHaveBeenCalledWith(undefined, sourcePath, {
        ...transformOptions,
        instrument: false,
      })
    })
  })
})
