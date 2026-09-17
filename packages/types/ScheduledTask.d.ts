type ScheduledTaskState = 'pending' | 'running' | 'done' | 'failed' | 'canceled' | 'missed'

export default interface ScheduledTask {
    id: string
    /** 任务类型，决定由哪个执行器处理 */
    kind: string
    /** 列表主标题 */
    title: string
    /** 列表副标题 */
    detail?: string
    /** 列表内容预览 */
    preview?: string
    /** 计划时间（毫秒时间戳） */
    at: number
    createdAt: number
    state: ScheduledTaskState
    /** 执行结果或失败原因 */
    message?: string
    /** 类型相关数据，由对应的执行器解释 */
    payload: Record<string, any>
}
