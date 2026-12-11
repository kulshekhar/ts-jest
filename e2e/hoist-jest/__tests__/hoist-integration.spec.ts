// Ported from https://github.com/jestjs/jest/blob/main/e2e/babel-plugin-jest-hoist/__tests__/integration.test.js
import a from '../src/a'
import b from '../src/b'
import c from '../src/c'
import d from '../src/d'
import f from '../src/f'
import jestBackticks from '../src/jest-backticks'
import Mocked from '../src/mocked'
import Unmocked from '../src/unmocked'

// The virtual mock call below will be hoisted above this `require` call.
const virtualModule = require('virtual-module')

const isMockFunction = (value: unknown) => (value as { _isMockFunction?: boolean })._isMockFunction

// These will all be hoisted above imports
jest.deepUnmock('../src/unmocked')
jest.unmock('../src/c').unmock('../src/d')

let e: () => string
;(function () {
  e = require('../src/e').default
  // hoisted to the top of the function scope
  jest.unmock('../src/e')
})()

jest.mock('../src/f', () => {
  const globalObject = globalThis as { CALLS?: number }
  if (!globalObject.CALLS) {
    globalObject.CALLS = 0
  }
  globalObject.CALLS++

  return {
    _isMock: true,
    fn: () => {
      // The `jest.mock` transform will allow require, built-ins and globals.
      const path = require('path')
      const array = Array.from({ length: 3 })
      array[0] = path.sep

      return jest.fn(() => array)
    },
  }
})
// uses backticks on purpose
jest.mock(`../src/jest-backticks`)
jest.mock('virtual-module', () => 'kiwi', { virtual: true })
// This has types that should be ignored by the out-of-scope variables check.
jest.mock('has-types', () => (props: { children: unknown }) => props, {
  virtual: true,
})

// These will not be hoisted
jest.unmock('../src/a').dontMock('../src/b')
jest.unmock('../src/' + 'a')
jest.dontMock('../src/mocked')
{
  const jest = { unmock: (_moduleName: string) => {} }
  // Would error (used before initialization) if hoisted to the top of the scope
  jest.unmock('../src/a')
}

// This must not throw an error
const myObject = { mock: (..._args: unknown[]) => {} }
myObject.mock('apple', 27)

// Variable names prefixed with `mock` (ignore case) should not throw as out-of-scope
const MockMethods = () => {}
jest.mock('../src/g', () => MockMethods)

describe('hoist-integration', () => {
  it('should hoist unmocked modules before imports', () => {
    expect(isMockFunction(Unmocked)).toBeUndefined()
    expect(new Unmocked().isUnmocked).toBe(true)

    expect(isMockFunction(c)).toBeUndefined()
    expect(c()).toBe('unmocked')

    expect(isMockFunction(d)).toBeUndefined()
    expect(d()).toBe('unmocked')

    expect(isMockFunction(e)).toBeUndefined()
    expect(e()).toBe('unmocked')
  })

  it('should hoist mock call with 2 arguments', () => {
    const path = require('path')
    const mockedF = f as unknown as { _isMock: boolean; fn: () => () => unknown[] }

    expect(mockedF._isMock).toBe(true)

    const mockFn = mockedF.fn()
    expect(mockFn()).toEqual([path.sep, undefined, undefined])
  })

  it('should only execute the module factories once', () => {
    const globalObject = globalThis as { CALLS?: number }
    jest.resetModules()

    globalObject.CALLS = 0

    require('../src/f')
    expect(globalObject.CALLS).toBe(1)

    require('../src/f')
    expect(globalObject.CALLS).toBe(1)

    delete globalObject.CALLS
  })

  it('should not hoist dontMock calls before imports', () => {
    expect(isMockFunction(Mocked)).toBe(true)
    expect(new Mocked().isMocked).toBeUndefined()

    expect(isMockFunction(a)).toBe(true)
    expect(a()).toBeUndefined()

    expect(isMockFunction(b)).toBe(true)
    expect(b()).toBeUndefined()
  })

  it('should require modules that also call jest.mock', () => {
    require('../src/mock-file')
    const mock = require('../src/banana')
    expect(mock).toBe('apple')
  })

  it('should work with virtual modules', () => {
    expect(virtualModule).toBe('kiwi')
  })

  it('should work if the file name is mocked via backticks and defined in the "__mocks__" directory', () => {
    expect((jestBackticks as unknown as { name: string }).name).toBe('backticks-with-jest')
  })
})
