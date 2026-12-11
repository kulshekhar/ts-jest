// Ported from https://github.com/jestjs/jest/blob/main/e2e/babel-plugin-jest-hoist/__tests__/integrationAutomockOff.test.js
import a from '../src/a'
import b from '../src/b'

const isMockFunction = (value: unknown) => (value as { _isMockFunction?: boolean })._isMockFunction

// These will all be hoisted above imports
jest.disableAutomock()
jest.mock('../src/b')

describe('hoist-automock-off', () => {
  it('should hoist disableAutomock call before imports', () => {
    expect(isMockFunction(a)).toBeUndefined()
  })

  it('should hoist mock call before imports', () => {
    expect(isMockFunction(b)).toBe(true)
  })
})
