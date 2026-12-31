import { ipcRenderer } from 'electron'

const pad = (n) => String(n).padStart(2, '0')
const localTime = (at) => {
    const d = new Date(at)
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
const errorText = (error) =>
    String(error.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const name = (comment) => comment.poster.name || comment.poster.uin

// 弹窗持有打开时的照片和动态，不在提交或删除时重新猜测网页当前选中了哪张图。
export function openCommentDialog(groupId, source) {
    if (document.querySelector('.ic-dialog')) return
    const dialog = document.createElement('dialog')
    dialog.className = 'ic-dialog'
    dialog.setAttribute('aria-label', '评论与定时发送')
    dialog.innerHTML = `
        <section class="ic-preview">
            <img alt="当前照片">
            <div><button data-prev aria-label="上一张">‹</button><span></span><button data-next aria-label="下一张">›</button></div>
        </section>
        <section class="ic-thread">
            <header><button data-scope="dynamic">动态评论</button><button data-scope="photo">照片评论</button>
                <button data-refresh>刷新</button><button data-close aria-label="关闭">×</button></header>
            <p class="ic-caption"></p>
            <div class="ic-list"></div>
            <footer>
                <div class="ic-quote" hidden><span></span><button aria-label="取消回复">×</button></div>
                <textarea rows="3" aria-label="评论内容"></textarea>
                <div class="ic-clock" hidden>
                    <input type="datetime-local" step="1" aria-label="本地发送时间">
                    <button data-minutes="5">+5 分钟</button><button data-minutes="60">+1 小时</button>
                </div>
                <div class="ic-submit"><label><input type="checkbox"> 定时发送</label>
                    <button data-tasks>任务列表</button><button data-submit></button></div>
                <p class="ic-status" role="status"></p>
                <div class="ic-task" hidden><span></span><button>取消定时</button></div>
            </footer>
        </section>`
    const $ = (selector) => dialog.querySelector(selector)
    const list = $('.ic-list')
    const input = $('textarea')
    const timed = $('input[type=checkbox]')
    const time = $('input[type=datetime-local]')
    const submit = $('[data-submit]')
    const preview = $('.ic-preview')
    const taskBar = $('.ic-task')
    const quote = $('.ic-quote')
    const { photos } = source
    let index = source.index || 0
    let feed = source.feed
    let dynamic = source.scope === 'dynamic'
    let target, selection, task, timer
    let busy = false
    let request = 0
    input.value = source.draft || ''
    timed.checked = !!source.schedule
    time.value = localTime(Date.now() + 5 * 60000)
    document.body.append(dialog)
    dialog.showModal()

    const kind = () => (dynamic ? 'dynamicComment' : 'albumComment')
    function showPhoto() {
        const photo = photos[index]
        $('[data-scope="photo"]').hidden = !photo?.picKey
        preview.hidden = !photo?.url
        if (photo?.url) $('.ic-preview img').src = photo.url
        $('.ic-preview div').hidden = photos.length < 2
        $('.ic-preview span').textContent = `${index + 1} / ${photos.length}`
    }
    function status(text, error = false) {
        $('.ic-status').textContent = text
        $('.ic-status').classList.toggle('ic-error', error)
    }
    function controls() {
        submit.textContent = (timed.checked ? '定时' : '立即') + (selection ? '回复' : '评论')
        submit.disabled = busy || !target || !input.value.trim()
        $('.ic-clock').hidden = !timed.checked
        input.placeholder = selection ? '写下回复…' : dynamic ? '评论这条群动态…' : '评论当前照片…'
    }
    function select(parent, reply) {
        selection = parent ? { commentId: parent.id, replyId: reply?.id } : null
        quote.hidden = !selection
        const item = reply || parent
        $('.ic-quote span').textContent = item ? `回复 ${name(item)} · ${item.content}` : ''
        controls()
        if (item) input.focus()
    }
    function renderTask(next) {
        task = next
        clearInterval(timer)
        taskBar.hidden = !task
        if (!task) return
        const pending = task.state === 'pending'
        const tick = () => {
            const remaining = Math.max(0, Math.ceil((task.at - Date.now()) / 1000))
            const states = {
                pending: `${localTime(task.at).slice(5).replace('T', ' ')} · 还剩 ${Math.floor(remaining / 60)} 分 ${pad(remaining % 60)} 秒`,
                running: '正在发送…',
                done: '已发送',
                failed: task.message || '发送失败',
                canceled: '已取消',
                missed: '已错过',
            }
            $('.ic-task span').textContent = `${task.title} · ${states[task.state]}`
        }
        taskBar.classList.toggle('ic-error', ['failed', 'missed'].includes(task.state))
        $('.ic-task button').hidden = !pending
        tick()
        if (pending) timer = setInterval(tick, 1000)
    }
    function onTasks(_, tasks) {
        if (!task) return
        const next = tasks.find((v) => v.id === task.id)
        const sent = next?.state === 'done' && task.state !== 'done'
        renderTask(next)
        if (sent && !busy) load()
    }
    ipcRenderer.on('scheduledTasksUpdated', onTasks)
    function close() {
        if (!dialog.isConnected) return
        request++
        clearInterval(timer)
        ipcRenderer.removeListener('scheduledTasksUpdated', onTasks)
        dialog.close()
        dialog.remove()
    }
    dialog.addEventListener('cancel', close)
    dialog.addEventListener('close', close)

    async function withBusy(action) {
        if (busy) return
        busy = true
        input.readOnly = true
        controls()
        try {
            await action()
        } catch (error) {
            status(errorText(error), true)
        } finally {
            busy = false
            input.readOnly = false
            controls()
        }
    }

    async function send() {
        if (submit.disabled) return
        const content = input.value.trim()
        const action = { ...target, ...selection, content }
        const at = new Date(time.value).getTime()
        if (timed.checked && !(at > Date.now())) return status('请选择未来的发送时间', true)
        const schedule = timed.checked
        await withBusy(async () => {
            status(schedule ? '正在创建任务…' : '正在发送…')
            if (schedule) {
                const created = await ipcRenderer.invoke('addScheduledTask', kind(), at, action)
                if (!dialog.open) return
                renderTask(created)
            } else {
                await ipcRenderer.invoke('sendGroupComment', kind(), action)
            }
            input.value = ''
            select(null)
            status('')
            if (!schedule && dialog.open) {
                await load()
                status('已发送')
            }
        })
    }

    function row(parent, reply, sender) {
        const item = reply || parent
        const el = document.createElement('article')
        el.className = reply ? 'ic-reply' : 'ic-comment'
        el.innerHTML = '<div><b></b><time></time></div><p></p>'
        el.querySelector('b').textContent = name(item)
        el.querySelector('time').textContent = item.postTime
            ? localTime(item.postTime * 1000)
                  .slice(5, 16)
                  .replace('T', ' ')
            : ''
        el.querySelector('p').textContent = item.content || '［非文字评论］'
        const action = (label, fn) => {
            const button = document.createElement('button')
            button.textContent = label
            button.onclick = (event) => {
                if (event.isTrusted && !busy) fn()
            }
            el.firstChild.append(button)
        }
        if (!reply || dynamic) action('回复', () => select(parent, reply))
        if (sender && item.poster.uin === sender)
            action('删除', () => {
                if (!confirm(reply ? '确定删除这条回复？' : '确定删除这条评论及其全部回复？')) return
                withBusy(async () => {
                    await ipcRenderer.invoke(dynamic ? 'deleteDynamicComment' : 'deleteAlbumComment', {
                        ...target,
                        commentId: parent.id,
                        replyId: reply?.id,
                    })
                    await load()
                })
            })
        list.append(el)
        return el
    }

    async function load(quoted = selection) {
        const current = ++request
        const photo = photos[index]
        target = null
        select(null)
        status('')
        list.textContent = '正在加载评论…'
        showPhoto()
        for (const tab of dialog.querySelectorAll('[data-scope]')) {
            tab.setAttribute('aria-pressed', String(dynamic === (tab.dataset.scope === 'dynamic')))
        }
        const caption = $('.ic-caption')
        caption.textContent = dynamic ? '整条群动态' : '仅当前照片'
        try {
            if (dynamic && !feed?.feedKey) {
                const found = await ipcRenderer.invoke('findGroupDynamic', { groupId, ...(feed || photo) })
                if (current !== request) return
                feed = found
            }
            const selected = dynamic ? { groupId, ...feed } : { groupId, albumId: photo.albumId, picKey: photo.picKey }
            const result = await ipcRenderer.invoke(dynamic ? 'listDynamicComments' : 'listAlbumComments', selected)
            if (current !== request) return
            list.textContent = result.comments.length ? '' : '暂无评论'
            caption.textContent += ` · ${result.total} 条评论`
            let matched = false
            for (const parent of result.comments) {
                const show = (reply) => {
                    const el = row(parent, reply, result.sender)
                    if (quoted?.commentId === parent.id && quoted.replyId === reply?.id) {
                        matched = true
                        select(parent, reply)
                        el.scrollIntoView({ block: 'center' })
                    }
                }
                show()
                for (const reply of parent.replies) show(reply)
            }
            if ((quoted?.commentId || quoted?.replyId) && !matched) {
                throw new Error('未找到原评论或回复，请刷新后重新选择')
            }
            target = selected
            controls()
        } catch (error) {
            if (current === request) list.textContent = errorText(error)
        }
    }

    // 发送、删除、取消均要求真实用户操作，网页脚本不能通过模拟点击创建任务。
    dialog.addEventListener('click', (event) => {
        event.stopPropagation()
        const button = event.target.closest('button')
        if (!button || !event.isTrusted) return
        if (button.matches('[data-close]')) return close()
        if (button.matches('[data-tasks]')) return ipcRenderer.send('openScheduledTasks')
        if (busy) return
        if (button.matches('[data-submit]')) return send()
        if (button.matches('[data-refresh]')) return load()
        if (button.closest('.ic-quote')) return select(null)
        if (button.closest('.ic-task')) return withBusy(() => ipcRenderer.invoke('cancelScheduledTask', task.id))
        if (button.dataset.minutes) time.value = localTime(Date.now() + Number(button.dataset.minutes) * 60000)
        if (button.dataset.scope || button.closest('.ic-preview')) {
            if (button.dataset.scope) {
                const nextDynamic = button.dataset.scope === 'dynamic'
                if (dynamic === nextDynamic) return
                dynamic = nextDynamic
            } else {
                index = (index + (button.hasAttribute('data-next') ? 1 : -1) + photos.length) % photos.length
                // 在同一条动态里翻图，回复对象和正在编辑的定时任务都不变。
                if (dynamic) return showPhoto()
            }
            renderTask(null)
            load(null)
        }
    })
    for (const type of ['keydown', 'keyup', 'keypress', 'pointerdown', 'mousedown', 'mouseup', 'focusin']) {
        dialog.addEventListener(type, (e) => e.stopPropagation())
    }
    timed.onchange = controls
    input.oninput = controls
    load(source)
    input.focus()
}
