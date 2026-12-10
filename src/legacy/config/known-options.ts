import type { Logger } from 'bs-logger'

import type { TsJestTransformerOptions } from '../../types'
import { Errors, interpolate } from '../../utils/messages'

type KnownOptionKeys<T> = {
  [K in keyof T as string extends K ? never : number extends K ? never : symbol extends K ? never : K]-?: true
}

/**
 * Known `ts-jest` transformer option keys, kept in sync with {@link TsJestTransformerOptions} at compile time.
 */
const KNOWN_TS_JEST_OPTIONS: ReadonlySet<string> = new Set(
  Object.keys({
    astTransformers: true,
    babelConfig: true,
    compiler: true,
    diagnostics: true,
    isolatedModules: true,
    stringifyContentPathRegex: true,
    tsconfig: true,
    useESM: true,
  } satisfies KnownOptionKeys<TsJestTransformerOptions>),
)

const VALID_TS_JEST_OPTIONS = Array.from(KNOWN_TS_JEST_OPTIONS).sort().join(', ')

/**
 * @internal
 */
export const warnUnknownOptions = (logger: Logger, options: TsJestTransformerOptions): void => {
  for (const key of Object.keys(options)) {
    if (!KNOWN_TS_JEST_OPTIONS.has(key)) {
      logger.warn(
        interpolate(Errors.UnknownConfigOption, {
          option: key,
          validOptions: VALID_TS_JEST_OPTIONS,
        }),
      )
    }
  }
}
