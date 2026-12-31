import ScheduledTask from '@icalingua/types/ScheduledTask'
import { app, BrowserWindow } from 'electron'
import fs from 'fs'
import path from 'path'

/**
 * 通用定时任务队列
 *
 * 各功能通过 registerTaskKind() 注册自己的类型（校验 + 执行），
 * 这里只负责排队、计时、持久化、状态维护，以及把变化广播给界面。
 * 任务列表在「Icalingua++ → 定时任务」窗口里查看/改期/取消。
 */

export interface TaskKindDefinition {
    /** 类型标识，写进任务里 */
    kind: string
    /** 建任务前校验：返回列表要显示的信息与规范化后的数据；抛错则建任务失败 */
    validate: (payload: Record<string, any>) => Promise<{
        title: string
        detail?: string
        preview?: string
        payload: Record<string, any>
    }>
    /** 到点执行，抛错即失败；返回的字符串会作为结果显示 */
    run: (task: ScheduledTask) => Promise<string | void>
}

const kinds = new Map<string, TaskKindDefinition>()

let tasks: ScheduledTask[] = []
const timers = new Map<string, ReturnType<typeof setTimeout>>()
let loaded = false

/** setTimeout 的上限约 24.8 天，更长的时间先挂一小段再续 */
const MAX_TIMEOUT = 2 ** 31 - 1

export const registerTaskKind = (definition: TaskKindDefinition) => {
    kinds.set(definition.kind, definition)
}

const storeFile = () => path.join(app.getPath('userData'), 'scheduledTasks.json')

const persist = () => {
    try {
        fs.writeFileSync(storeFile(), JSON.stringify(tasks, null, 4))
    } catch (error) {
        console.error('[定时任务] 保存失败', error)
    }
}

const clearTimer = (id: string) => {
    const timer = timers.get(id)
    if (timer) clearTimeout(timer)
    timers.delete(id)
}

const broadcast = () => {
    const snapshot = listScheduledTasks()
    for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('scheduledTasksUpdated', snapshot)
    }
}

const armTimer = (task: ScheduledTask) => {
    clearTimer(task.id)
    if (task.state !== 'pending') return
    const delay = task.at - Date.now()
    if (delay <= 0) return void run(task.id)
    timers.set(
        task.id,
        setTimeout(
            () => {
                if (task.at - Date.now() > 0) armTimer(task)
                else void run(task.id)
            },
            Math.min(delay, MAX_TIMEOUT),
        ),
    )
}

/** 执行任务：交给注册的执行器，结果写回任务 */
async function run(id: string) {
    const task = tasks.find((item) => item.id === id)
    if (!task || (task.state !== 'pending' && task.state !== 'failed')) return
    clearTimer(id)
    task.state = 'running'
    task.message = ''
    persist()
    broadcast()
    try {
        const definition = kinds.get(task.kind)
        if (!definition) throw new Error('未知的任务类型')
        const result = await definition.run(task)
        task.state = 'done'
        task.message = typeof result === 'string' ? result : ''
    } catch (error) {
        task.state = 'failed'
        task.message = error instanceof Error ? error.message : String(error)
    }
    persist()
    broadcast()
}

const ensureLoaded = () => {
    if (loaded) return
    loaded = true
    try {
        const raw = JSON.parse(fs.readFileSync(storeFile(), 'utf-8'))
        if (Array.isArray(raw)) tasks = raw as ScheduledTask[]
    } catch {
        tasks = []
    }
    for (const task of tasks) {
        // 上一次的请求可能已经送达，重启时不能自动发第二次。
        if (task.state === 'running') {
            task.state = 'failed'
            task.message = '执行时应用已退出，请确认发送结果后再重试'
        }
        // 应用没运行导致错过的只做标记，不补执行
        if (task.state === 'pending' && task.at <= Date.now()) {
            task.state = 'missed'
            task.message = '应用未运行'
        }
    }
    for (const task of tasks) armTimer(task)
    persist()
}

export const listScheduledTasks = (): ScheduledTask[] => {
    ensureLoaded()
    return [...tasks].sort((a, b) => a.at - b.at)
}

export const addScheduledTask = async (
    kind: string,
    at: number,
    payload: Record<string, any>,
): Promise<ScheduledTask> => {
    ensureLoaded()
    const definition = kinds.get(kind)
    if (!definition) throw new Error('未知的任务类型')
    const time = Number(at)
    if (!Number.isFinite(time) || time <= Date.now()) throw new Error('时间无效')

    const meta = await definition.validate(payload || {})
    if (time <= Date.now()) throw new Error('校验时已过发送时间，请重新选择')
    const task: ScheduledTask = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        kind,
        title: meta.title,
        detail: meta.detail,
        preview: meta.preview,
        at: time,
        createdAt: Date.now(),
        state: 'pending',
        payload: meta.payload,
    }
    tasks.push(task)
    armTimer(task)
    persist()
    broadcast()
    return task
}

/** 取消待执行的任务 */
export const cancelScheduledTask = (id: string): ScheduledTask[] => {
    ensureLoaded()
    const task = tasks.find((item) => item.id === id)
    if (task && task.state === 'pending') {
        clearTimer(id)
        task.state = 'canceled'
        task.message = '已取消'
        persist()
        broadcast()
    }
    return listScheduledTasks()
}

/** 改期：只对待执行的任务生效 */
export const rescheduleScheduledTask = (id: string, at: number): ScheduledTask[] => {
    ensureLoaded()
    const time = Number(at)
    if (!Number.isFinite(time) || time <= Date.now()) throw new Error('时间无效')
    const task = tasks.find((item) => item.id === id)
    if (!task) throw new Error('任务不存在')
    if (task.state !== 'pending') throw new Error('该任务已结束')
    task.at = time
    task.message = ''
    armTimer(task)
    persist()
    broadcast()
    return listScheduledTasks()
}

/** 立即执行：也用于失败后重试 */
export const fireScheduledTask = async (id: string): Promise<ScheduledTask[]> => {
    ensureLoaded()
    const task = tasks.find((item) => item.id === id)
    if (!task) throw new Error('任务不存在')
    if (task.state !== 'pending' && task.state !== 'failed') throw new Error('该任务已结束')
    await run(id)
    return listScheduledTasks()
}

export const removeScheduledTask = (id: string): ScheduledTask[] => {
    ensureLoaded()
    clearTimer(id)
    tasks = tasks.filter((item) => item.id !== id)
    persist()
    broadcast()
    return listScheduledTasks()
}

/** 清除所有已结束的任务 */
export const clearFinishedTasks = (): ScheduledTask[] => {
    ensureLoaded()
    tasks = tasks.filter((item) => item.state === 'pending' || item.state === 'running')
    for (const id of [...timers.keys()]) if (!tasks.some((item) => item.id === id)) clearTimer(id)
    persist()
    broadcast()
    return listScheduledTasks()
}

export const initScheduledTasks = () => ensureLoaded()
