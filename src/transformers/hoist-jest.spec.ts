import ts from 'typescript'

import { makeCompiler } from '../__helpers__/fakers'

import { factory as hoistJest, name, version } from './hoist-jest'

const BASE_IMPORT_CODE = `
  import React from 'react'
  import Unmocked from '../__test_modules__/Unmocked'
  import Mocked from '../__test_modules__/Mocked'
  import a from '../__test_modules__/a'
  import b from '../__test_modules__/b'
  import c from '../__test_modules__/c'
  import d from '../__test_modules__/d'
  import f from '../__test_modules__/f'
  import jestBackticks from '../__test_modules__/jestBackticks'
`

const CODE_WITH_HOISTING_NO_JEST_GLOBALS =
  BASE_IMPORT_CODE +
  `\n` +
  `
  // The virtual mock call below will be hoisted above this \`require\` call.
  const virtualModule = require('virtual-module')

  // These will all be hoisted above imports
  jest.unmock('react')
  jest.deepUnmock('../__test_modules__/Unmocked')
  jest.unmock('../__test_modules__/c').unmock('../__test_modules__/d')

  let e;
  (function () {
    const _getJestObj = 42;
    e = require('../__test_modules__/e').default
    // hoisted to the top of the function scope
    jest.unmock('../__test_modules__/e')
  })()

  jest.mock('../__test_modules__/f', () => {
    if (!global.CALLS) {
      global.CALLS = 0
    }
    global.CALLS++

    return {
      _isMock: true,
      fn: () => {
        // The \`jest.mock\` transform will allow require, built-ins and globals.
        const path = require('path')
        const array = new Array(3)
        array[0] = path.sep
        return jest.fn(() => array)
      },
    };
  })
  jest.mock(\`../__test_modules__/jestBackticks\`)
  jest.mock('virtual-module', () => 'kiwi', {virtual: true})
  // This has types that should be ignored by the out-of-scope variables check.
  jest.mock('has-flow-types', () => (props: {children: mixed}) => 3, {
    virtual: true,
  })

  // These will not be hoisted
  jest.unmock('../__test_modules__/a').dontMock('../__test_modules__/b')
  jest.dontMock('../__test_modules__/Mocked')
  {
    const jest = {unmock: () => {}};
    // Would error (used before initialization) if hoisted to the top of the scope
    jest.unmock('../__test_modules__/a')
  }

  // This must not throw an error
  const myObject = {mock: () => {}}
  myObject.mock('apple', 27)

  // Variable names prefixed with \`mock\` (ignore case) should not throw as out-of-scope
  const MockMethods = () => {}
  jest.mock('../__test_modules__/f', () => MockMethods)

  console.log(Unmocked)
  console.log(Mocked)
  console.log(a)
  console.log(b)
  console.log(c)
  console.log(d)
  console.log(e)
  console.log(virtualModule)
  console.log(jestBackticks)
`
const CODE_WITH_HOISTING_HAS_JEST_GLOBALS =
  BASE_IMPORT_CODE +
  `\n` +
  `
  import {jest} from '@jest/globals'
  import {jest as aliasedJest} from '@jest/globals'
  import * as JestGlobals from '@jest/globals'

  // The virtual mock call below will be hoisted above this \`require\` call.
  const virtualModule = require('virtual-module')

  // These will all be hoisted above imports
  jest.unmock('react')
  aliasedJest.deepUnmock('../__test_modules__/Unmocked')
  JestGlobals.jest.unmock('../__test_modules__/c').unmock('../__test_modules__/d')

  let e;
  (function () {
    const _getJestObj = 42;
    e = require('../__test_modules__/e').default
    // hoisted to the top of the function scope
    jest.unmock('../__test_modules__/e')
  })()

  JestGlobals.jest.mock('../__test_modules__/f', () => {
    if (!global.CALLS) {
      global.CALLS = 0
    }
    global.CALLS++

    return {
      _isMock: true,
      fn: () => {
        // The \`jest.mock\` transform will allow require, built-ins and globals.
        const path = require('path')
        const array = new Array(3)
        array[0] = path.sep
        return jest.fn(() => array)
      },
    };
  })
  aliasedJest.jest.mock(\`../__test_modules__/jestBackticks\`)
  jest.mock('virtual-module', () => 'kiwi', {virtual: true})
  // This has types that should be ignored by the out-of-scope variables check.
  jest.mock('has-flow-types', () => (props: {children: mixed}) => 3, {
    virtual: true,
  })

  // These will not be hoisted
  jest.unmock('../__test_modules__/a').dontMock('../__test_modules__/b')
  aliasedJest.dontMock('../__test_modules__/Mocked')
  {
    const jest = {unmock: () => {}};
    // Would error (used before initialization) if hoisted to the top of the scope
    jest.unmock('../__test_modules__/a')
  }

  // This must not throw an error
  const myObject = {mock: () => {}}
  myObject.mock('apple', 27)

  // Variable names prefixed with \`mock\` (ignore case) should not throw as out-of-scope
  const MockMethods = () => {}
  JestGlobals.jest.mock('../__test_modules__/f', () => MockMethods)

  console.log(Unmocked)
  console.log(Mocked)
  console.log(a)
  console.log(b)
  console.log(c)
  console.log(d)
  console.log(e)
  console.log(virtualModule)
  console.log(jestBackticks)
`

