import { TsJestTransformer } from './legacy/ts-jest-transformer'

import tsJest from '.'

test('should create an instance of TsJestTransformer', () => {
  expect(tsJest.createTransformer()).toBeInstanceOf(TsJestTransformer)
})

test('should warn about unknown transformer options', () => {
  const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)

  try {
    expect(tsJest.createTransformer({ astTransformer: ['dummy-transformer'] })).toBeInstanceOf(TsJestTransformer)
    expect(consoleWarnSpy).toHaveBeenCalledTimes(1)
    expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('astTransformer'))
  } finally {
    consoleWarnSpy.mockRestore()
  }
})
