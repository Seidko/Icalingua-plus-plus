<template>
    <div class="root">
        <header>
            <div class="row">
                <h2>定时任务</h2>
                <button v-if="finished.length" class="link" @click="clearFinished">清除已结束</button>
            </div>
            <p>到点时请保持客户端运行、账号在线。关闭群动态与相册窗口不影响发送。</p>
            <nav>
                <button :aria-pressed="!history" @click="history = false">进行中 {{ pending.length }}</button>
                <button :aria-pressed="history" @click="history = true">已结束 {{ finished.length }}</button>
            </nav>
        </header>
        <div v-if="hint" role="status" class="hint">{{ hint }}</div>
        <div v-if="!ordered.length" class="empty">
            <i class="el-icon-time"></i>
            <strong>{{ history ? '暂无已结束任务' : '暂无进行中的任务' }}</strong>
            <p v-if="!history">在群动态或照片评论中勾选「定时发送」即可添加</p>
        </div>
        <article v-for="task in ordered" :key="task.id" class="task">
            <div class="row">
                <b>{{ task.title }}</b>
                <span class="state" :class="task.state">{{ stateText(task.state) }}</span>
            </div>
            <div v-if="task.detail" class="dim">{{ task.detail }}</div>
            <div v-if="task.preview" class="preview">{{ task.preview }}</div>
            <div class="row time">
                <time><i class="el-icon-time"></i> {{ formatAt(task.at) }}</time>
                <span v-if="task.state === 'pending'">还剩 {{ remainText(task.at) }}</span>
            </div>
            <div v-if="task.message" class="dim" :class="task.state">{{ task.message }}</div>
            <div class="ops">
                <template v-if="task.state === 'pending'">
                    <template v-if="editing === task.id">
                        <input type="datetime-local" step="1" v-model="editTime" aria-label="新的发送时间" />
                        <button @click="editing = null">返回</button>
                        <button class="primary" @click="reschedule(task)">确认改期</button>
                    </template>
                    <template v-else>
                        <button class="link" @click="cancel(task)">取消定时</button>
                        <button @click="edit(task)">改期</button>
                        <button class="primary" @click="fire(task)">立即执行</button>
                    </template>
                </template>
                <template v-else-if="task.state !== 'running'">
                    <button v-if="task.state === 'failed'" @click="fire(task)">重试</button>
                    <button @click="remove(task)">删除记录</button>
                </template>
            </div>
        </article>
    </div>
</template>

<script>
import ipc from '../utils/ipc'
import { createRendererLifecycleScope } from '../utils/rendererLifecycleScope'

const pad = (n) => String(n).padStart(2, '0')