const printer = ts.createPrinter()

const transform = (code: string, fileName = 'file.tsx'): string => {
  const sourceFile = ts.createSourceFile(fileName, code, ts.ScriptTarget.ES2015)
  const result = ts.transform(sourceFile, [hoistJest(makeCompiler())])

  return printer.printFile(result.transformed[0])
}

const getError = (code: string): Error => {
  try {
    transform(code)
  } catch (error) {
    return error as Error
  }
  throw new Error('Expected the transformer to throw')
}

// Ported from https://github.com/jestjs/jest/blob/main/packages/babel-plugin-jest-hoist/src/__tests__
const BABEL_PLUGIN_TESTS: Array<[string, string]> = [
  [
    'automatic react runtime',
    `
      jest.mock('./App', () => () => <div>Hello world</div>);
    `,
  ],
  [
    'top level mocking',
    `
      require('x');

      jest.enableAutomock();
      jest.disableAutomock();
    `,
  ],
  [
    'within a block',
    `
      beforeEach(() => {
        require('x')
        jest.mock('someNode')
      })
    `,
  ],
  [
    'within a block with no siblings',
    `
      beforeEach(() => {
        jest.mock('someNode')
      })
    `,
  ],
  [
    'required `jest` within `jest`',
    `
      const {jest} = require('@jest/globals');

      jest.mock('some-module', () => {
        jest.requireActual('some-module');
      });
    `,
  ],
  [
    'imported jest.mock within jest.mock',
    `
      import {jest} from '@jest/globals';

      jest.mock('some-module', () => {
        jest.mock('some-module');
      });
    `,
  ],
  [
    'global jest.mock within jest.mock',
    `
      jest.mock('some-module', () => {
        jest.mock('some-module');
      });
    `,
  ],
  [
    'imported jest.requireActual in jest.mock',
    `
      import {jest} from '@jest/globals';

      jest.mock('some-module', () => {
        jest.requireActual('some-module');
      });

      jest.requireActual('some-module');
    `,
  ],
  [
    'global jest.requireActual in jest.mock',
    `
      jest.mock('some-module', () => {
        jest.requireActual('some-module');
      });

      jest.requireActual('some-module');
    `,
  ],
  [
    'TS typeof usage in jest.mock',
    `
      jest.mock('some-module', () => {
        const actual = jest.requireActual('some-module');

        return jest.fn<typeof actual.method>();
      });
    `,
  ],
  [
    'jest.spyOn call on the imported module',
    `
      jest.mock('some-module', () => {
        const module = jest.requireActual('some-module');
        jest.spyOn(module, 'add');
        return module;
      });
    `,
  ],
  [
    'jest.spyOn call in class constructor',
    `
      jest.mock('some-module', () => {
        const Actual = jest.requireActual('some-module');
        return class Mocked extends Actual {
          constructor() {
            super();
            jest.spyOn(this, 'add');
          }
        };
      });
    `,
  ],
]

