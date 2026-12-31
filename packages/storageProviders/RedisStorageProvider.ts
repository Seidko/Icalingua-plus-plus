import Redis from 'ioredis'
import { compact } from 'lodash'
import IgnoreChatInfo from '@icalingua/types/IgnoreChatInfo'
import Message from '@icalingua/types/Message'
import Room from '@icalingua/types/Room'
import ChatGroup from '@icalingua/types/ChatGroup'
import DatabaseUpgradeProgress from '@icalingua/types/DatabaseUpgradeProgress'
import MessagePageOptions, {
    MessageCursor,
    MessagePageCursor,
    MessagePagination,
    MessageSearchPagination,
} from '@icalingua/types/MessagePage'
import StorageProvider from '@icalingua/types/StorageProvider'
import {
    legacyAtMetadataName,
    legacyAtSearchKeyword,
    legacyAtMigrationVersion,
    runLegacyAtMigration,
    tryMigrateLegacyAtMessage,
} from './LegacyAtMigration'
import { compareSearchPositions, messageMatchesKeyword, normalizeSearchText } from './MessageSearchIndex'
import {
    decodeMessageId,
    getExactEquivalentMessageIdCandidates,
    messageIdTime,
    messageIdsEquivalent,
    PRIVATE_MESSAGE_DEDUP_MAX_TIME_DRIFT_SEC,
} from './MessageId'

const insertMessageScript = [
    "if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then return 0 end",
    "redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])",
    "redis.call('ZADD', KEYS[2], ARGV[3], ARGV[1])",
    'return 1',
].join('\n')

const redisMessageReadBatchSize = 1000
const redisMigrationRoomConcurrency = 8

const mapWithConcurrencyAndYield = async <T, R>(
    values: T[],
    concurrency: number,
    callback: (value: T, index: number) => Promise<R>,
): Promise<R[]> => {
    const results: R[] = []
    const batchSize = Math.max(1, Math.trunc(concurrency))
    for (let offset = 0; offset < values.length; offset += batchSize) {
        results.push(
            ...(await Promise.all(
                values.slice(offset, offset + batchSize).map((value, index) => callback(value, offset + index)),
            )),
        )
        if (offset + batchSize < values.length) await new Promise<void>((resolve) => setImmediate(resolve))
    }
    return results
}

export default class RedisStorageProvider implements StorageProvider {
    qid: string
    connStr: string
    redis: Redis.Redis
    onUpgradeProgress?: (progress: DatabaseUpgradeProgress) => void
    private legacyAtMigrationPromise: Promise<void> | null = null
    private closed = false

    /** `constructor` 方法。 */
    constructor(connStr: string, id: string) {
        this.connStr = connStr
        this.qid = `eqq:${id}`
    }

    /** `connect` 方法。在这里与数据库建立连接。 */
    async connect(): Promise<void> {
        this.redis = new Redis(this.connStr)
        await this.repairRoomAtMessageIds()
    }

    private async repairRoomAtMessageIds(): Promise<void> {
        const rooms = await this.getAllRooms()
        for (const room of rooms) {
            if (!room.at || room.atMessageId) continue
            try {
                const atMessageId = await this.resolveRecentMessageId(room.roomId, room.unreadCount, true)
                await this.updateRoom(room.roomId, atMessageId ? { atMessageId } : { at: false, atMessageId: null })
            } catch (error) {
                console.error('Failed to repair room atMessageId', room.roomId, error)
            }
        }
    }

    async close(): Promise<void> {
        this.closed = true
        if (this.legacyAtMigrationPromise) await this.legacyAtMigrationPromise
        if (this.redis) {
            await this.redis.quit()
        }
    }

    private roomMessageKey(roomId: number): string {
        return `${this.qid}:msg${roomId}:messages`
    }

    private roomMessageListKey(roomId: number): string {
        return `${this.qid}:msg${roomId}:msgIdList`
    }

    private async getMessages(roomId: number, ids: string[]): Promise<Message[]> {
        if (!ids.length) return []
        const messages: Message[] = []
        const key = this.roomMessageKey(roomId)
        for (let offset = 0; offset < ids.length; offset += redisMessageReadBatchSize) {
            const batchIds = ids.slice(offset, offset + redisMessageReadBatchSize)
            const rawMessages = await this.redis.hmget(key, ...batchIds.map((id) => String(id)))
            for (const raw of rawMessages) {
                if (!raw) continue
                messages.push(JSON.parse(raw) as Message)
            }
        }
        return messages
    }

