const path = require('node:path')

const execa = require('execa')

const { createBundle } = require('./lib/bundle')
const logger = require('./lib/logger')

const bundle = createBundle()

const executeTest = () => {
  const projectPath = path.join(process.cwd(), 'examples')
  process.chdir(projectPath)

  logger.log('ensuring all dependencies of target project are installed')
  logger.log()

  execa.sync('npm', ['ci', '--ignore-scripts'], { cwd: projectPath })
  logger.log()

  logger.log('installing bundled version of ts-jest')
  logger.log()

  // --min-release-age=0: this install ignores the lockfile, so skip the .npmrc cooldown for already-chosen deps
  execa.sync(
    'npm',
    [
      'install',
      '--legacy-peer-deps',
      '--no-package-lock',
      '--no-shrinkwrap',
      '--no-save',
      '--min-release-age=0',
      bundle,
    ],
    {
      cwd: projectPath,
    }
  )
  logger.log()

  const cmdLine = ['npm', 'run', 'test-all']

  execa.sync(cmdLine.shift(), cmdLine, {
    cwd: projectPath,
    stdio: 'inherit',
    env: process.env,
  })
  logger.log()
}

executeTest()
