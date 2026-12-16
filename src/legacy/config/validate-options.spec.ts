import type { TsJestTransformerOptions } from '../../types'
import type { importer as Importer } from '../../utils/importer'

import type { validateTsJestOptions as ValidateTsJestOptions } from './validate-options'

describe('validateTsJestOptions', () => {
  let consoleWarnSpy: jest.SpyInstance
  let validateTsJestOptions: typeof ValidateTsJestOptions
  let importer: typeof Importer

  // eslint-disable-next-line no-control-regex
  const warnings = () => consoleWarnSpy.mock.calls.map(([message]) => String(message).replace(/\u001b\[\d+m/g, ''))

  beforeEach(() => {
    consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    // fresh module state, so warnings logged by a previous test are logged again
    jest.isolateModules(() => {
      ;({ validateTsJestOptions } = require('./validate-options'))
      ;({ importer } = require('../../utils/importer'))
    })
  })

  afterEach(() => {
    consoleWarnSpy.mockRestore()
  })

  it('should warn when an unknown option is provided', () => {
    validateTsJestOptions({
      tsconfig: false,
      astTransformer: ['dummy-transformer'],
    })

    expect(warnings()).toMatchInlineSnapshot(`
      [
        "● ts-jest Validation Warning:

        Unknown option "astTransformer" with value ["dummy-transformer"] was found. Did you mean "astTransformers"?
        This is probably a typing mistake. Fixing it will remove this message.

        ts-jest Configuration Documentation:
        https://kulshekhar.github.io/ts-jest/docs/getting-started/options
      ",
      ]
    `)
  })

  it('should warn for each unknown option, including nested ones', () => {
    validateTsJestOptions({
      tsconfig: false,
      unknownOption: true,
      astTransformers: { befor: [] },
      diagnostics: { warnOnli: true },
    } as unknown as TsJestTransformerOptions)

    expect(warnings()).toEqual([
      expect.stringContaining('Unknown option "unknownOption" with value true was found.'),
      expect.stringContaining('Unknown option "astTransformers.befor" with value [] was found.'),
      expect.stringContaining('Unknown option "diagnostics.warnOnli" with value true was found.'),
    ])
  })

  it('should warn instead of throwing when an option has an unsupported value', () => {
    expect(() =>
      validateTsJestOptions({
        tsconfig: false,
        useESM: 'yes',
        diagnostics: { ignoreCodes: {} },
      } as unknown as TsJestTransformerOptions),
    ).not.toThrow()
    expect(warnings()).toEqual([
      expect.stringContaining('Option "useESM" has an unsupported value "yes".'),
      expect.stringContaining('Option "diagnostics.ignoreCodes" has an unsupported value {}.'),
    ])
  })

  it('should warn about a misplaced `maxWorkers` option of any type like any other unknown option', () => {
    expect(() =>
      validateTsJestOptions({
        maxWorkers: false,
        astTransformers: { maxWorkers: {} },
        diagnostics: { maxWorkers: null, warnOnli: true },
        unknownOption: true,
      } as unknown as TsJestTransformerOptions),
    ).not.toThrow()
    expect(warnings()).toEqual([
      expect.stringContaining('Unknown option "maxWorkers" with value false was found.'),
      expect.stringContaining('Unknown option "astTransformers.maxWorkers" with value {} was found.'),
      expect.stringContaining('Unknown option "unknownOption" with value true was found.'),
      expect.stringContaining('Unknown option "diagnostics.maxWorkers" with value null was found.'),
      expect.stringContaining('Unknown option "diagnostics.warnOnli" with value true was found.'),
    ])
  })

  it('should not warn about deprecated options, which are reported by the backports', () => {
    validateTsJestOptions({ tsConfig: false, typeCheck: true })

    expect(consoleWarnSpy).not.toHaveBeenCalled()
  })

  it('should warn about deprecated option names when they are nested', () => {
    validateTsJestOptions({ diagnostics: { typeCheck: false } } as unknown as TsJestTransformerOptions)

    expect(warnings()).toEqual([
      expect.stringContaining('Unknown option "diagnostics.typeCheck" with value false was found.'),
    ])
  })

  it('should log each warning only once', () => {
    validateTsJestOptions({ astTransformer: [] })
    validateTsJestOptions({ astTransformer: [] })
    validateTsJestOptions({ astTransformer: [], unknownOption: true })

    expect(warnings()).toEqual([
      expect.stringContaining('Unknown option "astTransformer" with value [] was found.'),
      expect.stringContaining('Unknown option "unknownOption" with value true was found.'),
    ])
  })

  it('should skip validation when `jest-validate` cannot be loaded', () => {
    const tryTheseOrSpy = jest.spyOn(importer, 'tryTheseOr').mockReturnValue(undefined)

    expect(() => validateTsJestOptions({ astTransformer: [] })).not.toThrow()
    expect(tryTheseOrSpy).toHaveBeenCalledWith('jest-validate', undefined, true)
    expect(consoleWarnSpy).not.toHaveBeenCalled()
  })

  it.each<TsJestTransformerOptions | undefined>([
    undefined,
    {},
    {
      astTransformers: { before: ['dummy-transformer'], after: [], afterDeclarations: [] },
      babelConfig: { presets: [] },
      compiler: 'typescript',
      diagnostics: { pretty: false, ignoreCodes: [6059, 'TS18002'], exclude: ['**/*.ts'], warnOnly: true },
      isolatedModules: false,
      stringifyContentPathRegex: /\.html$/,
      tsconfig: { strict: true },
      useESM: false,
    },
    {
      babelConfig: 'src/__mocks__/babel-foo.config.js',
      diagnostics: false,
      stringifyContentPathRegex: '\\.html$',
      tsconfig: 'tsconfig.build.json',
    },
    {
      babelConfig: true,
      diagnostics: { ignoreCodes: '6059,18002' },
      tsconfig: false,
    },
  ])('should not warn when only valid options are provided %#', (options) => {
    validateTsJestOptions(options)

    expect(consoleWarnSpy).not.toHaveBeenCalled()
  })
})
