<template>
    <div class="root">
        <div class="head">
            <span>{{ pending.length ? `${pending.length} 条待执行` : '暂无任务' }}</span>
            <button v-if="finished.length" @click="clearFinished">清除已结束</button>
        </div>
        <div v-if="hint" class="hint">{{ hint }}</div>
        <div v-for="task in ordered" :key="task.id" class="task">
            <div class="row">
                <b>{{ formatAt(task.at) }}</b>
                <span class="state" :class="task.state">{{ stateText(task.state) }}</span>
                <span v-if="task.state === 'pending'" class="dim">剩 {{ remainText(task.at) }}</span>
            </div>
            <div class="title">{{ task.title }}</div>
            <div v-if="task.detail" class="row dim">{{ task.detail }}</div>
            <div v-if="task.preview" class="preview">{{ task.preview }}</div>
            <div v-if="task.message" class="row dim">{{ task.message }}</div>
            <div class="ops">
                <template v-if="task.state === 'pending'">
                    <input type="time" :value="editTime[task.id]" @input="editTime[task.id] = $event.target.value" />
                    <button @click="reschedule(task)">改期</button>
                    <button @click="fire(task)">立即执行</button>
                    <button @click="cancel(task)">取消</button>
                </template>
                <template v-else>
                    <button v-if="task.state === 'failed'" @click="fire(task)">重试</button>
                    <button @click="remove(task)">删除</button>
                </template>
            </div>
        </div>
    </div>
</template>

<script>
import ipc from '../utils/ipc'

const pad = (n) => String(n).padStart(2, '0')

export default {
    name: 'ScheduledTasksView',
    data() {
        return {
            tasks: [],
            editTime: {},
            now: Date.now(),
            hint: '',
            tick: null,
            hintTimer: null,
        }
    },
    computed: {
        pending() {
            return this.tasks.filter((task) => task.state === 'pending')
        },
        finished() {
            return this.tasks.filter((task) => task.state !== 'pending')
        },
        ordered() {
            return [...this.pending, ...this.finished]
        },
    },
    methods: {
        formatAt(at) {
            const d = new Date(at)
            return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
        },
        timeValue(at) {
            const d = new Date(at)
            return `${pad(d.getHours())}:${pad(d.getMinutes())}`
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
            clearTimeout(this.hintTimer)
            this.hintTimer = setTimeout(() => (this.hint = ''), 4000)
        },
        applyTasks(tasks) {
            this.tasks = tasks
            const next = { ...this.editTime }
            for (const task of tasks) {
                if (task.state === 'pending' && !next[task.id]) next[task.id] = this.timeValue(task.at)
            }
            this.editTime = next
        },
        errorText(e) {
            return String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
        },
        async reschedule(task) {
            const [hh, mm] = String(this.editTime[task.id] || '')
                .split(':')
                .map(Number)
            if (!Number.isFinite(hh) || !Number.isFinite(mm)) return this.setHint('先选时间')
            const at = new Date()
            at.setHours(hh, mm, 0, 0)
            if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1)
            try {
                this.applyTasks(await ipc.rescheduleScheduledTask(task.id, at.getTime()))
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
        document.title = '定时任务'
        this.applyTasks(await ipc.listScheduledTasks())
        ipc.onScheduledTasksUpdated((tasks) => this.applyTasks(tasks))
        this.tick = setInterval(() => {
            this.now = Date.now()
        }, 1000)
    },
    beforeDestroy() {
        clearInterval(this.tick)
        clearTimeout(this.hintTimer)
    },
}
</script>

<style scoped>
.root {
    padding: 10px;
}
.head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 10px;
}
.hint {
    margin-bottom: 8px;
    color: #e0803a;
    font-size: 12px;
}
.task {
    border: 1px solid rgba(128, 128, 128, 0.35);
    border-radius: 6px;
    padding: 8px 10px;
    margin-bottom: 8px;
}
.row {
    display: flex;
    gap: 8px;
    align-items: center;
    line-height: 1.6;
}
.dim {
    opacity: 0.7;
    font-size: 12px;
}
.title {
    font-weight: 600;
    margin-top: 2px;
}
.preview {
    margin: 2px 0;
    white-space: pre-wrap;
    word-break: break-all;
}
.state {
    font-size: 12px;
    padding: 1px 6px;
    border-radius: 3px;
    background: rgba(128, 128, 128, 0.18);
}
.state.done {
    color: #2c7a2c;
}
.state.failed,
.state.missed {
    color: #b3402f;
}
.ops {
    margin-top: 6px;
    display: flex;
    gap: 6px;
    align-items: center;
}
.ops input {
    font-size: 12px;
}
.ops button,
.head button {
    font-size: 12px;
    padding: 2px 10px;
    cursor: pointer;
}
</style>
