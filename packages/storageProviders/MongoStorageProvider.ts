import IgnoreChatInfo from '@icalingua/types/IgnoreChatInfo'
import Message from '@icalingua/types/Message'
import Room from '@icalingua/types/Room'
import ChatGroup from '@icalingua/types/ChatGroup'
import MessagePageOptions, { MessageCursor } from '@icalingua/types/MessagePage'
import StorageProvider from '@icalingua/types/StorageProvider'
import DatabaseUpgradeProgress from '@icalingua/types/DatabaseUpgradeProgress'
import { Db, MongoClient } from 'mongodb'
import { normalizeSearchText } from './MessageSearchIndex'
import { messageIdTime, messageIdsEquivalent } from './MessageId'
import {
    legacyAtMetadataName,
    legacyAtMigrationVersion,
    legacyAtSearchKeyword,
    runLegacyAtMigration,
    tryMigrateLegacyAtMessage,
} from './LegacyAtMigration'

const mongoSearchReadConcurrency = 8

const mapWithConcurrency = async <T, R>(
    values: T[],
    concurrency: number,
    callback: (value: T, index: number) => Promise<R>,
): Promise<R[]> => {
    if (!values.length) return []
    const results = new Array<R>(values.length)
    let nextIndex = 0
    const workers = Array.from({ length: Math.min(values.length, Math.max(1, Math.trunc(concurrency))) }, async () => {
        while (true) {
            const index = nextIndex++
            if (index >= values.length) return
            results[index] = await callback(values[index], index)
        }
    })
    await Promise.all(workers)
    return results
}

export default class MongoStorageProvider implements StorageProvider {
    id: string | number
    connStr: string
    mdb: Db
    private mongoClient: MongoClient
    onUpgradeProgress?: (progress: DatabaseUpgradeProgress) => void
    private legacyAtMigrationStarted = false
    private legacyAtMigrationPromise: Promise<void> | null = null
    private closed = false

    constructor(connStr: string, id: string | number) {
        this.id = id
        this.connStr = connStr
    }

    removeIgnoredChat(id: number): Promise<any> {
        return this.mdb.collection('ignoredChats').deleteOne({ id })
    }

    async getAllRooms(): Promise<Room[]> {
        try {
            return await this.mdb
                .collection<Room>('rooms')
                .find({}, { sort: [['utime', -1]] })
                .toArray()
        } catch (e) {
            return []
        }
    }

    async getAllChatGroups(): Promise<ChatGroup[]> {
        try {
            return await this.mdb
                .collection<ChatGroup>('chatGroups')
                .find({}, { sort: [['index', 1]] })
                .toArray()
        } catch (e) {
            return []
        }
    }

    async connect(): Promise<void> {
        this.mongoClient = await MongoClient.connect(this.connStr)
        this.mdb = this.mongoClient.db('eqq' + this.id)
        await this.mdb.collection('rooms').createIndex('roomId', {
            background: true,
            unique: true,
        })
        await this.mdb.collection('rooms').createIndex(
            { utime: -1 },
            {
                background: true,
            },
        )
        const rooms = await this.getAllRooms()
        await this.repairRoomAtMessageIds(rooms)
        await this.mdb.collection('ignoredChats').createIndex('id', {
            background: true,
            unique: true,
        })
        await this.mdb.collection('chatGroups').createIndex('name', {
            background: true,
            unique: true,
        })
        this.scheduleLegacyAtMigration()
    }

    private async repairRoomAtMessageIds(rooms: Room[]): Promise<void> {
        for (const room of rooms) {
            if (!room.at || room.atMessageId) continue
            try {
                const atMessageId = await this.resolveRecentMessageId(room.roomId, room.unreadCount, true)
                const update: Partial<Room> = atMessageId ? { atMessageId } : { at: false, atMessageId: null }
                Object.assign(room, update)
                await this.updateRoom(room.roomId, update)
            } catch (error) {
                console.error('Failed to repair room atMessageId', room.roomId, error)
            }
        }
    }

    async close(): Promise<void> {
        this.closed = true
        if (this.legacyAtMigrationPromise) await this.legacyAtMigrationPromise
        if (this.mongoClient) {
            await this.mongoClient.close()
        }
    }

    async addMessage(roomId: number, message: Message): Promise<any> {
        try {
            const { _id, ...fields } = message as any
            const result = await this.mdb
                .collection('msg' + roomId)
                .updateOne({ _id: message._id }, { $setOnInsert: fields }, { upsert: true })
            if (!result.upsertedCount) return
            return result
        } catch (error) {}
    }

