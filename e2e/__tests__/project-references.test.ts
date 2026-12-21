import { runJest } from '../run-jest'

describe('project-references', () => {
  it('should type check files of a referenced project with its own paths', async () => {
    const result = await runJest('project-references', 'jest-compiler-cjs.config.ts')

    expect(result).toMatchObject({ exitCode: 0 })
  })
})
