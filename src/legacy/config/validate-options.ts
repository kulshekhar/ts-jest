import { format, logValidationWarning, multipleValidOptions, validate, type ValidationOptions } from 'jest-validate'

import type { TsJestTransformerOptions } from '../../types'

type KnownOptionKey = keyof {
  [K in keyof TsJestTransformerOptions as string extends K ? never : K]: true
}

type DiagnosticsOptions = Exclude<TsJestTransformerOptions['diagnostics'], boolean | undefined>

/**
 * Example values for every known option, kept in sync with {@link TsJestTransformerOptions} at compile time.
 * Union types use `multipleValidOptions`, so `jest-validate` doesn't recurse into them.
 */
const EXAMPLE_CONFIG = {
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
} satisfies { [K in KnownOptionKey]-?: NonNullable<TsJestTransformerOptions[K]> }

const DIAGNOSTICS_EXAMPLE_CONFIG = {
  exclude: [],
  ignoreCodes: multipleValidOptions(6059, 'TS6059', [6059, 'TS6059']),
  pretty: true,
  warnOnly: false,
} satisfies Required<DiagnosticsOptions>

const VALIDATION_OPTIONS: Omit<ValidationOptions, 'exampleConfig'> = {
  comment:
    '  ts-jest Configuration Documentation:\n  https://kulshekhar.github.io/ts-jest/docs/getting-started/options\n',
  title: {
    warning: '● ts-jest Validation Warning',
  },
  // Warn instead of throwing, so configs which worked before keep working
  error: (option, received, _defaultValue, options, path) => {
    logValidationWarning(
      options.title?.warning ?? '',
      `  Option "${[...(path ?? []), option].join('.')}" has an unsupported value ${format(received)}.`,
      options.comment,
    )
  },
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === '[object Object]'

/**
 * Warns about unknown `ts-jest` options and options with unsupported value types.
 *
 * @internal
 */
export const validateTsJestOptions = (options: TsJestTransformerOptions): void => {
  validate(options, { ...VALIDATION_OPTIONS, exampleConfig: EXAMPLE_CONFIG })
  if (isPlainObject(options.diagnostics)) {
    validate(
      { diagnostics: options.diagnostics },
      { ...VALIDATION_OPTIONS, exampleConfig: { diagnostics: DIAGNOSTICS_EXAMPLE_CONFIG } },
    )
  }
}
