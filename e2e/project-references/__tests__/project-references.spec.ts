import { foo } from '../src/foo'

describe('project-references', () => {
  it('should resolve path aliases of a referenced project with its own tsconfig', () => {
    expect(foo()).toEqual({ foo: 'bar' })
  })
})
