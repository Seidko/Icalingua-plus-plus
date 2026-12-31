import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type DatabaseUpgradeProgress from '@icalingua/types/DatabaseUpgradeProgress'
import Room from '@icalingua/types/Room'
import Message from '@icalingua/types/Message'
import { MessagePagination } from '@icalingua/types/MessagePage'
import SQLStorageProvider from './SQLStorageProvider'
import { createRecentPrivateMessageDeduplicator, getPrivateMessageDedupInfo } from './MessageId'

// Run SQLite in-process so tests can inspect the same database connection.
const createProvider = (id: string, dataPath: string) =>
    new SQLStorageProvider(
        id,
        'sqlite3',
        { dataPath },
        (error) => {
            throw error
        },
        false,
        true,
    )

test('SQL upgrades clear the final progress event and stay idle on reconnect', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-upgrade-'))
    const provider = createProvider('upgrade', directory)
    const events: DatabaseUpgradeProgress[] = []
    provider.onUpgradeProgress = (progress) => events.push(progress)
    try {
        await provider.connect()
        assert.deepEqual(events, [])
        await provider.db.schema.alterTable('messages', (table) => table.dropColumn('emoji_reactions'))
        await provider.db.schema.alterTable('rooms', (table) => table.dropColumn('notifyMode'))
        await provider.db('dbVersion').update({ dbVersion: 25 })

        await provider.connect()
        assert.equal((await provider.db('dbVersion').first()).dbVersion, 27)
        assert.ok(await provider.db.schema.hasColumn('messages', 'emoji_reactions'))
        assert.ok(await provider.db.schema.hasColumn('rooms', 'notifyMode'))
        assert.deepEqual(events, [
            { active: true, step: 0, total: 2, message: '正在升级数据库...' },
            { active: true, step: 1, total: 2, message: '升级数据库 v25 → v26' },
            { active: true, step: 2, total: 2, message: '升级数据库 v26 → v27' },
            { active: false, step: 0, total: 0, message: '' },
        ])

        events.length = 0
        await provider.connect()
        assert.deepEqual(events, [])
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

test('a failed SQL upgrade clears progress, reports the failure and permits a retry', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-upgrade-failure-'))
    const provider = createProvider('failure', directory)
    const events: DatabaseUpgradeProgress[] = []
    const errors: unknown[] = []
    provider.errorHandle = (error: unknown) => errors.push(error)
    provider.onUpgradeProgress = (progress) => events.push(progress)
    try {
        await provider.connect()
        await provider.db('dbVersion').update({ dbVersion: 26 })
        await provider.db.raw(`CREATE TRIGGER failUpgrade BEFORE UPDATE ON dbVersion
            BEGIN SELECT RAISE(ABORT, 'upgrade interrupted'); END`)

        await assert.rejects(provider.connect(), /upgrade interrupted/)
        assert.equal(errors.length, 1)
        assert.equal((await provider.db('dbVersion').first()).dbVersion, 26)
        assert.equal(events.at(-2)?.active, true)
        assert.deepEqual(events.at(-1), { active: false, step: 0, total: 0, message: '' })

        await provider.db.raw('DROP TRIGGER failUpgrade')
        events.length = 0
        await provider.connect()
        assert.equal((await provider.db('dbVersion').first()).dbVersion, 27)
        assert.equal(events.at(-1)?.active, false)
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

test('SQLite worker searches the primary database across updates, migration batches and deletes', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-search-'))
    const provider = new SQLStorageProvider('worker', 'sqlite3', { dataPath: directory })
    try {
        await provider.connect()
        const messages = Array.from({ length: 201 }, (_, i) => ({
            _id: `row-${i}`,
            time: 1000 + i,
            content: '<IcalinguaAt qq=42>Alice%20Chen</IcalinguaAt>',
            senderId: 42,
            username: 'sender',
        }))
        await provider.addMessages(-1, messages)
        await provider.migrateLegacyAtMessages()
        assert.equal((await provider.searchMessages(-1, 'Alice Chen', 0, 250)).length, messages.length)
        await provider.updateMessage(-1, 'row-0', { content: 'Marker !%_ 中文' })
        const results = await provider.searchMessages(-1, 'marker !%_', 0, 10)
        assert.deepEqual(
            results.map((message) => message._id),
            ['row-0'],
        )
        assert.deepEqual(await provider.removeMessages(-1, ['row-0']), ['row-0'])
        assert.deepEqual(await provider.searchMessages(-1, '中文', 0, 10), [])
        const databases = fs.readdirSync(path.join(directory, 'databases')).filter((name) => name.endsWith('.db'))
        assert.deepEqual(databases, ['eqqworker.db'])
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

test('search cursors preserve equal-time matches and skip newly inserted results above the cursor', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-search-cursor-'))
    const provider = createProvider('search-cursor-test', directory)
    const message = (_id: string, time: number, senderId = 7) => ({
        _id,
        time,
        senderId,
        content: 'needle',
        username: 'sender',
    })

    try {
        await provider.connect()
        await provider.addMessages(-1, [
            message('newest', 180),
            message('outside date range', 90),
            message('different sender', 170, 8),
        ])
        const equalTimeMessages = Array.from({ length: 25 }, (_, i) =>
            message(`tie-${String(i).padStart(2, '0')}`, 150),
        )
        await provider.addMessages(-1, equalTimeMessages.slice(0, 12))
        await provider.addMessages(-2, [...equalTimeMessages.slice(12), message('oldest', 100)])

        const first = await provider.searchMessages(0, 'needle', 0, 20, '7', 100, 200)
        const last = first[first.length - 1]
        const cursor = { time: last.time, id: last._id, roomId: last.roomId, offset: first.length }
        const expected = [
            ...equalTimeMessages
                .slice(0, 6)
                .reverse()
                .map(({ _id }) => _id),
            'oldest',
        ]
        assert.equal(first.length, 20)
        assert.equal(cursor.time, 150)
        const legacySecond = await provider.searchMessages(0, 'needle', 20, 20, '7', 100, 200)
        assert.deepEqual(
            legacySecond.map(({ _id }) => _id),
            expected,
        )

        await provider.addMessage(-1, message('arrived after first page', 190))
        const second = await provider.searchMessages(0, 'needle', cursor, 20, '7', 100, 200)
        assert.deepEqual(
            second.map(({ _id }) => _id),
            expected,
        )
        assert.deepEqual(
            second.map(({ roomId }) => roomId),
            [-1, -1, -1, -1, -1, -1, -2],
        )
        const dateOnly = await provider.searchMessages(0, '', cursor, 20, '7', 100, 200)
        assert.deepEqual(
            dateOnly.map(({ _id }) => _id),
            expected,
        )
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

test('search preserves undated legacy rows at the end of a cursor page', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-search-undated-'))
    const provider = createProvider('search-undated-test', directory)
    const message = (_id: string, time?: number) => ({ _id, time, senderId: 7, content: 'needle', username: 'sender' })
    try {
        await provider.connect()
        await provider.addMessages(-1, [message('newest', 200), message('older', 100), message('zero', 0)])
        await provider.addMessages(-2, [message('undated-1'), message('undated-2')])

        const cursor = { time: 200, id: 'newest', roomId: -1, offset: 1 }
        const page = await provider.searchMessages(0, 'needle', cursor, 3, '7')
        const legacy = await provider.searchMessages(0, 'needle', 1, 3, '7')
        assert.deepEqual(page, legacy)
        assert.deepEqual(
            page.map(({ _id }) => _id),
            ['older', 'zero', 'undated-2'],
        )
        const next = await provider.searchMessages(0, 'needle', 4, 3, '7')
        assert.equal(next[0]._id, 'undated-1')

        const dated = await provider.searchMessages(0, 'needle', cursor, 3, '7', 0)
        assert.deepEqual(
            dated.map(({ _id }) => _id),
            ['older', 'zero'],
        )
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

test('filtered histories preserve the full results with cursor and legacy offset pagination', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-history-cursor-'))
    const provider = createProvider('history-cursor-test', directory)
    const monthEnd = Date.UTC(2026, 10, 1) - 1
    const attachment = { type: 'image/png', url: 'image.png' }
    const message = (_id: string, time?: number, senderId = 7, files = [attachment]): Message => ({
        _id,
        time,
        senderId,
        files,
        content: 'message',
        username: 'sender',
    })

    const readAll = async (
        roomId: number,
        pageSize: number,
        fetch: (page: MessagePagination) => Promise<Message[]>,
        ascending = false,
        useCursor = false,
    ) => {
        let count = 0
        let page: MessagePagination = 0
        const messages: Message[] = []
        for (let i = 0; i < 10; i++) {
            const next = await fetch(page)
            count += next.length
            const oldest = ascending ? next[0] : next[next.length - 1]
            if (ascending) messages.unshift(...next)
            else messages.push(...next)
            if (next.length < pageSize) return messages
            page =
                useCursor && oldest.time
                    ? { time: oldest.time, id: oldest._id, roomId: roomId || oldest.roomId, offset: count }
                    : count
        }
        assert.fail('pagination did not terminate')
    }

    try {
        await provider.connect()
        const ties = (prefix: string) =>
            Array.from({ length: 43 }, (_, i) => message(`${prefix}-${String(i).padStart(2, '0')}`, monthEnd))
        await provider.addMessages(-1, [
            ...ties('group-one'),
            message('after-month', monthEnd + 1),
            message('two-pictures', monthEnd - 1, 7, [attachment, attachment]),
            message('other-sender', monthEnd - 2, 9),
            { ...message('legacy-file-only', monthEnd - 3, 7, []), file: attachment },
            message('undated'),
        ])
        await provider.addMessages(-2, ties('group-two'))
        await provider.addMessages(
            3,
            Array.from({ length: 1100 }, (_, i) => message(`private-${i}`, monthEnd)),
        )

        for (const roomId of [0, -1]) {
            const fetch = (page: MessagePagination) => provider.fetchMessagesBySender(roomId, '7', page, 20, monthEnd)
            const offsetRows = await readAll(roomId, 20, fetch, true)
            const cursorRows = await readAll(roomId, 20, fetch, true, true)
            assert.deepEqual(cursorRows, offsetRows)
            assert.equal(cursorRows.length, roomId === 0 ? 88 : 45)
            assert.equal(new Set(cursorRows.map((row) => row._id)).size, cursorRows.length)
            assert.equal(cursorRows[0]._id, 'legacy-file-only')
            if (roomId === 0) assert.equal(Number(cursorRows[0].roomId), -1)
        }
        const sparse = await provider.fetchMessagesBySender(0, '9', 0, 20, monthEnd)
        assert.deepEqual(
            sparse.map((row) => row._id),
            ['other-sender'],
        )

        for (const endTime of [monthEnd, undefined]) {
            const fetch = (page: MessagePagination) => provider.fetchImageMessages(-1, page, 30, endTime)
            const offsetRows = await readAll(-1, 30, fetch)
            const cursorRows = await readAll(-1, 30, fetch, false, true)
            assert.deepEqual(cursorRows, offsetRows)
            assert.equal(cursorRows.length, endTime === undefined ? 47 : 45)
            assert.equal(cursorRows.find((row) => row._id === 'two-pictures').files.length, 2)
            assert.equal(
                cursorRows.some((row) => row._id === 'legacy-file-only'),
                false,
            )
            assert.equal(
                cursorRows.some((row) => row._id === 'undated'),
                endTime === undefined,
            )
        }
        const cursorAfterMonth = { time: monthEnd + 1, id: 'after-month', roomId: -1, offset: 1 }
        assert.deepEqual(
            await provider.fetchImageMessages(-1, cursorAfterMonth, 30, monthEnd),
            await provider.fetchImageMessages(-1, 0, 30, monthEnd),
        )
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

test('synchronizes Bridge snapshots in batches and skips unchanged rows', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-bridge-snapshot-'))
    const provider = createProvider('bridge-snapshot-test', directory)
    try {
        await provider.connect()
        const rooms = Array.from({ length: 51 }, (_, index) => ({
            roomId: -(index + 1),
            roomName: `群 ${index}`,
            index: 0,
            unreadCount: 1,
            priority: 3,
            utime: index,
            users: [],
            lastMessage: { content: 'last message' },
            _id: 'MongoDB metadata',
        })) as unknown as Room[]
        const chatGroup = { name: 'group', index: 0, rooms: [-1], includeAllPersonal: true }
        await provider.syncBridgeSnapshot({ rooms, chatGroups: [chatGroup] })
        assert.equal((await provider.getAllRooms()).length, rooms.length)
        assert.deepEqual(await provider.getAllChatGroups(), [chatGroup])

        await provider.updateRoom(-1, { downloadPath: 'local path' })
        await provider.db.raw('CREATE TABLE roomUpdates (roomId TEXT)')
        await provider.db.raw(
            'CREATE TRIGGER countRoomUpdates AFTER UPDATE ON rooms BEGIN INSERT INTO roomUpdates VALUES (NEW.roomId); END',
        )
        await provider.syncBridgeSnapshot({ rooms, chatGroups: [chatGroup] })
        assert.deepEqual(await provider.db('roomUpdates'), [])

        await provider.syncBridgeSnapshot({ rooms: [{ ...rooms[0], unreadCount: 0, at: false, atMessageId: null }] })
        const updated = await provider.getRoom(-1)
        assert.equal(updated.unreadCount, 0)
        assert.equal(updated.at, false)
        assert.equal(updated.downloadPath, 'local path')
        assert.deepEqual(await provider.db('roomUpdates'), [{ roomId: '-1' }])
        assert.equal((await provider.getAllRooms()).length, rooms.length)
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

test('does not auto-migrate legacy At messages and supports manual migration', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-legacy-at-'))
    const progresses: Array<{ active: boolean; step: number; total: number; message: string }> = []
    const provider = createProvider('legacy-at-test', directory)
    provider.onUpgradeProgress = (progress) => progresses.push(progress)

    try {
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
        assert.equal(await provider.db('dbMetadata').where('name', 'messageAtMarkupVersion').first(), undefined)

        await provider.migrateLegacyAtMessages()
        const metadata = await provider.db('dbMetadata').where('name', 'messageAtMarkupVersion').first()

        const version = await provider.db('dbVersion').first()
        assert.equal(Number(version?.dbVersion), 27)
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

test('getMessage and fetchMessagesAround resolve equivalent Milky group and private message IDs', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-milky-id-'))
    const provider = createProvider('milky-id-test', directory)

    const encodeGroupId = (groupId: number, senderId: number, seq: number, time = 0) => {
        const buf = Buffer.alloc(21)
        buf.writeUInt32BE(groupId >>> 0, 0)
        buf.writeUInt32BE(senderId >>> 0, 4)
        buf.writeUInt32BE(seq >>> 0, 8)
        buf.writeUInt32BE(0, 12)
        buf.writeUInt32BE(time >>> 0, 16)
        buf.writeUInt8(1, 20)
        return buf.toString('base64')
    }

    const encodePrivateId = (peerId: number, seq: number, isSelf: boolean, time = 0) => {
        const buf = Buffer.alloc(17)
        buf.writeUInt32BE(peerId >>> 0, 0)
        buf.writeUInt32BE(seq >>> 0, 4)
        buf.writeUInt32BE(0, 8)
        buf.writeUInt32BE(time >>> 0, 12)
        buf.writeUInt8(isSelf ? 1 : 0, 16)
        return buf.toString('base64')
    }

    try {
        await provider.connect()

        const realGroupId = encodeGroupId(10001, 20002, 500)
        const replyGroupId = encodeGroupId(10001, 0, 500)
        await provider.addMessages(-10001, [
            { _id: encodeGroupId(10001, 20002, 499), time: 1000, senderId: 20002, content: 'before', username: 'u' },
            { _id: realGroupId, time: 2000, senderId: 20002, content: 'target-group', username: 'u' },
            { _id: encodeGroupId(10001, 20002, 501), time: 3000, senderId: 20002, content: 'after', username: 'u' },
        ])

        const foundGroup = await provider.getMessage(-10001, replyGroupId)
        assert.equal(foundGroup?._id, realGroupId)
        const groupAround = await provider.fetchMessagesAround(-10001, replyGroupId, 1, 1)
        assert.deepEqual(
            groupAround.map((m) => m.content),
            ['before', 'target-group', 'after'],
        )

        const realPrivateId = encodePrivateId(30003, 700, true)
        const replyPrivateId = encodePrivateId(30003, 700, false)
        await provider.addMessages(30003, [
            {
                _id: encodePrivateId(30003, 699, false),
                time: 1000,
                senderId: 30003,
                content: 'p-before',
                username: 'f',
            },
            { _id: realPrivateId, time: 2000, senderId: 99999, content: 'p-target', username: 'You' },
            { _id: encodePrivateId(30003, 701, false), time: 3000, senderId: 30003, content: 'p-after', username: 'f' },
        ])

        const foundPrivate = await provider.getMessage(30003, replyPrivateId)
        assert.equal(foundPrivate?._id, realPrivateId)
        const privateAround = await provider.fetchMessagesAround(30003, replyPrivateId, 1, 1)
        assert.deepEqual(
            privateAround.map((m) => m.content),
            ['p-before', 'p-target', 'p-after'],
        )
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

const encodeTestC2CId = (peerId: number, seq: number, random: number, time: number, flag: number): string => {
    const buf = Buffer.alloc(17)
    buf.writeUInt32BE(peerId >>> 0, 0)
    buf.writeUInt32BE(seq >>> 0, 4)
    buf.writeUInt32BE(random >>> 0, 8)
    buf.writeUInt32BE(time >>> 0, 12)
    buf.writeUInt8(flag & 0xff, 16)
    return buf.toString('base64')
}

const encodeTestGroupId = (
    groupId: number,
    senderId: number,
    seq: number,
    random: number,
    time: number,
    pkt = 1,
): string => {
    const buf = Buffer.alloc(21)
    buf.writeUInt32BE(groupId >>> 0, 0)
    buf.writeUInt32BE(senderId >>> 0, 4)
    buf.writeUInt32BE(seq >>> 0, 8)
    buf.writeUInt32BE(random >>> 0, 12)
    buf.writeUInt32BE(time >>> 0, 16)
    buf.writeUInt8(pkt & 0xff, 20)
    return buf.toString('base64')
}

test('private C2C message deduplicator suppresses 1s drift but preserves distinct, Milky, and expired entries', () => {
    const t0 = 1795958282
    const syncId = encodeTestC2CId(1437933815, 9897, 600911420, t0, 1)
    const sendEchoId = encodeTestC2CId(1437933815, 9897, 600911420, t0 + 1, 1)
    const beyondDriftId = encodeTestC2CId(1437933815, 9897, 600911420, t0 + 6, 1)
    const diffRandomId = encodeTestC2CId(1437933815, 9897, 600911421, t0 + 1, 1)
    const diffSeqId = encodeTestC2CId(1437933815, 9898, 600911420, t0 + 1, 1)
    const diffFlagId = encodeTestC2CId(1437933815, 9897, 600911420, t0 + 1, 0)
    const milkyId = encodeTestC2CId(1437933815, 9897, 0, 0, 1)
    const groupId = encodeTestGroupId(10001, 762300446, 123, 456, t0)

    assert.deepEqual(getPrivateMessageDedupInfo(syncId), {
        key: '1437933815:9897:600911420:1',
        time: t0,
    })
    assert.equal(getPrivateMessageDedupInfo(milkyId), null)
    assert.equal(getPrivateMessageDedupInfo(groupId), null)

    const dedup = createRecentPrivateMessageDeduplicator(1000, 100)
    assert.equal(dedup.claim(syncId, 10_000), true)
    assert.equal(dedup.claim(sendEchoId, 10_100), false)
    assert.equal(dedup.claim(beyondDriftId, 10_100), true)
    assert.equal(dedup.claim(diffRandomId, 10_100), true)
    assert.equal(dedup.claim(diffSeqId, 10_100), true)
    assert.equal(dedup.claim(diffFlagId, 10_100), true)
    assert.equal(dedup.claim(milkyId, 10_100), true)
    assert.equal(dedup.claim(milkyId, 10_100), true)
    assert.equal(dedup.claim(groupId, 10_100), true)
    assert.equal(dedup.claim(groupId, 10_100), true)

    // After TTL expires, the same key can be claimed again
    const freshDedup = createRecentPrivateMessageDeduplicator(1000, 100)
    assert.equal(freshDedup.claim(syncId, 10_000), true)
    assert.equal(freshDedup.claim(sendEchoId, 11_001), true)
})

test('SQLStorageProvider deduplicates time-drifted C2C messages in addMessage and addMessages', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-c2c-dedup-'))
    const provider = createProvider('c2c-dedup-test', directory)

    try {
        await provider.connect()
        const roomId = 1437933815
        const t1 = 1795958282
        const id1a = encodeTestC2CId(roomId, 9897, 600911420, t1, 1)
        const id1b = encodeTestC2CId(roomId, 9897, 600911420, t1 + 1, 1)

        await provider.addMessage(roomId, {
            _id: id1a,
            senderId: 762300446,
            username: '北原七七',
            content: '额度锐减中...',
            time: t1 * 1000,
            timestamp: '21:18:02',
            files: [],
        } as any)
        await provider.addMessage(roomId, {
            _id: id1b,
            senderId: 762300446,
            username: 'You',
            content: '额度锐减中...',
            time: (t1 + 1) * 1000,
            timestamp: '21:18:03',
            files: [],
        } as any)

        // Batch containing drifted pair + distinct message + Milky message (time=0)
        const t2 = 1795958287
        const id2b = encodeTestC2CId(roomId, 9898, 445954575, t2 + 1, 1)
        const id2a = encodeTestC2CId(roomId, 9898, 445954575, t2, 1)
        const id3 = encodeTestC2CId(roomId, 9907, 4285823008, t2 + 3, 1)
        const milkyId = encodeTestC2CId(roomId, 9908, 0, 0, 1)

        await provider.addMessages(roomId, [
            {
                _id: id2b,
                senderId: 762300446,
                username: 'You',
                content: '四个任务在跑',
                time: (t2 + 1) * 1000,
                timestamp: '21:18:08',
                files: [],
            } as any,
            {
                _id: id2a,
                senderId: 762300446,
                username: '北原七七',
                content: '四个任务在跑',
                time: t2 * 1000,
                timestamp: '21:18:07',
                files: [],
            } as any,
            {
                _id: id3,
                senderId: 762300446,
                username: 'You',
                content: '我的天啊',
                time: (t2 + 3) * 1000,
                timestamp: '21:18:10',
                files: [],
            } as any,
            {
                _id: milkyId,
                senderId: 762300446,
                username: 'You',
                content: 'milky msg',
                time: (t2 + 4) * 1000,
                timestamp: '21:18:11',
                files: [],
            } as any,
        ])

        const rows = await provider.db('messages').where('roomId', roomId).orderBy('time', 'asc')
        assert.deepEqual(
            rows.map((r: any) => r._id),
            [id1a, id2a, id3, milkyId],
        )
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

test('removeMessages deletes normal, recalled, system and time-drifted messages and updates search results', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-remove-'))
    const provider = createProvider('test', directory)
    const roomId = 3456789012

    try {
        await provider.connect()
        await provider.addRoom({
            roomId,
            roomName: 'Remove Test',
            index: 0,
            unreadCount: 0,
            priority: 3,
            utime: 1000,
            lastMessage: { content: 'keep', timestamp: '10:04', username: 'U' },
        } as any)
        const t = 1795959000
        const driftedId = encodeTestC2CId(roomId, 1001, 2002, t, 1)
        const driftedLookupId = encodeTestC2CId(roomId, 1001, 2002, t + 1, 1)

        await provider.addMessages(roomId, [
            {
                _id: 'normal-1',
                senderId: 101,
                username: 'Alice',
                content: 'remove-me-normal',
                time: 1000,
                timestamp: '10:00',
                files: [],
            } as any,
            {
                _id: 'recalled-1',
                senderId: 101,
                username: 'Alice',
                content: 'remove-me-recalled',
                deleted: true,
                time: 2000,
                timestamp: '10:01',
                files: [],
            } as any,
            {
                _id: 'system-1',
                senderId: 0,
                username: '',
                content: 'remove-me-system',
                system: true,
                time: 3000,
                timestamp: '10:02',
                files: [],
            } as any,
            {
                _id: driftedId,
                senderId: 101,
                username: 'Alice',
                content: 'remove-me-drifted',
                time: t * 1000,
                timestamp: '10:03',
                files: [],
            } as any,
            {
                _id: 'keep-1',
                senderId: 102,
                username: 'Bob',
                content: 'keep-this-message',
                time: t * 1000 + 5000,
                timestamp: '10:04',
                files: [],
            } as any,
        ])

        const removed = await provider.removeMessages(roomId, ['normal-1', 'recalled-1', 'system-1', driftedLookupId])
        assert.deepEqual(removed.sort(), [driftedId, 'normal-1', 'recalled-1', 'system-1'].sort())

        const remaining = await provider.fetchMessages(roomId, {}, 20)
        assert.deepEqual(
            remaining.map((m) => m._id),
            ['keep-1'],
        )
        assert.equal(await provider.getMessage(roomId, 'normal-1'), null)
        assert.equal(await provider.getMessage(roomId, 'recalled-1'), null)
        assert.equal(await provider.getMessage(roomId, 'system-1'), null)

        const searchAfter = await provider.searchMessages(roomId, 'remove-me', 0, 20)
        assert.equal(searchAfter.length, 0)
        const searchKeep = await provider.searchMessages(roomId, 'keep-this', 0, 20)
        assert.equal(searchKeep.length, 1)
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})

test('getMessage resolves Milky IDs carrying time hints in O(1) and keeps time=0 fallback bounded without offset', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'icalingua-sql-milky-bounded-'))
    const provider = createProvider('milky-bounded-test', directory)

    try {
        await provider.connect()

        const baseTimeSec = 1796000000
        // 1) Milky time=0 存储，DB time 故意偏离 lookupTime 超过 ±5s，验证精确候选 O(1) 命中
        const storedGroupMilkyId = encodeTestGroupId(20001, 10001, 801, 0, 0)
        const lookupGroupWithFarTime = encodeTestGroupId(20001, 10001, 801, 0, baseTimeSec + 60)

        // 2) Milky time=0 存储，查找 ID 缺 senderId=0 但携带真实时间，验证 ±5s 时间窗命中
        const storedGroupZeroSenderTarget = encodeTestGroupId(20001, 10002, 802, 0, 0)
        const lookupGroupZeroSenderWithTime = encodeTestGroupId(20001, 0, 802, 0, baseTimeSec)

        // 3) oicq 存储 (random!=0, time!=0)，用 Milky 带时间戳 ID 查找，验证跨协议时间窗命中
        const storedGroupOicqId = encodeTestGroupId(20001, 10003, 803, 123456, baseTimeSec)
        const lookupGroupMilkyForOicq = encodeTestGroupId(20001, 10003, 803, 0, baseTimeSec + 1)

        await provider.addMessages(-20001, [
            {
                _id: storedGroupMilkyId,
                time: baseTimeSec * 1000,
                senderId: 10001,
                content: 'group-milky-exact-candidate',
                username: 'u1',
            },
            {
                _id: storedGroupZeroSenderTarget,
                time: baseTimeSec * 1000,
                senderId: 10002,
                content: 'group-milky-time-window',
                username: 'u2',
            },
            {
                _id: storedGroupOicqId,
                time: baseTimeSec * 1000,
                senderId: 10003,
                content: 'group-oicq-time-window',
                username: 'u3',
            },
        ])

        assert.equal((await provider.getMessage(-20001, lookupGroupWithFarTime))?._id, storedGroupMilkyId)
        assert.equal(
            (await provider.getMessage(-20001, lookupGroupZeroSenderWithTime))?._id,
            storedGroupZeroSenderTarget,
        )
        assert.equal((await provider.getMessage(-20001, lookupGroupMilkyForOicq))?._id, storedGroupOicqId)

        // 私聊场景：Milky time=0 存储，DB time 偏离 ±5s 且 self 标志不同；以及 oicq 存储被 Milky 带时间戳（self 不同）命中
        const storedPrivateMilkyId = encodeTestC2CId(40001, 901, 0, 0, 1)
        const lookupPrivateFarTimeFlipped = encodeTestC2CId(40001, 901, 0, baseTimeSec + 60, 0)
        const storedPrivateOicqId = encodeTestC2CId(40001, 902, 654321, baseTimeSec, 1)
        const lookupPrivateMilkyForOicq = encodeTestC2CId(40001, 902, 0, baseTimeSec + 1, 0)

        await provider.addMessages(40001, [
            {
                _id: storedPrivateMilkyId,
                time: baseTimeSec * 1000,
                senderId: 99999,
                content: 'private-milky-exact-candidate',
                username: 'You',
            },
            {
                _id: storedPrivateOicqId,
                time: baseTimeSec * 1000,
                senderId: 99999,
                content: 'private-oicq-time-window',
                username: 'You',
            },
        ])

        assert.equal((await provider.getMessage(40001, lookupPrivateFarTimeFlipped))?._id, storedPrivateMilkyId)
        assert.equal((await provider.getMessage(40001, lookupPrivateMilkyForOicq))?._id, storedPrivateOicqId)

        // 4) 缺失的 time=0 Milky ID：监听所有 SQL，断言零 offset 查询且带 senderId 过滤
        const executedQueries: Array<{ sql: string; bindings: unknown[] }> = []
        const onQuery = (query: { sql?: string; bindings?: unknown[] }) => {
            executedQueries.push({ sql: String(query.sql || ''), bindings: query.bindings || [] })
        }
        provider.db.on('query', onQuery)
        try {
            const missingGroupWithSender = encodeTestGroupId(20001, 10099, 9999, 0, 0)
            assert.equal(await provider.getMessage(-20001, missingGroupWithSender), null)

            const fallbackQueries = executedQueries.filter((q) => /limit\s+\?/i.test(q.sql) && /order by/i.test(q.sql))
            assert.equal(fallbackQueries.length, 1)
            assert.equal(
                executedQueries.some((q) => /\boffset\b/i.test(q.sql)),
                false,
            )
            assert.ok(/senderId/i.test(fallbackQueries[0].sql))
            assert.ok(fallbackQueries[0].bindings.includes('10099'))

            executedQueries.length = 0
            const missingPrivateNoTime = encodeTestC2CId(40001, 9999, 0, 0, 0)
            assert.equal(await provider.getMessage(40001, missingPrivateNoTime), null)
            assert.equal(
                executedQueries.some((q) => /\boffset\b/i.test(q.sql)),
                false,
            )
            const privateFallbackQueries = executedQueries.filter(
                (q) => /limit\s+\?/i.test(q.sql) && /order by/i.test(q.sql),
            )
            assert.equal(privateFallbackQueries.length, 1)
        } finally {
            provider.db.off('query', onQuery)
        }
    } finally {
        await provider.close()
        fs.rmSync(directory, { recursive: true, force: true })
    }
})