    private async insertMessages(roomId: number, messages: Message[]): Promise<Message[]> {
        if (!messages.length) return []
        const pipeline = this.redis.pipeline()
        for (const message of messages) {
            pipeline.eval(
                insertMessageScript,
                2,
                this.roomMessageKey(roomId),
                this.roomMessageListKey(roomId),
                String(message._id),
                JSON.stringify(message),
                String(Number(message.time || 0)),
            )
        }
        const results = await pipeline.exec()
        if (!results) throw new Error('Redis message insert pipeline did not return a result')
        const failed = results.find(([error]) => Boolean(error))
        if (failed?.[0]) throw failed[0]
        return []
    }

    /** 实现 {@link StorageProvider} 类的 `getIgnoredChats` 方法，
     * 是对 `ignoredChats` 的“查所有”操作。
     *
     * 在用户查询忽略聊天列表时被调用。
     */
    async getIgnoredChats(): Promise<IgnoreChatInfo[]> {
        const infoStrings = await this.redis.hvals(`${this.qid}:rooms:ignored`)
        return infoStrings.map((infoString) => JSON.parse(infoString))
    }

    /** 实现 {@link StorageProvider} 类的 `isChatIgnored` 方法，
     * 是对 `ignoredChats` 的自定义查询操作。返回一个**布尔**值。
     *
     * 在收到消息时被调用。
     */
    async isChatIgnored(id: number): Promise<boolean> {
        const existance = await this.redis.hexists(`${this.qid}:rooms:ignored`, `${id}`)
        return existance === 1
    }

    /** 实现 {@link StorageProvider} 类的 `addIgnoredChat` 方法，
     * 是对 `ignoredChats` 的“增”操作。
     *
     * 在忽略聊天时被调用。
     */
    async addIgnoredChat(info: IgnoreChatInfo): Promise<any> {
        await this.redis.hset(`${this.qid}:rooms:ignored`, `${info.id}`, JSON.stringify(info))
    }

    /** 实现 {@link StorageProvider} 类的 `removeIgnoredChat` 方法，
     * 是对 `ignoredChats` 的“删”操作。
     *
     * 在取消忽略聊天时被调用。
     */
    async removeIgnoredChat(roomId: number): Promise<any> {
        await this.redis.hdel(`${this.qid}:rooms:ignored`, `${roomId}`)
    }

    /** 实现 {@link StorageProvider} 类的 `getRoom` 方法，
     * 对应 room 的“查单个”操作。
     *
     * 在进入房间后被调用。
     */
    async getRoom(roomId: number): Promise<Room> {
        const room = await this.redis.hget(`${this.qid}:rooms:rooms`, `${roomId}`)
        const pRoom = JSON.parse(room) as Room
        if (!pRoom) {
            return null
        }
        return { ...pRoom, roomId: Number(pRoom.roomId) }
    }

    /** 实现 {@link StorageProvider} 类的 `updateRoom` 方法，
     * 对应 room 的“改”操作。
     *
     * 在“收到新消息”等引起房间信息变化的事件时调用。
     */
    async updateRoom(roomId: number, room: Partial<Room>): Promise<void> {
        const roomInDB = JSON.parse(await this.redis.hget(`${this.qid}:rooms:rooms`, `${roomId}`))
        const roomToUpdate = { ...roomInDB, ...room }
        await this.redis.hset(`${this.qid}:rooms:rooms`, `${roomId}`, JSON.stringify(roomToUpdate))
        await this.redis.zadd(`${this.qid}:rooms:keyList`, roomToUpdate.utime, `${roomId}`)
        await this.redis.zadd(`${this.qid}:rooms:priority`, roomToUpdate.priority, `${roomId}`)
    }

    /** 实现 {@link StorageProvider} 类的 `addRoom` 方法，
     * 对应 room 的“增”操作。
     *
     * 在“新房间收到新消息”等需要新增房间的事件时被调用。
     */
    async addRoom(room: Room): Promise<void> {
        await this.redis.hset(`${this.qid}:rooms:rooms`, `${room.roomId}`, JSON.stringify(room))
        if (room.utime) await this.redis.zadd(`${this.qid}:rooms:keyList`, room.utime, `${room.roomId}`)
        if (room.priority) {
            await this.redis.zadd(`${this.qid}:rooms:priority`, room.priority, `${room.roomId}`)
        }
    }

