import { TsJestTransformer } from './legacy/ts-jest-transformer'

import tsJest, * as tsJestExports from '.'

test('should create an instance of TsJestTransformer', () => {
  expect(tsJest.createTransformer()).toBeInstanceOf(TsJestTransformer)
})

test('should not expose internal KNOWN_TS_JEST_OPTIONS from root entry point', () => {
  expect('KNOWN_TS_JEST_OPTIONS' in tsJestExports).toBe(false)
})