    async addRoom(room: Room): Promise<any> {
        try {
            const result = await this.mdb.collection('rooms').insertOne(room)
            return result
        } catch (e) {}
    }

    async addChatGroup(chatGroup: ChatGroup): Promise<any> {
        try {
            return await this.mdb.collection('chatGroups').insertOne(chatGroup)
        } catch (e) {}
    }

    async updateMessage(roomId: number, messageId: string | number, message: Partial<Message>): Promise<any> {
        try {
            const collection = this.mdb.collection<any>('msg' + roomId)
            const current = await collection.findOne({ _id: messageId })
            if (!current) return
            const merged = { ...current, ...message } as Message
            const { _id, ...fields } = merged as any
            const result = await collection.updateOne({ _id: current._id }, { $set: fields })
            return result
        } catch (error) {}
    }

    async replaceMessage(roomId: number, messageId: string | number, message: Message): Promise<any> {
        return await this.updateMessage(roomId, messageId, message)
    }

    private compareMessageOrder(left: Message, right: Message): number {
        const timeDifference = Number(left.time || 0) - Number(right.time || 0)
        if (timeDifference) return timeDifference
        const leftId = String(left._id)
        const rightId = String(right._id)
        return leftId < rightId ? -1 : leftId > rightId ? 1 : 0
    }

    private validateMessagePageOptions(options: MessagePageOptions): void {
        if (options?.before && options?.after) throw new Error('Message page cannot use before and after together')
    }

    private async fetchMessagePage(
        roomId: number,
        options: MessagePageOptions,
        limit: number,
        projection?: Record<string, 0 | 1>,
    ): Promise<Message[]> {
        this.validateMessagePageOptions(options)
        const pageSize = Math.max(1, Math.trunc(limit))
        const direction = options?.after ? 1 : -1
        const cursor = options?.before || options?.after
        const collection = this.mdb.collection<any>('msg' + roomId)
        const candidates: Message[] = []

        if (cursor) {
            const cursorId = String(cursor.id)
            const sameTime = (await collection
                .find({ time: cursor.time }, projection ? { projection } : undefined)
                .toArray()) as Message[]
            candidates.push(
                ...sameTime.filter((message) =>
                    options.after ? String(message._id) > cursorId : String(message._id) < cursorId,
                ),
            )
        }

        if (candidates.length < pageSize) {
            const timeQuery = cursor ? { time: { [options.after ? '$gt' : '$lt']: cursor.time } } : {}
            const timeRows = await collection
                .find(timeQuery, { projection: { _id: 0, time: 1 } })
                .sort({ time: direction })
                .limit(pageSize - candidates.length)
                .toArray()
            const times = Array.from(
                new Set(timeRows.map((message) => Number(message.time)).filter((time) => Number.isFinite(time))),
            )
            if (times.length) {
                candidates.push(
                    ...((await collection
                        .find({ time: { $in: times } }, projection ? { projection } : undefined)
                        .toArray()) as Message[]),
                )
            }
        }

        candidates.sort((left, right) => direction * this.compareMessageOrder(left, right))
        const page = candidates.slice(0, pageSize)
        return options?.after ? page : page.reverse()
    }

    async fetchMessages(roomId: number, options: MessagePageOptions, limit: number): Promise<Message[]> {
        return this.fetchMessagePage(roomId, options, limit)
    }

    private async resolveRecentMessageId(roomId: number, unreadCount: number, atOnly: boolean): Promise<string | null> {
        let remaining = Math.max(0, Math.trunc(Number(unreadCount) || 0))
        if (!remaining) return null

        const pageSize = 100
        let options: MessagePageOptions = {}
        while (remaining > 0) {
            const page = await this.fetchMessagePage(roomId, options, pageSize, {
                _id: 1,
                time: 1,
                system: 1,
                at: 1,
            })
            if (!page.length) return null

            for (let index = page.length - 1; index >= 0; index--) {
                const message = page[index]
                if (message.system) continue
                remaining--
                if ((!atOnly && remaining === 0) || (atOnly && message.at)) return String(message._id)
                if (remaining === 0) return null
            }

            if (page.length < pageSize) return null
            const firstMessage = page[0]
            options = { before: { time: Number(firstMessage.time || 0), id: firstMessage._id } }
        }
        return null
    }