    /** 实现 {@link StorageProvider} 类的 `removeRoom` 方法，
     * 对应 room 的“删”操作。
     *
     * 在删除聊天时调用。
     */
    async removeRoom(roomId: number): Promise<void> {
        await this.redis.hdel(`${this.qid}:rooms:rooms`, `${roomId}`)
        await this.redis.zrem(`${this.qid}:rooms:keyList`, `${roomId}`)
        await this.redis.zrem(`${this.qid}:rooms:priority`, `${roomId}`)
    }

    /** 实现 {@link StorageProvider} 类的 `getAllRooms` 方法，
     * 对应 room 的“查所有”操作。
     *
     * 在登录成功后调用。
     */
    async getAllRooms(): Promise<Room[]> {
        const roomKeys = await this.redis.zrevrange(`${this.qid}:rooms:keyList`, 0, -1)
        const roomsPAry = roomKeys.map(async (key) => {
            const room = await this.redis.hget(`${this.qid}:rooms:rooms`, key)
            const pRoom = JSON.parse(room) as Room
            return { ...pRoom, roomId: Number(pRoom.roomId) }
        })
        const rooms = (await Promise.all(roomsPAry)) as Room[]
        return rooms
    }

    /** 实现 {@link StorageProvider} 类的 `updateChatGroup` 方法，
     * 对应 chatGroup 的“改”操作。
     *
     * 在“编辑分组”等改变聊天分组时调用。
     */
    async updateChatGroup(name: string, chatGroup: Partial<ChatGroup>): Promise<void> {
        const raw = await this.redis.hget(`${this.qid}:chatGroups:rooms`, `${name}`)
        const chatGroupInDB = raw ? (JSON.parse(raw) as ChatGroup) : {}
        const chatGroupToUpdate = { ...chatGroupInDB, ...chatGroup }
        await this.redis.hset(`${this.qid}:chatGroups:rooms`, `${name}`, JSON.stringify(chatGroupToUpdate))
        await this.redis.zadd(`${this.qid}:rooms:keyList`, Number(chatGroupToUpdate.index || 0), `${name}`)
    }

    /** 实现 {@link StorageProvider} 类的 `addChatGroup` 方法，
     * 对应 chatGroup 的“增”操作。
     *
     * 在“编辑分组”等需要新增聊天分组时被调用。
     */
    async addChatGroup(chatGroup: ChatGroup): Promise<void> {
        await this.redis.hset(`${this.qid}:chatGroups:rooms`, `${chatGroup.name}`, JSON.stringify(chatGroup))
        if (chatGroup.index)
            await this.redis.zadd(`${this.qid}:chatGroups:keyList`, chatGroup.index, `${chatGroup.name}`)
    }

    /** 实现 {@link StorageProvider} 类的 `removeChatGroup` 方法，
     * 对应 chatGroup 的“删”操作。
     *
     * 在删除聊天分组时调用。
     */
    async removeChatGroup(name: string): Promise<void> {
        await this.redis.hdel(`${this.qid}:chatGroups:rooms`, `${name}`)
        await this.redis.zrem(`${this.qid}:chatGroups:keyList`, `${name}`)
    }

    /** 实现 {@link StorageProvider} 类的 `getAllChatGroups` 方法，
     * 对应 chatGroup 的“查所有”操作。
     *
     * 在登录成功后调用。
     */
    async getAllChatGroups(): Promise<ChatGroup[]> {
        const chatGroupsKeys = await this.redis.zrevrange(`${this.qid}:chatGroups:keyList`, 0, -1)
        const chatGroupsPAry = chatGroupsKeys.map(async (key) => {
            const chatGroup = await this.redis.hget(`${this.qid}:chatGroups:rooms`, key)
            const pChatGroup = JSON.parse(chatGroup) as ChatGroup
            return pChatGroup
        })
        const chatGroups = (await Promise.all(chatGroupsPAry)) as ChatGroup[]
        return chatGroups
    }

