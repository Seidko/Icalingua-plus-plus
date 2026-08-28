import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import SQLStorageProvider from './SQLStorageProvider'

test('migrates legacy At messages and records completion', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-legacy-at-'))
    const progresses: Array<{ active: boolean; step: number; total: number; message: string }> = []
    const provider = new SQLStorageProvider(
        'legacy-at-test',
        'sqlite3',
        { dataPath: directory },
        (error) => {
            throw error
        },
        false,
        true, // isWorkerInstance: run directly instead of delegating to a Worker
    ) as any
    provider.onUpgradeProgress = (progress) => progresses.push(progress)

    try {
        // 禁止 connect 里的自动调度，改由测试手动触发，保证时序确定
        provider.legacyAtMigrationStarted = true
        await provider.connect()

        const legacyMessages = Array.from({ length: 600 }, (_, index) => ({
            _id: `legacy-at-message-${String(index).padStart(4, '0')}`,
            time: 100,
            roomId: -1001,
            content: `<IcalinguaAt qq=${42 + index}>Alice%20%26%20Bob</IcalinguaAt>`,
        }))
        for (let offset = 0; offset < legacyMessages.length; offset += 200) {
            await provider.db('messages').insert(legacyMessages.slice(offset, offset + 200))
        }
        const mediaLegacyContent = '<IcalinguaAt qq=9001>Alice%20%26%20Bob</IcalinguaAt> tail'
        await provider.db('messages').insert({
            _id: 'legacy-at-media-message',
            time: 100,
            roomId: -1001,
            content: mediaLegacyContent,
            files: JSON.stringify([{ type: 'image/png', order: mediaLegacyContent.indexOf(' tail') }]),
        })

        provider.legacyAtMigrationStarted = false
        await provider.migrateLegacyAtMessages()

        const metadata = await provider.db('dbMetadata').where('name', 'messageAtMarkupVersion').first()
        const version = await provider.db('dbVersion').first()
        assert.equal(Number(version?.dbVersion), 25)
        assert.equal(metadata?.value, '1')
        const migratedMessageCount = await provider.db('messages').where('time', 100).count({ count: '*' }).first()
        assert.equal(Number(migratedMessageCount?.count), 601)
        const message = await provider.db('messages').where('_id', 'legacy-at-message-0000').first()
        assert.equal(message?.content, '<IcaAt qq=42>Alice &amp; Bob</IcaAt>')
        const lastMessage = await provider.db('messages').where('_id', 'legacy-at-message-0599').first()
        assert.equal(lastMessage?.content, '<IcaAt qq=641>Alice &amp; Bob</IcaAt>')
        const mediaMessage = await provider.db('messages').where('_id', 'legacy-at-media-message').first()
        assert.deepEqual(JSON.parse(mediaMessage?.files), [
            { type: 'image/png', order: '<IcaAt qq=9001>Alice &amp; Bob</IcaAt> tail'.indexOf(' tail') },
        ])
        assert.equal(
            progresses.some((progress) => progress.active),
            true,
        )
        assert.equal(progresses.at(-1)?.active, false)
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})