    async countUnreadMessagesFrom(roomId: number, messageId: string | number): Promise<number> {
        const target = await this.getMessage(roomId, String(messageId))
        if (!target) return 0

        const targetTime = Number(target.time || 0)
        const targetId = String(target._id)
        const collection = this.mdb.collection<any>('msg' + roomId)
        const [newerCount, sameTimeMessages] = await Promise.all([
            collection.countDocuments({ system: { $ne: true }, time: { $gt: targetTime } }),
            collection
                .find(
                    { system: { $ne: true }, time: targetTime },
                    {
                        projection: {
                            _id: 1,
                        },
                    },
                )
                .toArray(),
        ])
        const sameTimeCount = sameTimeMessages.filter((message) => String(message._id) >= targetId).length
        return Number(newerCount || 0) + sameTimeCount
    }

    async resolveUnreadTargetMessageId(roomId: number, unreadCount: number): Promise<string | null> {
        return this.resolveRecentMessageId(roomId, unreadCount, false)
    }

    /** 按发送者查询消息记录。
     * @param roomId 房间 ID，为 0 时查询所有群（roomId < 0）
     * @param senderId 发送者 ID（字符串）
     */
    async fetchMessagesBySender(roomId: number, senderId: string, skip: number, limit: number): Promise<Message[]> {
        try {
            if (roomId === 0) {
                // 所有群模式：遍历所有群集合
                const rooms = await this.getAllRooms()
                const groupRooms = rooms.filter((r) => r.roomId < 0)
                const roomMessages = await mapWithConcurrency(groupRooms, mongoSearchReadConcurrency, async (room) => {
                    const msgs = await this.mdb
                        .collection<any>('msg' + room.roomId)
                        .find({ senderId: Number(senderId) })
                        .toArray()
                    for (const msg of msgs) {
                        msg.roomId = room.roomId
                    }
                    return msgs as Message[]
                })
                const allMessages = roomMessages.flat()
                allMessages.sort((a, b) => b.time - a.time)
                return allMessages.slice(skip, skip + limit).reverse()
            } else {
                const arr = await this.mdb
                    .collection<any>('msg' + roomId)
                    .find(
                        { senderId: Number(senderId) },
                        {
                            sort: [['time', -1]],
                            skip,
                            limit,
                        },
                    )
                    .toArray()
                return arr.reverse()
            }
        } catch (e) {
            return []
        }
    }

    /** 按关键字搜索消息记录。
     * @param roomId 房间 ID，为 0 时搜索全部会话
     * @param keyword 搜索关键字
     */
    async searchMessages(
        roomId: number,
        keyword: string,
        skip: number,
        limit: number,
        senderId?: string,
        startTime?: number,
        endTime?: number,
    ): Promise<Message[]> {
        try {
            const normalized = normalizeSearchText(keyword)
            const escapedKeyword = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            const query = {
                ...(normalized ? { content: { $regex: escapedKeyword, $options: 'i' } } : {}),
                ...(senderId === undefined ? {} : { senderId: Number(senderId) }),
                ...(startTime === undefined && endTime === undefined
                    ? {}
                    : {
                          time: {
                              ...(startTime === undefined ? {} : { $gte: startTime }),
                              ...(endTime === undefined ? {} : { $lte: endTime }),
                          },
                      }),
            }
            if (roomId !== 0) {
                return await this.mdb
                    .collection<any>('msg' + roomId)
                    .find(query, {
                        sort: [['time', -1]],
                        skip,
                        limit,
                    })
                    .toArray()
            }

            const rooms = await this.getAllRooms()
            const perRoomLimit = skip + limit
            const results = await mapWithConcurrency(rooms, mongoSearchReadConcurrency, async (room) => {
                const messages = await this.mdb
                    .collection<any>('msg' + room.roomId)
                    .find(query, {
                        sort: [['time', -1]],
                        limit: perRoomLimit,
                    })
                    .toArray()
                return messages.map((message) => ({ ...message, roomId: room.roomId })) as Message[]
            })
            return results
                .flat()
                .sort((a, b) => (b.time || 0) - (a.time || 0))
                .slice(skip, skip + limit)
        } catch (e) {
            return []
        }
    }