    /** 实现 {@link StorageProvider} 类的 `addMessage` 方法，
     * 是对 `msg${roomId}` 的“增”操作。
     *
     * 在收到消息时被调用。
     */
    async addMessage(roomId: number, message: Message): Promise<void> {
        await this.insertMessages(roomId, [message])
    }

    /** 实现 {@link StorageProvider} 类的 `updateMessage` 方法，
     * 是对 `msg${roomId}` 的“改”操作。
     *
     * 在“用户撤回消息”等需要改动消息内容的事件中被调用。
     */
    async updateMessage(roomId: number, messageId: string | number, message: Partial<Message>): Promise<any> {
        const raw = await this.redis.hget(`${this.qid}:msg${roomId}:messages`, `${messageId}`)
        if (!raw) return
        const msgInDB = JSON.parse(raw) as Message
        const msgToUpdate = { ...msgInDB, ...message } as Message
        const result = await this.redis.hset(
            `${this.qid}:msg${roomId}:messages`,
            `${messageId}`,
            JSON.stringify(msgToUpdate),
        )
        return result
    }

    /** 实现 {@link StorageProvider} 类的 `replaceMessage` 方法，
     * 是对 `msg${roomId}` 的“改”操作。
     *
     * 在“重新获取消息内容”等需要改动消息内容的事件中被调用。
     */
    async replaceMessage(roomId: number, messageId: string | number, message: Message): Promise<any> {
        return await this.updateMessage(roomId, messageId, message)
    }

    async removeMessages(roomId: number, messageIds: (string | number)[]): Promise<string[]> {
        const idStrings = Array.from(
            new Set(
                (messageIds || [])
                    .filter((id) => id !== undefined && id !== null && String(id) !== '')
                    .map((id) => String(id)),
            ),
        )
        if (!idStrings.length) return []
        const hashKey = `${this.qid}:msg${roomId}:messages`
        const listKey = `${this.qid}:msg${roomId}:msgIdList`
        const raws = await this.redis.hmget(hashKey, ...idStrings)
        const matched = new Set(idStrings.filter((_, index) => raws[index] != null))
        const unresolved = idStrings.filter((id) => !matched.has(id))
        if (unresolved.length) {
            const candidateIds = new Set<string>()
            for (const id of unresolved) {
                const idTime = messageIdTime(id)
                if (!idTime) continue
                const windowIds = await this.redis.zrangebyscore(listKey, (idTime - 5) * 1000, (idTime + 5) * 1000)
                for (const cid of windowIds) {
                    if (!matched.has(cid) && unresolved.some((targetId) => messageIdsEquivalent(cid, targetId))) {
                        candidateIds.add(cid)
                    }
                }
            }
            if (candidateIds.size > 0) {
                const extraIds = Array.from(candidateIds)
                const extraRaws = await this.redis.hmget(hashKey, ...extraIds)
                extraIds.forEach((cid, idx) => {
                    if (extraRaws[idx] != null) matched.add(cid)
                })
            }
        }
        const matchedIds = Array.from(matched)
        if (!matchedIds.length) return []
        await Promise.all([this.redis.hdel(hashKey, ...matchedIds), this.redis.zrem(listKey, ...matchedIds)])
        return matchedIds
    }

    /** 实现 {@link StorageProvider} 类的 `fetchMessage` 方法，
     * 是对 `msg${roomId}` 的"查多个"操作。
     *
     * 在进入房间时，该方法被调用。
     */
    private async getRoomPageIds(roomId: number, options: MessagePageOptions, limit: number): Promise<string[]> {
        if (options?.before && options?.after) throw new Error('Message page cannot use before and after together')
        const key = `${this.qid}:msg${roomId}:msgIdList`
        const cursor = options?.before || options?.after
        if (!cursor) return this.redis.zrevrangebyscore(key, '+inf', '-inf', 'LIMIT', 0, limit)

        const cursorId = String(cursor.id)
        if (options.after) {
            const sameTime = (await this.redis.zrangebyscore(key, cursor.time, cursor.time)).filter(
                (id) => String(id) > cursorId,
            )
            if (sameTime.length >= limit) return sameTime.slice(0, limit)
            const newer = await this.redis.zrangebyscore(
                key,
                `(${cursor.time}`,
                '+inf',
                'LIMIT',
                0,
                limit - sameTime.length,
            )
            return [...sameTime, ...newer]
        }

        const sameTime = (await this.redis.zrevrangebyscore(key, cursor.time, cursor.time)).filter(
            (id) => String(id) < cursorId,
        )
        if (sameTime.length >= limit) return sameTime.slice(0, limit)
        const older = await this.redis.zrevrangebyscore(
            key,
            `(${cursor.time}`,
            '-inf',
            'LIMIT',
            0,
            limit - sameTime.length,
        )
        return [...sameTime, ...older]
    }

