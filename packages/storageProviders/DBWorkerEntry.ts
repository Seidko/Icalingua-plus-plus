import { parentPort } from 'worker_threads'
import SQLStorageProvider from './SQLStorageProvider'
import {
    DBWorkerEvent,
    DBWorkerRequest,
    DBWorkerResponse,
    DBWorkerTargetKind,
    SerializedDBWorkerError,
    serializeDBWorkerError,
} from './DBWorkerProtocol'

interface WorkerTarget {
    kind: DBWorkerTargetKind
    instance: any
    activeCalls: Set<Promise<unknown>>
    disposing: boolean
}

const sqlMethods = new Set([
    'connect',
    'addRoom',
    'updateRoom',
    'removeRoom',
    'getAllRooms',
    'getRoom',
    'addChatGroup',
    'updateChatGroup',
    'removeChatGroup',
    'getAllChatGroups',
    'getUnreadCount',
    'getFirstUnreadRoom',
    'getIgnoredChats',
    'isChatIgnored',
    'addIgnoredChat',
    'removeIgnoredChat',
    'addMessage',
    'updateMessage',
    'replaceMessage',
    'fetchMessages',
    'fetchMessagesBySender',
    'searchMessages',
    'fetchImageMessages',
    'getMessage',
    'fetchMessagesAround',
    'resolveUnreadTargetMessageId',
    'countUnreadMessagesFrom',
    'addMessages',
    'close',
])

const sqlReadMethods = new Set([
    'getAllRooms',
    'getRoom',
    'getAllChatGroups',
    'getUnreadCount',
    'getFirstUnreadRoom',
    'getIgnoredChats',
    'isChatIgnored',
    'fetchMessages',
    'fetchMessagesBySender',
    'searchMessages',
    'fetchImageMessages',
    'getMessage',
    'fetchMessagesAround',
    'resolveUnreadTargetMessageId',
    'countUnreadMessagesFrom',
])

const searchMethods = new Set([
    'open',
    'close',
    'getState',
    'setState',
    'queueMessages',
    'requestRebuild',
    'getSyncGeneration',
    'syncMessages',
    'searchTimes',
    'countTimes',
    'validate',
])

if (!parentPort) throw new Error('DBWorkerEntry must run in a Worker thread')

const targets = new Map<string, WorkerTarget>()

const postEvent = (targetId: string, name: string, payload?: unknown): void => {
    const message: DBWorkerEvent = { type: 'event', targetId, name, payload }
    parentPort.postMessage(message)
}

const postErrorEvent = (targetId: string, error: unknown): void => {
    postEvent(targetId, 'error', serializeDBWorkerError(error))
}

const postTargetStatus = (targetId: string, target: WorkerTarget): void => {
    if (target.kind === 'search') {
        postEvent(targetId, 'status', {
            available: target.instance.isAvailable,
            ready: target.instance.isReady,
            rebuilding: target.instance.isRebuilding,
        })
        return
    }
    postEvent(targetId, 'messageSearchStatus', {
        ready: target.instance.isMessageSearchIndexReady(),
    })
}

const callParent = (targetId: string, name: string, args: unknown[]): Promise<unknown> => {
    const id = nextCallbackId++
    const message: DBWorkerCallbackRequest = { type: 'callback', id, targetId, name, args }
    return new Promise((resolve, reject) => {
        pendingCallbacks.set(id, { resolve, reject })
        try {
            parentPort.postMessage(message)
        } catch (error) {
            pendingCallbacks.delete(id)
            reject(error)
        }
    })
}

const createParentMessageSearchSource = (targetId: string, options?: SQLiteMessageSearchSourceCallbackOptions) =>
    createSQLiteMessageSearchSourceCallbacks(
        (request) =>
            callParent(targetId, sqliteMessageSearchSourceMethod, [
                request,
            ]) as Promise<SQLiteMessageSearchSourceResult>,
        options,
    )