describe('hoist-jest', () => {
  test('should have correct transformer name and version', () => {
    expect(name).toBe('hoist-jest')
    expect(version).toBe(5)
  })

  test('should hoist correctly when not using @jest/globals', () => {
    const sourceFile = ts.createSourceFile(__filename, CODE_WITH_HOISTING_NO_JEST_GLOBALS, ts.ScriptTarget.ES2015)
    const result = ts.transform(sourceFile, [hoistJest(makeCompiler())])

    const transformedSourceFile = result.transformed[0]

    expect(printer.printFile(transformedSourceFile)).toMatchSnapshot()
  })

  test('should hoist correctly when using with @jest/globals', () => {
    const sourceFile = ts.createSourceFile(__filename, CODE_WITH_HOISTING_HAS_JEST_GLOBALS, ts.ScriptTarget.ES2015)
    const result = ts.transform(sourceFile, [hoistJest(makeCompiler())])

    const transformedSourceFile = result.transformed[0]

    expect(printer.printFile(transformedSourceFile)).toMatchSnapshot()
  })

  test('should preserve source order across same-category statements', () => {
    // Pins the inconsistent-comparator regression: under the previous sort,
    // two `@jest/globals` imports both yielded `-1` from `compare(a, b)` and
    // `compare(b, a)`, which V8's TimSort resolves by swapping the pair.
    const code = `
      import { jest } from '@jest/globals'
      import { expect } from '@jest/globals'
      test('foo', () => { expect(1).toBe(1) })
    `
    const sourceFile = ts.createSourceFile(__filename, code, ts.ScriptTarget.ES2015)
    const result = ts.transform(sourceFile, [hoistJest(makeCompiler())])
    const output = printer.printFile(result.transformed[0])

    expect(output.indexOf('{ jest }')).toBeLessThan(output.indexOf('{ expect }'))
  })

  test.each(BABEL_PLUGIN_TESTS)('should transform like babel-plugin-jest-hoist: %s', (_, code) => {
    expect(transform(code)).toMatchSnapshot()
  })

  test('should hoist jest calls to the top of any block, but not out of other statements', () => {
    const output = transform(`
      'use strict'
      foo()
      jest.mock('a')
      if (x) {
        bar()
        jest.mock('b')
      }
      if (y) jest.mock('c')
      switch (z) {
        case 1:
          baz()
          jest.mock('d')
      }
    `)

    expect(output).toBe(
      [
        '"use strict";',
        'jest.mock("a");',
        'foo();',
        'if (x) {',
        '    jest.mock("b");',
        '    bar();',
        '}',
        'if (y)',
        '    jest.mock("c");',
        'switch (z) {',
        '    case 1:',
        '        baz();',
        '        jest.mock("d");',
        '}',
        '',
      ].join('\n'),
    )
  })

  test('should only hoist jest calls with the arguments babel-plugin-jest-hoist expects', () => {
    const output = transform(`
      foo()
      jest.mock(path)
      jest.mock('a', () => 1, {}, 4)
      jest.unmock(\`b\`)
      jest.unmock('c', 1)
      jest.deepUnmock(path)
      jest.enableAutomock(true)
      jest['mock']('d')
      jest?.mock('e')
      jest.resetModules().mock('f')
      jest.mock(\`g\`)
      jest.mock('h').unmock('i').deepUnmock('j')
      jest.disableAutomock()
    `)

    expect(output.split('\n').slice(0, 4)).toEqual([
      'jest.mock(`g`);',
      'jest.mock("h").unmock("i").deepUnmock("j");',
      'jest.disableAutomock();',
      'foo();',
    ])
  })

  test('should only treat the global jest or jest imported from @jest/globals as the jest object', () => {
    const output = transform(`
      import { expect } from '@jest/globals'
      import * as JestGlobals from '@jest/globals'
      import { jest as aliasedJest } from '@jest/globals'
      foo()
      JestGlobals.unmock('a')
      aliasedJest.jest.unmock('b')
      jest.unmock('c')
      function fn(jest) {
        bar()
        jest.unmock('d')
      }
    `)

    expect(output).toBe(
      [
        'import { expect } from "@jest/globals";',
        'import * as JestGlobals from "@jest/globals";',
        'import { jest as aliasedJest } from "@jest/globals";',
        'jest.unmock("c");',
        'foo();',
        'JestGlobals.unmock("a");',
        'aliasedJest.jest.unmock("b");',
        'function fn(jest) {',
        '    bar();',
        '    jest.unmock("d");',
        '}',
        '',
      ].join('\n'),
    )
  })

  test('should hoist constant variables with a pure initializer used by a module factory', () => {
    const output = transform(`
      foo()
      const value = 42, other = foo(), obj = { a: [1, 'b', \`c\`], d: () => value, [Symbol.iterator]: null }
      let notReassigned = 'x' + 1
      export const exported = true
      jest.mock('m', () => ({ value, obj, notReassigned, exported }))
    `)

    expect(output).toBe(
      [
        'const value = 42;',
        'const obj = { a: [1, "b", `c`], d: () => value, [Symbol.iterator]: null };',
        'let notReassigned = "x" + 1;',
        'export const exported = true;',
        'jest.mock("m", () => ({ value, obj, notReassigned, exported }));',
        'foo();',
        'const other = foo();',
        '',
      ].join('\n'),
    )
  })

  test('should allow globals, `mock` prefixed variables, locals and types in a module factory', () => {
    expect(() =>
      transform(`
        import { jest } from '@jest/globals'
        import type { Type } from 'types'
        import mockImported from 'mock-imported'
        const mockValue = foo()
        jest.mock('m', (param: Type, { destructured } = {}) => {
          const local: Type = require('path')
          function fn() {}
          class Cls implements Type {}
          try {} catch (err) { err }
          globalLeak = 1
          return [param, destructured, local, fn, Cls, mockImported, mockValue, MOCK_GLOBAL, __coverage__, cov_1,
            jest.fn(), expect, Array, process, setTimeout, module, exports, __dirname, undefined, arguments]
        })
      `),
    ).not.toThrow()
  })

  test('should allow constants and jest imported from @jest/globals in a module factory inside a function', () => {
    const output = transform(`
      import { jest } from '@jest/globals'
      const value = 42
      describe('suite', () => {
        foo()
        jest.mock('m', () => ({ value, fn: jest.fn() }))
      })
    `)

    expect(output).toContain(
      'describe("suite", () => {\n    jest.mock("m", () => ({ value, fn: jest.fn() }));\n    foo();\n});',
    )
  })

  test.each([
    ['an import', `import value from 'value'\njest.mock('m', () => value)`, 'value'],
    ['a variable with an impure initializer', `const value = foo()\njest.mock('m', () => value)`, 'value'],
    ['a reassigned variable', `let value = 1\nvalue = 2\njest.mock('m', () => value)`, 'value'],
    ['an updated variable', `let value = 1\nvalue++\njest.mock('m', () => value)`, 'value'],
    ['a function declaration', `function value() {}\njest.mock('m', () => value)`, 'value'],
    ['an undeclared variable', `jest.mock('m', () => value)`, 'value'],
    ['a namespace import of @jest/globals', `import * as G from '@jest/globals'\njest.mock('m', () => G)`, 'G'],
    [
      'expect imported from @jest/globals',
      `import { expect } from '@jest/globals'\njest.mock('m', () => expect)`,
      'expect',
    ],
    ['a shadowed global', `const Array = foo()\njest.mock('m', () => Array)`, 'Array'],
  ])('should throw when a module factory references %s', (_, code, variableName) => {
    const error = getError(code)

    expect(error).toBeInstanceOf(ReferenceError)
    expect(error.message).toContain(
      'file.tsx: The module factory of `jest.mock()` is not allowed to reference any out-of-scope variables.\n' +
        `Invalid variable access: ${variableName}\n`,
    )
  })

  // The expected code frames are the output of `babel-plugin-jest-hoist` for the same code
  test.each([
    [
      `import value from 'value'\n\njest.mock('m', () => ({\n  a: 1,\n  b: value.b,\n  c: 3,\n  d: 4,\n}))\n`,
      "\n  3 | jest.mock('m', () => ({\n  4 |   a: 1,\n> 5 |   b: value.b,\n    |      ^^^^^\n  6 |   c: 3,\n  7 |   d: 4,\n  8 | }))",
    ],
    [
      `const a = 1\n\n\n\n\n\n\n\njest.mock('m', function () {\n\treturn [\n\t\tvalue,\n\t]\n})\n`,
      "\n   9 | jest.mock('m', function () {\n  10 | \treturn [\n> 11 | \t\tvalue,\n     | \t\t^^^^^\n  12 | \t]\n  13 | })\n  14 |",
    ],
  ])('should show where the invalid variable access is like Babel', (code, codeFrame) => {
    const { message } = getError(code)
    const noteEnd = 'are permitted.\n'

    expect(message.slice(message.indexOf(noteEnd) + noteEnd.length)).toBe(codeFrame)
  })

  test.each([
    [
      `const factory = () => ({})\njest.mock('m', factory)\n`,
      "\n  1 | const factory = () => ({})\n> 2 | jest.mock('m', factory)\n    |                ^^^^^^^\n  3 |",
    ],
    [
      `const a = 1\n\n\n\n\n\n\nconst factory = foo()\n\njest.mock('m', (\n  factory\n), {\n  virtual: true,\n})\n`,
      "\n   9 |\n  10 | jest.mock('m', (\n> 11 |   factory\n     |   ^^^^^^^\n  12 | ), {\n  13 |   virtual: true,\n  14 | })",
    ],
    [
      `jest.mock('m', makeFactory(\n  1,\n))\n`,
      "\n> 1 | jest.mock('m', makeFactory(\n    |                ^\n  2 |   1,\n  3 | ))\n  4 |",
    ],
  ])('should throw like Babel when the second argument of jest.mock is not an inline function', (code, codeFrame) => {
    const error = getError(code)

    expect(error).toBeInstanceOf(TypeError)
    expect(error.message).toBe(
      `file.tsx: The second argument of \`jest.mock\` must be an inline function.\n${codeFrame}`,
    )
  })
})