export default {
    name: 'ScheduledTasksView',
    data() {
        return {
            tasks: [],
            editing: null,
            editTime: '',
            history: false,
            now: Date.now(),
            hint: '',
            hintTimer: null,
        }
    },
    computed: {
        pending() {
            return this.tasks.filter((task) => ['pending', 'running'].includes(task.state))
        },
        finished() {
            return this.tasks.filter((task) => !['pending', 'running'].includes(task.state)).reverse()
        },
        ordered() {
            return this.history ? this.finished : this.pending
        },
    },
    methods: {
        formatAt(at) {
            return this.timeValue(at).replace('T', ' ')
        },
        timeValue(at) {
            const d = new Date(at)
            return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
        },
        remainText(at) {
            const s = Math.max(0, Math.round((at - this.now) / 1000))
            if (s < 60) return `${s} 秒`
            if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`
            return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
        },
        stateText(state) {
            return (
                {
                    pending: '待执行',
                    running: '执行中',
                    done: '已完成',
                    failed: '失败',
                    canceled: '已取消',
                    missed: '已错过',
                }[state] || state
            )
        },
        setHint(text) {
            this.hint = text
            this.lifecycleScope.cancelTimeout(this.hintTimer)
            this.hintTimer = this.lifecycleScope.timeout(() => (this.hint = ''), 4000)
        },
        applyTasks(tasks) {
            const active = this.pending.length
            this.tasks = tasks
            if (active && !this.pending.length) this.history = true
            if (this.history && !this.finished.length) this.history = false
            if (!tasks.some((t) => t.id === this.editing && t.state === 'pending')) this.editing = null
        },
        errorText(e) {
            return String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
        },
        edit(task) {
            this.editing = task.id
            this.editTime = this.timeValue(task.at)
        },
        async reschedule(task) {
            const at = new Date(this.editTime)
            if (!(at.getTime() > Date.now())) return this.setHint('请选择未来的发送时间')
            try {
                this.applyTasks(await ipc.rescheduleScheduledTask(task.id, at.getTime()))
                this.editing = null
                this.setHint('已改期')
            } catch (e) {
                this.setHint(this.errorText(e))
            }
        },
        async fire(task) {
            try {
                this.applyTasks(await ipc.fireScheduledTask(task.id))
            } catch (e) {
                this.setHint(this.errorText(e))
            }
        },
        async cancel(task) {
            this.applyTasks(await ipc.cancelScheduledTask(task.id))
        },
        async remove(task) {
            this.applyTasks(await ipc.removeScheduledTask(task.id))
        },
        async clearFinished() {
            this.applyTasks(await ipc.clearFinishedScheduledTasks())
        },
    },
    async created() {
        this.lifecycleScope = createRendererLifecycleScope()
        document.title = '定时任务'
        this.lifecycleScope.onIpc('scheduledTasksUpdated', (_, tasks) => this.applyTasks(tasks))
        this.lifecycleScope.interval(() => {
            this.now = Date.now()
        }, 1000)
        this.applyTasks(await ipc.listScheduledTasks())
        this.history = !this.pending.length && !!this.finished.length
    },
    beforeDestroy() {
        this.lifecycleScope.dispose()
    },
}
</script>

<style scoped>
.root {
    --text: #21304b;
    --muted: #64738c;
    --line: #e0e6f0;
    --bg: #f3f6fb;
    --card: white;
    --blue: #2859cb;
    min-height: 100vh;
    box-sizing: border-box;
    padding: 0 18px 18px;
    background: var(--bg);
    color: var(--text);
    font-size: 14px;
    line-height: 1.55;
    overflow-wrap: anywhere;
}
header {
    position: sticky;
    top: 0;
    background: var(--bg);
    padding: 20px 0 14px;
}
h2,
p {
    margin: 0;
}
nav {
    margin-top: 14px;
    border-bottom: 1px solid var(--line);
}
button,
input {
    background: var(--card);
    color: var(--text);
    padding: 6px 12px;
    border-radius: 8px;
    font-size: 13px;
    border: 1px solid var(--line);
}
button {
    cursor: pointer;
}
button:focus-visible,
input:focus-visible {
    outline: 2px solid var(--blue);
}
button:hover {
    border-color: var(--blue);
    color: var(--blue);
}
button.link,
nav button {
    background: transparent;
    color: var(--muted);
    border-color: transparent;
}
nav button {
    border-radius: 0;
    padding: 6px 14px 10px;
}
nav button[aria-pressed='true'] {
    color: var(--blue);
    border-bottom: 2px solid var(--blue);
    font-weight: bold;
}
.link:hover {
    color: var(--blue);
}
.primary {
    background: #2859cb;
    color: white;
    border-color: transparent;
}
.primary:hover {
    background: #1844b4;
    color: white;
}
.empty {
    padding: 18vh 0;
    text-align: center;
}
.empty i {
    font-size: 38px;
    display: block;
    color: var(--muted);
    margin-bottom: 12px;
}
.row,
.ops {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    justify-content: space-between;
}
.hint {
    position: fixed;
    bottom: 16px;
    left: 50%;
    transform: translateX(-50%);
    border-radius: 9px;
    padding: 8px 14px;
    background: #20304a;
    color: white;
}
.task {
    border: 1px solid var(--line);
    background: var(--card);
    border-radius: 14px;
    padding: 15px 18px;
    margin-bottom: 12px;
}
.dim,
p,
.time {
    margin-top: 5px;
    color: var(--muted);
    font-size: 13px;
}
.time {
    font-variant-numeric: tabular-nums;
}
.time span {
    color: var(--blue);
}
.preview {
    margin: 12px 0;
    padding: 9px 12px;
    border-radius: 8px;
    background: var(--bg);
    white-space: pre-wrap;
    user-select: text;
}
.state {
    font-size: 12px;
    padding: 3px 10px;
    border-radius: 14px;
    background: color-mix(in srgb, currentColor 10%, transparent);
    color: var(--muted);
}
.pending,
.running {
    color: var(--blue);
}
.done {
    color: #15805f;
}
.failed,
.missed {
    color: #c33b44;
}
.ops {
    margin-top: 12px;
    justify-content: flex-end;
}
.ops:empty {
    display: none;
}
.ops .link,
.ops input {
    margin-right: auto;
}
@media (prefers-color-scheme: dark) {
    .root {
        color-scheme: dark;
        --text: #e7eefa;
        --muted: #acbad2;
        --line: #364159;
        --bg: #161d2a;
        --card: #202a3d;
        --blue: #95b7ff;
    }
    .done {
        color: #68dec2;
    }
    .failed,
    .missed {
        color: #ffa6a6;
    }
}
</style>