    private sortMessagesAscending(messages: Message[]): Message[] {
        return messages.sort((left, right) => {
            const timeDifference = Number(left.time || 0) - Number(right.time || 0)
            if (timeDifference) return timeDifference
            const leftId = String(left._id)
            const rightId = String(right._id)
            return leftId < rightId ? -1 : leftId > rightId ? 1 : 0
        })
    }

    async fetchMessages(roomId: number, options: MessagePageOptions, limit: number): Promise<Message[]> {
        const msgKeys = await this.getRoomPageIds(roomId, options, limit)
        return this.sortMessagesAscending(await this.getMessages(roomId, msgKeys))
    }

    private async resolveRecentMessageId(roomId: number, unreadCount: number, atOnly: boolean): Promise<string | null> {
        let remaining = Math.max(0, Math.trunc(Number(unreadCount) || 0))
        if (!remaining) return null

        const listKey = this.roomMessageListKey(roomId)
        const messageKey = this.roomMessageKey(roomId)
        let offset = 0
        while (remaining > 0) {
            const batchSize = atOnly ? 100 : Math.min(redisMessageReadBatchSize, Math.max(100, remaining))
            const ids = await this.redis.zrevrange(listKey, offset, offset + batchSize - 1)
            if (!ids.length) return null
            const rawMessages = await this.redis.hmget(messageKey, ...ids)

            for (let index = 0; index < ids.length; index++) {
                const rawMessage = rawMessages[index]
                if (!rawMessage) continue
                const message = JSON.parse(rawMessage) as Message
                if (message.system) continue
                remaining--
                if ((!atOnly && remaining === 0) || (atOnly && message.at)) return String(ids[index])
                if (remaining === 0) return null
            }

            if (ids.length < batchSize) return null
            offset += ids.length
        }
        return null
    }

    async countUnreadMessagesFrom(roomId: number, messageId: string | number): Promise<number> {
        const target = await this.getMessage(roomId, String(messageId))
        if (!target) return 0

        const targetTime = Number(target.time || 0)
        const targetId = String(target._id)
        const listKey = this.roomMessageListKey(roomId)
        const [sameTimeIds, newerIds] = await Promise.all([
            this.redis.zrangebyscore(listKey, targetTime, targetTime),
            this.redis.zrangebyscore(listKey, `(${targetTime}`, '+inf'),
        ])
        const ids = [...sameTimeIds.filter((id) => String(id) >= targetId), ...newerIds]
        const messages = await this.getMessages(roomId, ids)
        return messages.filter((message) => !message.system).length
    }

    async resolveUnreadTargetMessageId(roomId: number, unreadCount: number): Promise<string | null> {
        return this.resolveRecentMessageId(roomId, unreadCount, false)
    }

    /** 按发送者查询消息记录。
     * @param roomId 房间 ID，为 0 时查询所有群（roomId < 0）
     * @param senderId 发送者 ID（字符串）
     * @param snapshotTime 可选，只返回此时间及之前的消息
     */
    private async scanRoomMessagePage(
        roomId: number,
        limit: number,
        matches: (message: Message) => boolean,
        { before, startTime, endTime }: { before?: MessagePageCursor; startTime?: number; endTime?: number },
    ): Promise<Message[]> {
        const boundary = before && { time: before.time, _id: before.id, roomId: before.roomId }
        const maxTime = before ? Math.min(before.time, endTime ?? Infinity) : endTime
        const batchSize = Math.min(redisMessageReadBatchSize, Math.max(64, limit))
        const key = this.roomMessageListKey(roomId)
        const matched: Message[] = []
        for (let offset = 0; matched.length < limit; offset += batchSize) {
            const ids = await this.redis.zrevrangebyscore(
                key,
                maxTime ?? '+inf',
                startTime ?? '-inf',
                'LIMIT',
                offset,
                batchSize,
            )
            for (const message of await this.getMessages(roomId, ids)) {
                if (!matches(message)) continue
                const time = Number(message.time || 0)
                if (startTime !== undefined && time < startTime) continue
                if (endTime !== undefined && time > endTime) continue
                if (boundary && compareSearchPositions({ time, _id: message._id, roomId }, boundary) >= 0) continue
                matched.push(message)
                if (matched.length === limit) break
            }
            if (ids.length < batchSize) break
        }
        return matched
    }

