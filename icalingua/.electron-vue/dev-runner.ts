import path from 'path'
import { rspack, Compiler, Stats } from '@rspack/core'
import { RspackDevServer } from '@rspack/dev-server'
import { say } from 'cfonts'
import chalk from 'chalk'
import electron from 'electron'
import { spawn, ChildProcess } from 'child_process'

import mainConfig from './rspack.main.config'
import rendererConfig from './rspack.renderer.config'

process.env.NODE_ENV = 'development'

let electronProcess: ChildProcess | null = null
let rendererServer: RspackDevServer
let mainCompiler: Compiler
let stopping = false

function logStats(proc: string, data: Stats | string) {
    let log = ''

    log += chalk.yellow.bold(`┏ ${proc} Process ${new Array((19 - proc.length) + 1).join('-')}`)
    log += '\n\n'

    if (typeof data === 'object') {
        data.toString({
            colors: true,
            chunks: false
        }).split(/\r?\n/).forEach((line: string) => {
            log += '  ' + line + '\n'
        })
    } else {
        log += `  ${data}\n`
    }

    log += '\n' + chalk.yellow.bold(`┗ ${new Array(28 + 1).join('-')}`) + '\n'

    console.log(log)
}

async function startRenderer(): Promise<void> {
    const compiler = rspack({ ...rendererConfig, mode: 'development' })
    rendererServer = new RspackDevServer(
        {
            port: 9080,
            hot: true,
            setupExitSignals: false,
            static: { directory: path.join(__dirname, '../') },
            client: { overlay: false }
        },
        compiler
    )
    const ready = new Promise<void>((resolve, reject) => {
        compiler.hooks.failed.tap('dev-runner', reject)
        compiler.hooks.done.tap('dev-runner', stats => {
            // dev-server 已输出编译结果，这里只等首次成功。
            if (!stats.hasErrors()) resolve()
        })
    })
    await Promise.all([rendererServer.start(), ready])
}

async function startMain(): Promise<void> {
    return new Promise(resolve => {
        mainCompiler = rspack({ ...mainConfig, mode: 'development' })

        mainCompiler.hooks.watchRun.tap('watch-run', () => {
            logStats('Main', chalk.white.bold('compiling...'))
        })

        mainCompiler.watch({}, (err, stats) => {
            if (err) {
                console.error(err)
                shutdown(1)
                return
            }

            logStats('Main', stats)
            if (stats.hasErrors() || stopping) return

            // 等旧进程释放单实例锁和调试端口，连续编译只重启一次。
            if (electronProcess && !electronProcess.killed) {
                stopElectron().then(startElectron)
            }

            resolve()
        })
    })
}

function startElectron() {
    if (stopping) return
    // 必须传项目根目录而不是 dist/electron/main.js：
    // 传文件时 Electron 读不到 package.json，app.getName() 会退化成 "Electron"，
    // 于是 userData 变成 ~/.config/Electron，dev 实例就用不上正式配置和数据库了。
    let args = [
        '--inspect=5858',
        '--no-sandbox',
        path.join(__dirname, '..')
    ]

    // detect yarn or npm and process commandline args accordingly
    const execPath = process.env.npm_execpath || ''
    if (execPath.endsWith('yarn.js')) {
        args = args.concat(process.argv.slice(3))
    } else if (execPath.endsWith('npm-cli.js')) {
        args = args.concat(process.argv.slice(2))
    } else {
        // pnpm or other
        args = args.concat(process.argv.slice(2))
    }

    const child = spawn(electron as any, args, { stdio: ['pipe', 'inherit', 'inherit'] })
    electronProcess = child
    child.once('error', error => {
        console.error(error)
        shutdown(1)
    })
    child.once('exit', code => {
        electronProcess = null
        if (!child.killed) shutdown(code ?? 1)
    })
}

function stopElectron(): Promise<void> {
    const child = electronProcess
    if (!child?.pid) return Promise.resolve()
    return new Promise(resolve => {
        const timeout = setTimeout(() => child.kill('SIGKILL'), 4000)
        child.once('exit', () => {
            clearTimeout(timeout)
            resolve()
        })
        if (!child.killed) child.kill()
    })
}

async function shutdown(code: number) {
    if (stopping) return
    stopping = true
    await Promise.all([
        stopElectron(),
        rendererServer?.stop(),
        mainCompiler && new Promise<void>(resolve => mainCompiler.close(() => resolve()))
    ])
    process.exit(code)
}

function greeting() {
    const cols = process.stdout.columns
    let text = ''

    if (cols > 104) text = 'nya~'
    else if (cols > 76) text = 'electron-|vue'
    else text = ''

    if (text) {
        say(text, {
            colors: ['yellow'],
            font: 'simple3d',
            space: false
        })
    } else {
        console.log(chalk.yellow.bold('\n  electron-vue'))
    }
    console.log(chalk.blue('  getting ready...') + '\n')
}

async function init() {
    greeting()
    process.on('SIGINT', () => shutdown(0))
    process.on('SIGTERM', () => shutdown(0))
    process.on('SIGHUP', () => shutdown(0))

    try {
        await Promise.all([startRenderer(), startMain()])
        startElectron()
    } catch (err) {
        console.error(err)
        await shutdown(1)
    }
}

init()
