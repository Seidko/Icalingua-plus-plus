import assert from 'node:assert/strict'
import test from 'node:test'
import MongoStorageProvider from './MongoStorageProvider'
import RedisStorageProvider from './RedisStorageProvider'

test('Mongo legacy At migration batches room updates with bulkWrite', async () => {
    const provider = Object.create(MongoStorageProvider.prototype) as any
    const bulkWrites: any[] = []
    let projection: any
    const legacyContent = '<IcalinguaAt qq=42>Alice%20%26%20Bob</IcalinguaAt> tail'
    const migratedContent = '<IcaAt qq=42>Alice &amp; Bob</IcaAt> tail'
    provider.getAllRooms = async () => [{ roomId: -1001 }]
    provider.mdb = {
        collection: () => ({
            find: (_query: any, options: any) => {
                projection = options.projection
                return {
                    toArray: async () => [
                        {
                            _id: 'legacy-1',
                            time: 100,
                            content: legacyContent,
                            files: [{ type: 'image/png', order: legacyContent.indexOf(' tail') }],
                        },
                        { _id: 'new-1', time: 100, content: '<IcaAt qq=42>Alice &amp; Bob</IcaAt>' },
                    ],
                }
            },
            bulkWrite: async (operations: any[]) => {
                bulkWrites.push(operations)
            },
        }),
    }

    await provider.migrateLegacyAtBatch([100])

    assert.equal(bulkWrites.length, 1)
    assert.equal(projection.content, 1)
    assert.equal(projection.file, 1)
    assert.equal(projection.files, 1)
    assert.deepEqual(bulkWrites[0], [
        {
            updateOne: {
                filter: { _id: 'legacy-1', content: legacyContent },
                update: {
                    $set: {
                        content: migratedContent,
                        files: [{ type: 'image/png', order: migratedContent.indexOf(' tail') }],
                    },
                },
            },
        },
    ])
})

test('Redis legacy At migration batches hash updates in one pipeline', async () => {
    const provider = Object.create(RedisStorageProvider.prototype) as any
    const commands: any[] = []
    const legacyContent = '<IcalinguaAt qq=42>Alice%20%26%20Bob</IcalinguaAt> tail'
    const migratedContent = '<IcaAt qq=42>Alice &amp; Bob</IcaAt> tail'
    const legacyMessage = {
        _id: 'legacy-1',
        time: 100,
        content: legacyContent,
        files: [{ type: 'image/png', order: legacyContent.indexOf(' tail') }],
    }
    const newMessage = { _id: 'new-1', time: 100, content: '<IcaAt qq=42>Alice &amp; Bob</IcaAt>' }
    provider.qid = 'eqq:test'
    provider.getAllRooms = async () => [{ roomId: -1001 }]
    provider.redis = {
        hgetall: async () => ({
            'legacy-1': JSON.stringify(legacyMessage),
            'new-1': JSON.stringify(newMessage),
        }),
        pipeline: () => ({
            length: 0,
            hset(...args: any[]) {
                commands.push(args)
                this.length++
                return this
            },
            async exec() {
                return []
            },
        }),
    }

    await provider.migrateLegacyAtBatch([100])

    assert.deepEqual(commands, [
        [
            'eqq:test:msg-1001:messages',
            'legacy-1',
            JSON.stringify({
                ...legacyMessage,
                content: migratedContent,
                files: [{ type: 'image/png', order: migratedContent.indexOf(' tail') }],
            }),
        ],
    ])
})