    async fetchMessagesBySender(
        roomId: number,
        senderId: string,
        pagination: MessagePagination,
        limit: number,
        snapshotTime?: number,
    ): Promise<Message[]> {
        const before = typeof pagination === 'number' ? undefined : pagination
        const skip =
            typeof pagination === 'number' && Number.isFinite(pagination) ? Math.max(0, Math.trunc(pagination)) : 0
        const normalizedLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0
        const normalizedSnapshotTime = Number.isFinite(snapshotTime) ? Math.trunc(snapshotTime) : undefined
        if (!normalizedLimit) return []

        const senderIdNum = Number(senderId)
        const scanLimit = skip + normalizedLimit
        if (!Number.isSafeInteger(scanLimit)) return []

        const scanRoom = (rid: number) =>
            this.scanRoomMessagePage(rid, scanLimit, (message) => message.senderId === senderIdNum, {
                before,
                endTime: normalizedSnapshotTime,
            })

        if (roomId === 0) {
            // 所有群模式
            const rooms = await this.getAllRooms()
            const groupRooms = rooms.filter((r) => r.roomId < 0)
            const roomMessages = await mapWithConcurrencyAndYield(
                groupRooms,
                redisMigrationRoomConcurrency,
                async (room) => (await scanRoom(room.roomId)).map((message) => ({ ...message, roomId: room.roomId })),
            )
            const allMessages = roomMessages.flat()
            allMessages.sort((left, right) => compareSearchPositions(right, left))
            return allMessages.slice(skip, scanLimit).reverse()
        } else {
            return (await scanRoom(roomId)).slice(skip, scanLimit).reverse()
        }
    }

    /** 按关键字搜索消息记录。
     * @param roomId 房间 ID，为 0 时搜索全部会话
     * @param keyword 搜索关键字
     */
    async searchMessages(
        roomId: number,
        keyword: string,
        pagination: MessageSearchPagination,
        limit: number,
        senderId?: string,
        startTime?: number,
        endTime?: number,
    ): Promise<Message[]> {
        const lowerKeyword = normalizeSearchText(keyword)

        const before = typeof pagination === 'number' ? undefined : pagination
        const skip = typeof pagination === 'number' ? pagination : 0
        const perRoomLimit = skip + limit
        const scanRoom = (rid: number) =>
            this.scanRoomMessagePage(
                rid,
                perRoomLimit,
                (message) =>
                    messageMatchesKeyword(message, lowerKeyword) &&
                    (senderId === undefined || message.senderId === Number(senderId)),
                { before, startTime, endTime },
            )

        if (roomId !== 0) return (await scanRoom(roomId)).slice(skip, perRoomLimit)
        const roomIds = (await this.getAllRooms()).map((room) => Number(room.roomId))
        const pages = await mapWithConcurrencyAndYield(roomIds, redisMigrationRoomConcurrency, async (rid) =>
            (await scanRoom(rid)).map((message) => ({ ...message, roomId: rid })),
        )
        return pages
            .flat()
            .sort((left, right) => compareSearchPositions(right, left))
            .slice(skip, perRoomLimit)
    }

    /** 实现 {@link StorageProvider} 类的 `fetchImageMessages` 方法，
     * 是对 `msg${roomId}` 的"查多个"操作，只返回包含图片的消息。
     *
     * 在浏览聊天图片时，该方法被调用。
     * @param endTime 可选，只返回时间小于等于此值的消息（用于从指定月份开始加载）
     */
    async fetchImageMessages(
        roomId: number,
        pagination: MessagePagination,
        limit: number,
        endTime?: number,
    ): Promise<Message[]> {
        const before = typeof pagination === 'number' ? undefined : pagination
        const skip = typeof pagination === 'number' ? pagination : 0
        // Legacy image browsing includes missing timestamps even before the Unix epoch.
        const beforeEpoch = endTime < 0
        const messages = await this.scanRoomMessagePage(
            roomId,
            skip + limit,
            (message) =>
                (!beforeEpoch || !(message.time > endTime)) &&
                message.files?.some((file) => file.type?.startsWith('image/')),
            { before, endTime: beforeEpoch ? 0 : endTime || undefined },
        )
        return messages.slice(skip, skip + limit)
    }

