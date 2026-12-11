// eslint-disable-next-line import/no-duplicates
import { jest } from '@jest/globals'
// eslint-disable-next-line import/no-duplicates
import { jest as aliasedJest } from '@jest/globals'
import * as JestGlobals from '@jest/globals'

import a from '../src/a'
import b from '../src/b'
import c from '../src/c'
import d from '../src/d'

jest.unmock('../src/a')
aliasedJest.unmock('../src/b')
JestGlobals.jest.unmock('../src/c')

// These will not be hoisted above imports
{
  const jest = { unmock: (_moduleName: string) => {} }
  jest.unmock('../src/d')
}

describe('hoist-import-jest', () => {
  it('should work with named import', () => {
    // @ts-expect-error `_isMockFunction` is a hidden property
    expect(a._isMockFunction).toBeUndefined()
    expect(a()).toBe('unmocked')
  })

  it('should work with aliased named import', () => {
    // @ts-expect-error `_isMockFunction` is a hidden property
    expect(b._isMockFunction).toBeUndefined()
    expect(b()).toBe('unmocked')
  })

  it('should work with namespace import', () => {
    // @ts-expect-error `_isMockFunction` is a hidden property
    expect(c._isMockFunction).toBeUndefined()
    expect(c()).toBe('unmocked')
  })

  it('should not hoist calls on a shadowed jest object', () => {
    // @ts-expect-error `_isMockFunction` is a hidden property
    expect(d._isMockFunction).toBe(true)
    expect(d()).toBeUndefined()
  })
})
