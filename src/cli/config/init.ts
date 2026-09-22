/**
 * This has been written quickly. While trying to improve I realised it'd be better to have it in Jest...
 * ...and I saw a merged PR with `jest --init` tool!
 * TODO: see what's the best path for this
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import handlebars from 'handlebars'
import { stringify as stringifyJson5 } from 'json5'

import type { CliCommand, CliCommandArgs } from '..'
import { createDefaultPreset, createJsWithTsPreset, createJsWithBabelPreset } from '../../presets/create-jest-preset'
import type { DefaultPreset, JsWithBabelPreset, JsWithTsPreset, TsJestTransformerOptions } from '../../types'

const JEST_CONFIG_TEMPLATE = `{{#if isEsm}}import { {{ presetCreatorFn }} } from "ts-jest";{{else}}const { {{ presetCreatorFn }} } = require("ts-jest");{{/if}}

const tsJestTransformCfg = {{ presetCreatorFn }}({{{ transformOpts }}}).transform;

/** @type {import("jest").Config} **/
{{#if isEsm}}export default{{else}}module.exports ={{/if}} {
  testEnvironment: "{{ testEnvironment }}",
  transform: {
    ...tsJestTransformCfg,
  },
};`

const ensureOnlyUsingDoubleQuotes = (str: string): string => {
  return str
    .replace(/"'(.*?)'"/g, '"$1"')
    .replace(/'ts-jest'/g, '"ts-jest"')
    .replace(/'babel-jest'/g, '"babel-jest"')
}

/**
 * Node.js decides the module type of a `.js` file from its nearest parent `package.json`, so look for it starting from
 * the directory of the file. The lookup stops at a `node_modules` directory or at the filesystem root.
 */
const findNearestPackageJson = (fromDir: string): string | undefined => {
  let dir = fromDir
  for (;;) {
    if (basename(dir) === 'node_modules') {
      return undefined
    }
    const candidate = join(dir, 'package.json')
    if (existsSync(candidate)) {
      return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) {
      return undefined
    }
    dir = parent
  }
}

const isEsmPackageJson = (pkgPath: string | undefined, knownPkg: { path: string; content: { type?: string } }) => {
  if (!pkgPath) {
    return false
  }
  try {
    const content = pkgPath === knownPkg.path ? knownPkg.content : JSON.parse(readFileSync(pkgPath, 'utf8'))

    return content?.type === 'module'
  } catch {
    return false
  }
}

/**
 * @internal
 */
export const run: CliCommand = async (args: CliCommandArgs /* , logger: Logger */) => {
  const { tsconfig: askedTsconfig, force, jsdom, js: jsFilesProcessor, babel: shouldPostProcessWithBabel } = args
  const file = args._[0]?.toString() ?? 'jest.config.js'
  const filePath = join(process.cwd(), file)
  const name = basename(file)
  const isPackageJsonConfig = name === 'package.json'
  const isJestConfigFileExisted = existsSync(filePath)
  const pkgFile = isPackageJsonConfig ? filePath : join(process.cwd(), 'package.json')
  const isPackageJsonExisted = isPackageJsonConfig || existsSync(pkgFile)
  const tsconfig = askedTsconfig === 'tsconfig.json' ? undefined : askedTsconfig
  const pkgJsonContent = isPackageJsonExisted ? JSON.parse(readFileSync(pkgFile, 'utf8')) : {}
  if (shouldPostProcessWithBabel) {
    console.warn(
      `The option --babel is deprecated and will be removed in the next major version.` +
        ` Please specify 'js' option value (see more with npx ts-jest help) if you wish 'ts-jest' to process 'js' with TypeScript API or Babel.`,
    )
  }

  if (isPackageJsonConfig && !isJestConfigFileExisted) {
    throw new Error(`File ${file} does not exists.`)
  } else if (!isPackageJsonConfig && isJestConfigFileExisted && !force) {
    throw new Error(`Configuration file ${file} already exists.`)
  }
  if (!isPackageJsonConfig && !name.endsWith('.js')) {
    throw new TypeError(`Configuration file ${file} must be a .js file or the package.json.`)
  }
  if (isPackageJsonExisted && pkgJsonContent.jest) {
    if (force && !isPackageJsonConfig) {
      delete pkgJsonContent.jest
      writeFileSync(pkgFile, JSON.stringify(pkgJsonContent, undefined, '  '))
    } else if (!force) {
      throw new Error(`A Jest configuration is already set in ${pkgFile}.`)
    }
  }

  let body: string
  const transformOpts: TsJestTransformerOptions | undefined = tsconfig
    ? { tsconfig: `${stringifyJson5(tsconfig)}` }
    : undefined
  let transformConfig: DefaultPreset | JsWithTsPreset | JsWithBabelPreset
  if (isPackageJsonConfig) {
    if (jsFilesProcessor === 'babel' || shouldPostProcessWithBabel) {
      transformConfig = createJsWithBabelPreset(transformOpts)
    } else if (jsFilesProcessor === 'ts') {
      transformConfig = createJsWithTsPreset(transformOpts)
    } else {
      transformConfig = createDefaultPreset(transformOpts)
    }
    body = ensureOnlyUsingDoubleQuotes(
      JSON.stringify(
        {
          ...pkgJsonContent,
          jest: transformConfig,
        },
        undefined,
        '  ',
      ),
    )
  } else {
    let presetCreatorFn: string
    if (jsFilesProcessor === 'babel' || shouldPostProcessWithBabel) {
      presetCreatorFn = 'createJsWithBabelPreset'
    } else if (jsFilesProcessor === 'ts') {
      presetCreatorFn = 'createJsWithTsPreset'
    } else {
      presetCreatorFn = 'createDefaultPreset'
    }
    const template = handlebars.compile(JEST_CONFIG_TEMPLATE)
    body = template({
      isEsm: isEsmPackageJson(findNearestPackageJson(dirname(filePath)), { path: pkgFile, content: pkgJsonContent }),
      testEnvironment: jsdom ? 'jsdom' : 'node',
      presetCreatorFn,
      transformOpts: transformOpts ? ensureOnlyUsingDoubleQuotes(JSON.stringify(transformOpts, null, 2)) : undefined,
    })
  }

  writeFileSync(filePath, body)

  process.stderr.write(`
Jest configuration written to "${filePath}".
`)
}

/**
 * @internal
 */
export const help: CliCommand = async () => {
  process.stdout.write(`
Usage:
  ts-jest config:init [options] [<config-file>]

Arguments:
  <config-file>         Can be a js or json Jest config file. If it is a
                        package.json file, the configuration will be read from
                        the "jest" property.
                        Default: jest.config.js

Options:
  --force               Discard any existing Jest config
  --js ts|babel         Process '.js' files with ts-jest if 'ts' or with
                        babel-jest if 'babel'
  --no-jest-preset      Disable the use of Jest presets
  --tsconfig <file>     Path to the tsconfig.json file
  --babel               Enable using Babel to process 'js' resulted content from 'ts-jest' processing
  --jsdom               Use 'jsdom' as test environment instead of 'node'
`)
}