    /** 实现 {@link StorageProvider} 类的 `getMessage` 方法，
     * 是对 `msg${roomId}` 的"查"操作。
     *
     * 在获取聊天历史消息时，该方法被调用。
     */
    async getMessage(roomId: number, messageId: string): Promise<Message> {
        return this.findMessageRecord(roomId, messageId)
    }

    private async findMessageRecord(roomId: number, messageId: string): Promise<Message | null> {
        const key = this.roomMessageKey(roomId)
        const exactMessage = await this.redis.hget(key, `${messageId}`)
        if (exactMessage) return JSON.parse(exactMessage) as Message

        const decoded = decodeMessageId(messageId)
        if (!decoded) return null

        const exactCandidates = getExactEquivalentMessageIdCandidates(messageId)
        if (exactCandidates.length) {
            const candidateValues = await this.redis.hmget(key, ...exactCandidates)
            const hit = candidateValues.find(Boolean)
            if (hit) return JSON.parse(hit) as Message
        }

        const time = messageIdTime(messageId)
        if (time !== null) {
            const targetTime = time * 1000
            const windowMs = PRIVATE_MESSAGE_DEDUP_MAX_TIME_DRIFT_SEC * 1000
            const ids = await this.redis.zrangebyscore(
                this.roomMessageListKey(roomId),
                targetTime - windowMs,
                targetTime + windowMs,
            )
            const candidates = await this.getMessages(roomId, ids)
            return candidates.find((candidate) => messageIdsEquivalent(candidate._id, messageId)) || null
        }

        // 仅在缺失时间戳提示（time === 0）时有界扫描最近消息，避免长列表全量遍历
        const listKey = this.roomMessageListKey(roomId)
        const ids = await this.redis.zrevrange(listKey, 0, 1999)
        const matchedId = ids.find((id) => messageIdsEquivalent(id, messageId))
        if (!matchedId) return null
        const raw = await this.redis.hget(key, matchedId)
        return raw ? (JSON.parse(raw) as Message) : null
    }

    /** 实现 {@link StorageProvider} 类的 `fetchMessagesAround` 方法，
     * 获取指定消息前后的消息。
     *
     * 在定位到指定消息时，该方法被调用。
     */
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

    /** 实现 {@link StorageProvider} 类的 `addMessages` 方法，
     * 是对 `msg${roomId}` 的自定义增操作。用于向数据库内增加多条消息。
     *
     * 在获取聊天历史消息时，该方法被调用。
     */
    async addMessages(roomId: number, messages: Message[]): Promise<any> {
        await this.insertMessages(roomId, messages)
    }

    /** 实现 {@link StorageProvider} 类的 `getUnreadCount` 方法，
     * 是对 room 的自定义查询方法。查询有未读消息的大于指定通知优先级的房间数。
     *
     * 在登录成功与每次收到消息后调用。
     */
    async getUnreadCount(priority: number): Promise<number> {
        const keyAry = await this.redis.zrangebyscore(`${this.qid}:rooms:priority`, priority, priority)
        const roomsUnreadAry = await Promise.all(
            keyAry.map(async (key) => {
                const room = await this.redis.hget(`${this.qid}:rooms:rooms`, key)
                const pRoom = JSON.parse(room) as Room
                return pRoom.unreadCount
            }),
        )
        return compact(roomsUnreadAry).length
    }

