import type { TsJestTransformerOptions } from '../../types'
import { importer } from '../../utils/importer'

type JestValidate = typeof import('jest-validate')

type ValidationOptions = Parameters<JestValidate['validate']>[1]

type KnownOptionKey = keyof {
  [K in keyof TsJestTransformerOptions as string extends K ? never : K]: true
}

type DiagnosticsOptions = Exclude<TsJestTransformerOptions['diagnostics'], boolean | undefined>

type ConfigObject = Record<string, unknown>

/**
 * Deprecated options which are migrated (with a deprecation warning) by `backportJestConfig`
 */
const DEPRECATED_OPTIONS = ['enableTsDiagnostics', 'skipBabel', 'tsConfig', 'tsConfigFile', 'typeCheck', 'useBabelrc']

/**
 * Example values for every known option, kept in sync with {@link TsJestTransformerOptions} at compile time.
 * Union types use `multipleValidOptions`, so `jest-validate` doesn't recurse into them.
 */
const createExampleConfig = ({ multipleValidOptions }: JestValidate) =>
  ({
    astTransformers: {
      before: [],
      after: [],
      afterDeclarations: [],
    },
    babelConfig: multipleValidOptions(true, 'babel.config.js', {}),
    compiler: 'typescript',
    diagnostics: multipleValidOptions(true, {}),
    isolatedModules: false,
    stringifyContentPathRegex: multipleValidOptions('\\.html$', /\.html$/),
    tsconfig: multipleValidOptions(true, 'tsconfig.json', {}),
    useESM: false,
  } satisfies { [K in KnownOptionKey]-?: NonNullable<TsJestTransformerOptions[K]> })

const createDiagnosticsExampleConfig = ({ multipleValidOptions }: JestValidate) =>
  ({
    exclude: [],
    ignoreCodes: multipleValidOptions(6059, 'TS6059', [6059, 'TS6059']),
    pretty: true,
    warnOnly: false,
  } satisfies Required<DiagnosticsOptions>)

const TITLE = '● ts-jest Validation Warning'
const COMMENT =
  '  ts-jest Configuration Documentation:\n  https://kulshekhar.github.io/ts-jest/docs/getting-started/options\n'

const isPlainObject = (value: unknown): value is ConfigObject =>
  Object.prototype.toString.call(value) === '[object Object]'

/**
 * `createTransformer` runs for every test file, so log each warning only once
 */
const loggedWarnings = new Set<string>()

const createValidator = (jestValidate: JestValidate) => {
  const { createDidYouMeanMessage, format, logValidationWarning, validate } = jestValidate
  const exampleConfig = createExampleConfig(jestValidate)
  const diagnosticsExampleConfig = createDiagnosticsExampleConfig(jestValidate)

  const warn = (message: string) => {
    if (!loggedWarnings.has(message)) {
      loggedWarnings.add(message)
      logValidationWarning(TITLE, message, COMMENT)
    }
  }
  const unknownOptionWarning = (config: ConfigObject, example: ConfigObject, option: string, path: string[] = []) => {
    const didYouMean = createDidYouMeanMessage(option, Object.keys(example))
    warn(
      `  Unknown option "${[...path, option].join('.')}" with value ${format(config[option])} was found.${
        didYouMean && ` ${didYouMean}`
      }\n  This is probably a typing mistake. Fixing it will remove this message.`,
    )
  }
  const validationOptions: Omit<ValidationOptions, 'exampleConfig'> = {
    comment: COMMENT,
    title: { warning: TITLE },
    // Warn instead of throwing, so configs which worked before keep working
    error: (option, received, _defaultValue, _options, path) => {
      warn(`  Option "${[...(path ?? []), option].join('.')}" has an unsupported value ${format(received)}.`)
    },
    unknown: (config, example, option, _options, path) => {
      unknownOptionWarning(config as ConfigObject, example as ConfigObject, option, path)
    },
  }

  /**
   * `jest-validate` 29 throws on a `maxWorkers` key whose value isn't a string or a number, even when it is unknown.
   * ts-jest has no such option, so report it as unknown and remove it before calling `validate`.
   */
  const withoutMaxWorkers = (config: ConfigObject, example: ConfigObject, path: string[] = []): ConfigObject =>
    Object.fromEntries(
      Object.entries(config)
        .filter(([key]) => {
          if (key !== 'maxWorkers') return true
          unknownOptionWarning(config, example, key, path)

          return false
        })
        .map(([key, value]) => [
          key,
          isPlainObject(value) && isPlainObject(example[key])
            ? withoutMaxWorkers(value, example[key], [...path, key])
            : value,
        ]),
    )

  /**
   * `backportJestConfig` already warns about deprecated root options. Nested ones aren't migrated, so they are
   * still reported as unknown.
   */
  const withoutDeprecatedOptions = (config: ConfigObject): ConfigObject =>
    Object.fromEntries(Object.entries(config).filter(([key]) => !DEPRECATED_OPTIONS.includes(key)))

  return (options: ConfigObject): void => {
    try {
      validate(withoutMaxWorkers(withoutDeprecatedOptions(options), exampleConfig), {
        ...validationOptions,
        exampleConfig,
      })
      if (isPlainObject(options.diagnostics)) {
        const diagnosticsConfig = { diagnostics: diagnosticsExampleConfig }
        validate(withoutMaxWorkers({ diagnostics: options.diagnostics }, diagnosticsConfig), {
          ...validationOptions,
          exampleConfig: diagnosticsConfig,
        })
      }
    } catch (error) {
      // Validation only gives hints, it must never fail the transform
      warn(`  Could not validate options: ${(error as Error).message}`)
    }
  }
}

let validator: ReturnType<typeof createValidator> | undefined

/**
 * Warns about unknown `ts-jest` options and options with unsupported value types.
 * Never throws: validation is skipped when `jest-validate` can't be loaded.
 *
 * @internal
 */
export const validateTsJestOptions = (options: TsJestTransformerOptions | undefined): void => {
  if (!isPlainObject(options)) return
  if (!validator) {
    const jestValidate = importer.tryTheseOr<JestValidate | undefined>('jest-validate', undefined, true)
    if (!jestValidate) return
    validator = createValidator(jestValidate)
  }
  validator(options)
}