    async fetchImageMessages(roomId: number, skip: number, limit: number, endTime?: number): Promise<Message[]> {
        const query: any = {
            'files.type': { $regex: /^image\// },
        }
        if (endTime) {
            query.time = { $lte: endTime }
        }
        const arr = await this.mdb
            .collection<any>('msg' + roomId)
            .find(query, {
                sort: [['time', -1]],
                skip,
                limit,
            })
            .toArray()
        return arr
    }

    async removeRoom(roomId: number): Promise<any> {
        try {
            return await this.mdb.collection('rooms').findOneAndDelete({ roomId: roomId })
        } catch (e) {}
    }

    async updateRoom(roomId: number, room: Partial<Room>): Promise<any> {
        try {
            return await this.mdb.collection('rooms').updateOne({ roomId: roomId }, { $set: room })
        } catch (e) {}
    }

    async removeChatGroup(name: string): Promise<any> {
        try {
            return await this.mdb.collection('chatGroups').findOneAndDelete({ name: name })
        } catch (e) {}
    }

    async updateChatGroup(name: string, chatGroup: Partial<ChatGroup>): Promise<any> {
        try {
            return await this.mdb.collection('chatGroups').updateOne({ name: name }, { $set: chatGroup })
        } catch (e) {}
    }

    private messageIdQuery(messageId: string | number): any {
        const candidates: Array<string | number> = [messageId]
        const stringId = String(messageId)
        if (!candidates.includes(stringId)) candidates.push(stringId)
        const numericId = Number(stringId)
        if (Number.isSafeInteger(numericId) && String(numericId) === stringId && !candidates.includes(numericId)) {
            candidates.push(numericId)
        }
        return { _id: { $in: candidates } }
    }

    private async findMessageRecord(roomId: number, messageId: string): Promise<Message | null> {
        const collection = this.mdb.collection<any>('msg' + roomId)
        const exactMessage = await collection.findOne(this.messageIdQuery(messageId))
        if (exactMessage) return exactMessage

        const time = messageIdTime(messageId)
        if (time === null) return null
        const targetTime = time * 1000
        const candidates = await collection
            .find({ time: { $gte: targetTime - 2000, $lte: targetTime + 2000 } })
            .sort({ time: 1 })
            .toArray()
        return candidates.find((candidate) => messageIdsEquivalent(candidate._id, messageId)) || null
    }

    getMessage(roomId: number, messageId: string): Promise<Message> {
        return this.findMessageRecord(roomId, messageId)
    }

    async fetchMessagesAround(roomId: number, messageId: string, before: number, after: number): Promise<Message[]> {
        const targetMsg = await this.findMessageRecord(roomId, messageId)
        if (!targetMsg) return []

        const cursor: MessageCursor = { time: Number(targetMsg.time || 0), id: targetMsg._id }
        const [beforeMessages, afterMessages] = await Promise.all([
            before > 0 ? this.fetchMessages(roomId, { before: cursor }, before) : Promise.resolve([]),
            after > 0 ? this.fetchMessages(roomId, { after: cursor }, after) : Promise.resolve([]),
        ])
        return [...beforeMessages, targetMsg, ...afterMessages]
    }

    async addMessages(roomId: number, messages: Message[]): Promise<any> {
        const uniqueMessages = new Map<string, Message>()
        for (const message of messages) {
            const key = `${typeof message._id}:${String(message._id)}`
            if (!uniqueMessages.has(key)) uniqueMessages.set(key, message)
        }
        const messagesToInsert = Array.from(uniqueMessages.values())
        if (!messagesToInsert.length) return
        let result: any
        let writeError: any
        try {
            result = await this.mdb.collection('msg' + roomId).bulkWrite(
                messagesToInsert.map((message) => {
                    const { _id, ...fields } = message as any
                    return {
                        updateOne: {
                            filter: { _id: message._id },
                            update: { $setOnInsert: fields },
                            upsert: true,
                        },
                    }
                }),
                { ordered: false },
            )
        } catch (error) {
            writeError = error
            result = (error as any)?.result
        }
        const insertedMessages = Object.keys(result?.upsertedIds || {}).map((index) => messagesToInsert[Number(index)])
        return writeError || result
    }

    getRoom(roomId: number): Promise<Room> {
        return this.mdb.collection<any>('rooms').findOne({ roomId })
    }

    getUnreadCount(priority: number): Promise<number> {
        const unreadRooms = this.mdb.collection('rooms').find({
            unreadCount: {
                $gt: 0,
            },
            priority: {
                $gte: priority,
            },
        })
        return unreadRooms.count()
    }

    getFirstUnreadRoom(priority: number): Promise<Room> {
        return this.mdb.collection<any>('rooms').findOne({
            unreadCount: {
                $gt: 0,
            },
            priority: {
                $gte: priority,
            },
        })
    }

    addIgnoredChat(info: IgnoreChatInfo): Promise<any> {
        return this.mdb.collection('ignoredChats').insertOne(info)
    }

    getIgnoredChats(): Promise<IgnoreChatInfo[]> {
        return this.mdb.collection<IgnoreChatInfo>('ignoredChats').find().toArray()
    }

    async isChatIgnored(id: number): Promise<boolean> {
        return !!(await this.mdb.collection('ignoredChats').findOne({ id }))
    }
    private async findLegacyAtTimes(maxTime: number | undefined, limit: number): Promise<number[]> {
        const found = new Map<number, true>()
        const rooms = await this.getAllRooms()
        for (const room of rooms) {
            const collection = this.mdb.collection<any>('msg' + Number(room.roomId))
            const query: any = { content: { $regex: legacyAtSearchKeyword } }
            if (maxTime !== undefined) query.time = { $lt: maxTime }
            const docs = await collection
                .find(query, { projection: { _id: 0, time: 1 } })
                .sort({ time: -1 })
                .limit(Math.max(1, Math.trunc(limit)))
                .toArray()
            for (const doc of docs) {
                const time = Math.trunc(Number(doc.time))
                if (time > 0) found.set(time, true)
            }
        }
        return Array.from(found.keys())
            .sort((left, right) => right - left)
            .slice(0, Math.max(1, Math.trunc(limit)))
    }

    private async countLegacyAtMessages(): Promise<number | null> {
        const rooms = await this.getAllRooms()
        let total = 0
        for (const room of rooms) {
            total += await this.mdb
                .collection<any>('msg' + Number(room.roomId))
                .countDocuments({ content: { $regex: legacyAtSearchKeyword } })
        }
        return total
    }

    private async migrateLegacyAtBatch(times: number[]): Promise<boolean> {
        const rooms = await this.getAllRooms()
        for (const room of rooms) {
            const collection = this.mdb.collection<any>('msg' + Number(room.roomId))
            const docs = await collection
                .find({ time: { $in: times } }, { projection: { content: 1, file: 1, files: 1 } })
                .toArray()
            const operations = docs
                .map((message) => {
                    const migrated = tryMigrateLegacyAtMessage(message)
                    if (!message._id || !migrated || migrated.content === String(message.content ?? '')) return null
                    const update: Record<string, unknown> = { content: migrated.content }
                    if (migrated.mediaChanged) {
                        if (message.file !== undefined) update.file = migrated.file
                        if (message.files !== undefined) update.files = migrated.files
                    }
                    return {
                        updateOne: {
                            filter: { _id: message._id, content: message.content },
                            update: { $set: update },
                        },
                    }
                })
                .filter((operation): operation is NonNullable<typeof operation> => operation !== null)
            if (operations.length) {
                await collection.bulkWrite(operations, { ordered: false })
            }
        }
        return true
    }

    private scheduleLegacyAtMigration(): void {
        if (!this.mdb || this.closed || this.legacyAtMigrationStarted) return
        this.legacyAtMigrationStarted = true
        this.legacyAtMigrationPromise = new Promise<void>((resolve) => setImmediate(resolve))
            .then(() => this.migrateLegacyAtMessages())
            .catch((error) => {
                if (this.closed) return
                console.error('Failed to migrate legacy At messages in MongoDB', error)
                this.onUpgradeProgress?.({ active: false, step: 0, total: 0, message: '' })
            })
    }

    private async migrateLegacyAtMessages(): Promise<void> {
        if (this.closed || !this.mdb) return
        const metadata = this.mdb.collection<any>('__icalingua_storage_metadata')
        await runLegacyAtMigration({
            isClosed: () => this.closed,
            hasCompleted: async () => {
                const state = await metadata.findOne({ _id: legacyAtMetadataName })
                return String(state?.value || '') === legacyAtMigrationVersion
            },
            countLegacyAt: () => this.countLegacyAtMessages(),
            findLegacyAtTimes: (maxTime, limit) => this.findLegacyAtTimes(maxTime, limit),
            migrateBatch: (times) => this.migrateLegacyAtBatch(times),
            markCompleted: async () => {
                await metadata.updateOne(
                    { _id: legacyAtMetadataName },
                    { $set: { value: legacyAtMigrationVersion, updatedAt: new Date() } },
                    { upsert: true },
                )
            },
            reportProgress: (progress) => this.onUpgradeProgress?.(progress),
        })
    }
}
