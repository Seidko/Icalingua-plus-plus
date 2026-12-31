import path from 'path'
import { Configuration } from '@rspack/core'
import { dependencies } from '../package.json'

const isProduction = process.env.NODE_ENV === 'production'

const mainConfig: Configuration = {
    entry: {
        main: path.join(__dirname, '../src/main/index.ts'),
        groupPhotoPreload: path.join(__dirname, '../static/groupPhotoPreload.js'),
        dbWorker: path.join(__dirname, '../../packages/storageProviders/DBWorkerEntry.ts')
    },
    externals: [
        ...Object.keys(dependencies || {}),
        // ws 和 systeminformation 在运行时按平台探测这些可选原生模块，自带回退逻辑。
        'bufferutil',
        'utf-8-validate',
        'osx-temperature-sensor',
        'macos-temperature-sensor'
    ],
    module: {
        rules: [
            { test: /groupPhoto\.css$/, type: 'asset/source' },
            {
                test: /\.ts$/,
                exclude: /node_modules/,
                loader: 'builtin:swc-loader',
                options: {
                    jsc: {
                        parser: {
                            syntax: 'typescript'
                        },
                        target: 'es2022'
                    }
                },
                type: 'javascript/auto'
            },
            {
                test: /\.node$/,
                use: 'node-loader'
            }
        ]
    },
    output: {
        filename: '[name].js',
        library: {
            type: 'commonjs2'
        },
        path: path.join(__dirname, '../dist/electron')
    },
    plugins: [],
    resolve: {
        extensions: ['.js', '.ts', '.json', '.node']
    },
    target: 'electron-main',
    mode: isProduction ? 'production' : 'development',
    devtool: isProduction ? false : 'source-map',
    node: {
        __dirname: false,
        __filename: false
    }
}

export default mainConfig
