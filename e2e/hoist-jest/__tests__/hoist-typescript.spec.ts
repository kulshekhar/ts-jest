// Ported from https://github.com/jestjs/jest/blob/main/e2e/babel-plugin-jest-hoist/__tests__/typescript.test.ts
import { color } from '../src/entry'
import type { Color } from '../src/types'

jest.mock('some-module', () => ({} as Partial<Record<string, never>>), { virtual: true })

jest.mock('../src/entry', () => {
  const color: Color = 'blue'

  return { color }
})

describe('hoist-typescript', () => {
  it('should work even with type imports', () => {
    expect(color).toBe('blue')
  })
})
