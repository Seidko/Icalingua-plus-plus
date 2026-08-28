import assert from 'node:assert/strict'
import test from 'node:test'
import {
    containsLegacyAtContent,
    migrateLegacyAtContent,
    runLegacyAtMigration,
    tryMigrateLegacyAtMessage,
    tryMigrateLegacyAtContent,
} from './LegacyAtMigration'

test('migrates URI-encoded legacy At markup into XML-escaped IcaAt markup', () => {
    assert.equal(
        migrateLegacyAtContent('before <IcalinguaAt qq=42>Alice%20%26%20Bob</IcalinguaAt> after'),
        'before <IcaAt qq=42>Alice &amp; Bob</IcaAt> after',
    )
    assert.equal(migrateLegacyAtContent('<IcalinguaAt qq=1>%E0%A4</IcalinguaAt>'), '<IcaAt qq=1>%E0%A4</IcaAt>')
    assert.equal(containsLegacyAtContent('<IcalinguaAt qq=42>Alice%20Chen</IcalinguaAt>'), true)
    assert.equal(containsLegacyAtContent('<IcaAt qq=42>Alice Chen</IcaAt>'), false)
})

test('converts malformed old URI content without throwing', () => {
    assert.equal(
        migrateLegacyAtContent('<IcalinguaAt qq=42>Alice%E0%A4%26&lt;</IcalinguaAt>'),
        '<IcaAt qq=42>Alice%E0%A4%26&amp;lt;</IcaAt>',
    )
    assert.equal(
        tryMigrateLegacyAtContent({
            toString: () => {
                throw new Error('bad value')
            },
        }),
        null,
    )
})

test('keeps ordered media offsets aligned after legacy At replacement', () => {
    const legacyMarkup = '<IcalinguaAt qq=42>Alice%20%26%20Bob</IcalinguaAt>'
    const source = `before ${legacyMarkup} after`
    const migrated = tryMigrateLegacyAtMessage({
        content: source,
        file: { order: source.indexOf(' after') },
        files: [{ order: source.indexOf(legacyMarkup) }, { order: source.indexOf(' after') }],
    })

    assert.ok(migrated)
    assert.equal(migrated.content, 'before <IcaAt qq=42>Alice &amp; Bob</IcaAt> after')
    assert.equal((migrated.file as { order: number }).order, migrated.content.indexOf(' after'))
    assert.deepEqual(
        (migrated.files as Array<{ order: number }>).map((file) => file.order),
        [source.indexOf(legacyMarkup), migrated.content.indexOf(' after')],
    )
    assert.equal(migrated.mediaChanged, true)
})

test('keeps media items without order metadata unchanged while shifting ordered items', () => {
    const legacyMarkup = '<IcalinguaAt qq=42>Alice%20%26%20Bob</IcalinguaAt>'
    const source = `${legacyMarkup} tail`
    const files = [{ name: 'ordered-image.png', order: source.indexOf(' tail') }, { name: 'old-image.png' }]
    const migrated = tryMigrateLegacyAtMessage({ content: source, files })

    assert.ok(migrated)
    assert.equal(migrated.mediaChanged, true)
    assert.deepEqual(migrated.files, [
        { name: 'ordered-image.png', order: migrated.content.indexOf(' tail') },
        { name: 'old-image.png' },
    ])
    assert.strictEqual((migrated.files as Array<{ name: string }>)[1], files[1])
})

test('migrates in batches and marks complete', async () => {
    let marked = false
    const batches: number[][] = []
    const progress: boolean[] = []
    await runLegacyAtMigration({
        isClosed: () => false,
        hasCompleted: async () => false,
        countLegacyAt: async () => 1,
        findLegacyAtTimes: async (maxTime) => (maxTime === undefined ? [100] : []),
        migrateBatch: async (times) => {
            batches.push(times)
        },
        markCompleted: async () => {
            marked = true
        },
        reportProgress: (value) => progress.push(value.active),
    })
    assert.deepEqual(batches, [[100]])
    assert.equal(marked, true)
    assert.deepEqual(progress, [true, true, false])
})

test('returns early when migration already completed', async () => {
    let marked = false
    let queries = 0
    await runLegacyAtMigration({
        isClosed: () => false,
        hasCompleted: async () => true,
        findLegacyAtTimes: async () => {
            queries++
            return []
        },
        migrateBatch: async () => undefined,
        markCompleted: async () => {
            marked = true
        },
        reportProgress: () => undefined,
    })
    assert.equal(queries, 0)
    assert.equal(marked, false)
})

test('stops when the provider closes during migration', async () => {
    let closed = false
    let marked = false
    await runLegacyAtMigration({
        isClosed: () => closed,
        hasCompleted: async () => false,
        findLegacyAtTimes: async () => {
            closed = true
            return [100]
        },
        migrateBatch: async () => undefined,
        markCompleted: async () => {
            marked = true
        },
        reportProgress: () => undefined,
    })
    assert.equal(marked, false)
})