// Keep FTS work off the Worker that serves the primary SQLite database. Large
// rebuilds and validation scans may take minutes, but room/message operations
// must remain responsive while they run.
const createMessageSearchIndex =
    (targetId: string): MessageSearchIndexFactory =>
    (filePath, callbacks, errorHandle) =>
        new SQLiteMessageSearchIndexWorker(
            filePath,
            {
                ...callbacks,
                ...createParentMessageSearchSource(targetId, {
                    loadMessageTimeCounts: Boolean(callbacks.loadMessageTimeCounts),
                    countMessages: Boolean(callbacks.countMessages),
                }),
            },
            errorHandle,
        )

const createRemoteMessageSearchIndex =
    (targetId: string): MessageSearchIndexFactory =>
    () => ({
        isReady: true,
        open: async () => undefined,
        close: async () => undefined,
        validate: async () => undefined,
        syncMessages: async () => undefined,
        requestRebuild: async () => undefined,
        searchTimes: (keyword, options) =>
            callParent(targetId, 'searchTimes', [keyword, options]) as Promise<number[] | null>,
        countTimes: async () => null,
    })

const createTarget = (targetId: string, kind: DBWorkerTargetKind, args: unknown[]): WorkerTarget => {
    if (targets.has(targetId)) throw new Error(`DB Worker target already exists: ${targetId}`)
    if (kind === 'sql' || kind === 'sqlReader') {
        const [id, type, connectOpt] = args as ConstructorParameters<typeof SQLStorageProvider>
        if (type !== 'sqlite3') throw new Error(`Only SQLite SQL providers may run in DB Worker: ${type}`)
        let target: WorkerTarget
        const instance = new SQLStorageProvider(
            id,
            type,
            connectOpt,
            (error) => {
                postErrorEvent(targetId, error)
                throw error
            },
            kind === 'sqlReader',
            true,
        )
        target = { kind, instance, activeCalls: new Set(), disposing: false }
        instance.onUpgradeProgress = (progress) => {
            postEvent(targetId, 'upgradeProgress', progress)
        }
        return target
    }

    throw new Error(`Unknown DB Worker target kind: ${kind}`)
}

const postResponse = (id: number, result?: unknown, error?: SerializedDBWorkerError): void => {
    const response: DBWorkerResponse = { type: 'response', id, result, error }
    try {
        parentPort.postMessage(response)
    } catch (postMessageError) {
        const fallback: DBWorkerResponse = {
            type: 'response',
            id,
            error: serializeDBWorkerError(postMessageError),
        }
        parentPort.postMessage(fallback)
    }
}

const handleRequest = async (request: DBWorkerRequest): Promise<void> => {
    try {
        if (request.action === 'create') {
            if (!request.kind) throw new Error('Missing DB Worker target kind')
            const target = createTarget(request.targetId, request.kind, request.args || [])
            targets.set(request.targetId, target)
            postResponse(request.id)
            return
        }

        const target = targets.get(request.targetId)
        if (!target) throw new Error(`Unknown DB Worker target: ${request.targetId}`)
        if (request.action === 'dispose') {
            target.disposing = true
            try {
                await Promise.allSettled(Array.from(target.activeCalls))
                await target.instance.close?.()
            } finally {
                targets.delete(request.targetId)
            }
            postResponse(request.id)
            return
        }

        const allowedMethods = target.kind === 'sql' ? sqlMethods : sqlReadMethods
        if (!request.method || !allowedMethods.has(request.method)) {
            throw new Error(`Unsupported ${target.kind} DB Worker method: ${request.method}`)
        }
        if (target.disposing) throw new Error(`DB Worker target is closing: ${request.targetId}`)
        const method = target.instance[request.method]
        if (typeof method !== 'function') throw new Error(`Missing DB Worker method: ${request.method}`)
        const operation = Promise.resolve().then(() => method.apply(target.instance, request.args || []))
        target.activeCalls.add(operation)
        let result: unknown
        try {
            result = await operation
        } finally {
            target.activeCalls.delete(operation)
        }
        postResponse(request.id, result)
    } catch (error) {
        postResponse(request.id, undefined, serializeDBWorkerError(error))
    }
}

parentPort.on('message', (message: DBWorkerRequest) => {
    if (message.type === 'request') void handleRequest(message)
})