    /** 实现 {@link StorageProvider} 类的 `getFirstUnreadRoom` 方法，
     * 是对 room 的自定义查询方法。
     *
     * 调用情况未知。
     */
    async getFirstUnreadRoom(priority: number): Promise<Room> {
        const keyAry = await this.redis.zrangebyscore(`${this.qid}:rooms:priority`, priority, priority)
        if (keyAry.length === 0) {
            return undefined
        }
        const room = await this.redis.hget(`${this.qid}:rooms:rooms`, keyAry[0])
        const pRoom = JSON.parse(room) as Room
        return pRoom
    }
    private async scanLegacyAtRoom(roomId: number): Promise<Array<{ time: number; message: Message }>> {
        const key = this.roomMessageKey(roomId)
        const all = await this.redis.hgetall(key)
        const matches: Array<{ time: number; message: Message }> = []
        for (const raw of Object.values(all)) {
            if (!raw) continue
            try {
                const message = JSON.parse(raw) as Message
                if (typeof message.content !== 'string' || !message.content.includes(legacyAtSearchKeyword)) continue
                const time = Math.trunc(Number(message.time))
                if (time > 0) matches.push({ time, message })
            } catch {
                // 忽略无法解析的异常记录
            }
        }
        return matches
    }

    private async findLegacyAtTimes(maxTime: number | undefined, limit: number): Promise<number[]> {
        const rooms = await this.getAllRooms()
        const times = new Set<number>()
        for (const room of rooms) {
            const matches = await this.scanLegacyAtRoom(Number(room.roomId))
            for (const { time } of matches) {
                if (maxTime === undefined || time < maxTime) times.add(time)
            }
        }
        return Array.from(times)
            .sort((left, right) => right - left)
            .slice(0, Math.max(1, Math.trunc(limit)))
    }

    private async countLegacyAtMessages(): Promise<number | null> {
        const rooms = await this.getAllRooms()
        let total = 0
        for (const room of rooms) {
            total += (await this.scanLegacyAtRoom(Number(room.roomId))).length
        }
        return total
    }

    private async migrateLegacyAtBatch(times: number[]): Promise<boolean> {
        const timeSet = new Set(times.map((time) => Math.trunc(Number(time))))
        const rooms = await this.getAllRooms()
        for (const room of rooms) {
            const roomId = Number(room.roomId)
            const key = this.roomMessageKey(roomId)
            const all = await this.redis.hgetall(key)
            const pipeline = this.redis.pipeline()
            for (const raw of Object.values(all)) {
                if (!raw) continue
                try {
                    const message = JSON.parse(raw) as Message
                    const time = Math.trunc(Number(message.time))
                    if (!timeSet.has(time)) continue
                    if (typeof message.content !== 'string' || !message.content.includes(legacyAtSearchKeyword))
                        continue
                    const migrated = tryMigrateLegacyAtMessage(message)
                    if (!migrated || migrated.content === message.content) continue
                    const migratedMessage = { ...message, content: migrated.content } as any
                    if (migrated.mediaChanged) {
                        if (message.file !== undefined) migratedMessage.file = migrated.file
                        if (message.files !== undefined) migratedMessage.files = migrated.files
                    }
                    pipeline.hset(key, String(message._id), JSON.stringify(migratedMessage))
                } catch {
                    // 忽略无法解析的异常记录
                }
            }
            if (pipeline.length) await pipeline.exec()
        }
        return true
    }

    async migrateLegacyAtMessages(): Promise<void> {
        if (this.closed || !this.redis) return
        if (this.legacyAtMigrationPromise) return this.legacyAtMigrationPromise

        let migrationPromise: Promise<void>
        migrationPromise = new Promise<void>((resolve) => setImmediate(resolve))
            .then(() => this.runLegacyAtMigration())
            .finally(() => {
                if (this.legacyAtMigrationPromise === migrationPromise) this.legacyAtMigrationPromise = null
            })
        this.legacyAtMigrationPromise = migrationPromise
        return migrationPromise
    }

    private async runLegacyAtMigration(): Promise<void> {
        if (this.closed || !this.redis) return
        await runLegacyAtMigration({
            isClosed: () => this.closed,
            hasCompleted: async () => {
                const value = await this.redis.hget(`${this.qid}:metadata`, legacyAtMetadataName)
                return String(value || '') === legacyAtMigrationVersion
            },
            countLegacyAt: () => this.countLegacyAtMessages(),
            findLegacyAtTimes: (maxTime, limit) => this.findLegacyAtTimes(maxTime, limit),
            migrateBatch: (times) => this.migrateLegacyAtBatch(times),
            markCompleted: async () => {
                await this.redis.hset(`${this.qid}:metadata`, legacyAtMetadataName, legacyAtMigrationVersion)
            },
            reportProgress: (progress) => this.onUpgradeProgress?.(progress),
        })
    }
}
