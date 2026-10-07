// 群相册「评论框」定时发送控件
//
// 由 icalingua/src/main/utils/groupWebApps.ts 的 openGroupAlbum() 作为 preload 注入
// （contextIsolation: false），所以可以直接操作 H5 页面的 DOM。
//
// 这里只做两件事：
//   1. 在评论框旁放定时控件：取目标照片（albumId + picKey）、取评论内容、取发送时间，
//      交给主进程的定时队列（src/main/utils/scheduledTasks.ts）按点发送，所以相册窗口关掉也照样发；
//   2. 评论浮层：列出当前照片的评论，可以「定时回复」某条评论（真回复）或「删除」自己的评论 / 回复。
// 任务在「Icalingua++ → 定时任务」里查看、改期、取消；删除是即时动作，不进队列。
const { ipcRenderer } = require('electron')

;(() => {
    const MARK = 'data-icalingua-sched'
    const PREFIX = '[群相册定时]'
    const state = { taskId: null, at: 0, tick: null, photo: null, panel: null }

    const log = (...args) => console.log(PREFIX, ...args)
    const pad = (n) => String(n).padStart(2, '0')

    const fmtRemain = (ms) => {
        const s = Math.max(0, Math.round(ms / 1000))
        if (s < 60) return `${s} 秒`
        if (s < 3600) return `${Math.floor(s / 60)} 分 ${pad(s % 60)} 秒`
        return `${Math.floor(s / 3600)} 小时 ${pad(Math.floor((s % 3600) / 60))} 分`
    }

    const groupId = () => new URLSearchParams(location.search).get('groupId') || ''
    const myUin = () => (document.cookie.match(/(?:^|;\s*)uin=o?(\d+)/) || [])[1] || ''
    const errText = (error) =>
        String(error?.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

    const link = (text, onClick, color) => {
        const a = document.createElement('a')
        a.href = 'javascript:;'
        a.textContent = text
        a.style.cssText = `cursor:pointer;color:${color || '#4a90d9'}`
        a.addEventListener('click', onClick)
        return a
    }

    /** 当前照片：从大图 URL 反推 albumId 与 picKey（就是评论 topicId 的第二、三段） */
    function currentPhoto() {
        const img = document.querySelector(
            '#js-viewer-main img, #js-viewer-figure img, .photo_figure img, li.js-photo-item img.js-group-photo',
        )
        const matched = (img?.src || '').match(/\/qun-qungz\/([^/]+)\/([^/]+)\//)
        return matched ? { albumId: matched[1], picKey: decodeURIComponent(matched[2]) } : null
    }

    /** 评论内容：控件有「真实内容层 / 占位层」两个，取文本最长的那个 */
    function readContent(poster) {
        let content = ''
        for (const el of poster.querySelectorAll('[id$="_content_content"], [id$="_substitutor_content"]')) {
            const text = (el.innerText || el.textContent || '').trim()
            if (text.length > content.length) content = text
        }
        return content
    }

    const setStatus = (ui, text, color) => {
        ui.status.textContent = text
        ui.status.style.color = color || ''
    }

    const stopTick = (ui) => {
        if (state.tick) clearInterval(state.tick)
        state.tick = null
        ui.btn.textContent = '定时'
        ui.btn.style.color = ''
    }

    /** 时间框里的时间，已过就顺延到明天 */
    function readAt(ui) {
        const [hh, mm] = (ui.time.value || '').split(':').map(Number)
        if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null
        const at = new Date()
        at.setHours(hh, mm, 0, 0)
        if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1)
        return at
    }

    /** 提交定时任务：真正的发送由主进程负责；comment 有值就是回复那条评论 */
    async function schedule(ui, comment) {
        const at = readAt(ui)
        if (!at) return setStatus(ui, '先选时间')
        const content = readContent(ui.poster || document)
        if (!content) return setStatus(ui, '评论内容为空')
        const photo = currentPhoto()
        if (!photo) return setStatus(ui, '没找到目标照片，请打开照片大图')

        ui.btn.textContent = '提交中'
        try {
            const task = await ipcRenderer.invoke('addScheduledTask', 'albumComment', at.getTime(), {
                groupId: groupId(),
                albumId: photo.albumId,
                picKey: photo.picKey,
                content,
                ...(comment ? { commentId: comment.id } : {}),
            })
            state.taskId = task.id
            state.at = task.at
            const what = comment ? `回复 ${comment.poster.name || comment.poster.uin}` : '评论'
            ui.btn.textContent = '取消'
            ui.btn.style.color = '#ff6b6b'
            if (state.tick) clearInterval(state.tick)
            const tick = () =>
                setStatus(
                    ui,
                    `${what} · ${pad(at.getHours())}:${pad(at.getMinutes())} 发送 · 剩 ${fmtRemain(task.at - Date.now())}`,
                    '#2c7a2c',
                )
            tick()
            state.tick = setInterval(tick, 1000)
            log('已加入定时任务', task.id, new Date(task.at).toLocaleString(), photo.picKey)
        } catch (error) {
            stopTick(ui)
            setStatus(ui, errText(error), '#b3402f')
        }
    }

    /** 取消刚提交的任务；其它任务在「Icalingua++ → 定时任务」窗口里管理 */
    async function cancel(ui) {
        const id = state.taskId
        stopTick(ui)
        state.taskId = null
        if (!id) return
        try {
            await ipcRenderer.invoke('cancelScheduledTask', id)
            setStatus(ui, '已取消')
        } catch (error) {
            setStatus(ui, errText(error), '#b3402f')
        }
    }

    function inject(poster) {
        // 自己占一行、贴在评论框下面：塞进页面自带的 .op 悬浮工具条（只有 260 宽，还要和表情/图片图标挤一行）会被顶到相片外面
        if (poster.querySelector(`[${MARK}-box]`)) return

        const box = document.createElement('div')
        box.setAttribute(`${MARK}-box`, '1')
        box.style.cssText =
            'display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;margin-top:4px;font-size:12px;line-height:1.5;max-width:100%;min-width:0'
        box.innerHTML =
            '<input type="time" data-icalingua-sched-time style="flex:none;background:transparent;border:1px solid #cfcfcf;border-radius:3px;color:inherit;font-size:12px;padding:1px 2px;width:78px">' +
            '<a href="javascript:;" data-icalingua-sched-btn style="flex:none;cursor:pointer;padding:2px 6px;border:1px solid #cfcfcf;border-radius:3px;color:#4a90d9">定时</a>' +
            '<a href="javascript:;" data-icalingua-sched-list style="flex:none;cursor:pointer;padding:2px 6px;border:1px solid #cfcfcf;border-radius:3px;color:#4a90d9">评论</a>' +
            '<span data-icalingua-sched-status style="flex:1 1 100%;min-width:0;white-space:normal;word-break:break-word;opacity:.75"></span>'

        const ui = {
            poster,
            time: box.querySelector('[data-icalingua-sched-time]'),
            btn: box.querySelector('[data-icalingua-sched-btn]'),
            list: box.querySelector('[data-icalingua-sched-list]'),
            status: box.querySelector('[data-icalingua-sched-status]'),
        }
        const next = new Date(Date.now() + 60 * 1000)
        ui.time.value = `${pad(next.getHours())}:${pad(next.getMinutes())}`

        ui.btn.addEventListener('click', () => {
            if (state.tick) cancel(ui)
            else schedule(ui)
        })
        ui.list.addEventListener('click', () => togglePanel(ui))

        poster.appendChild(box)
        log('已注入定时控件')
    }

    /** 评论浮层：列出当前照片的评论，可定时回复 / 删除 */
    function togglePanel(ui) {
        if (state.panel && state.panel.style.display === 'block') {
            state.panel.style.display = 'none'
            return
        }
        openPanel(ui)
    }

    async function openPanel(ui) {
        const photo = currentPhoto()
        if (!photo) return setStatus(ui, '没找到目标照片，请打开照片大图')
        state.photo = photo

        let panel = state.panel
        if (!panel) {
            panel = document.createElement('div')
            panel.setAttribute('data-icalingua-cmt-panel', '1')
            panel.style.cssText =
                'position:fixed;right:12px;bottom:12px;width:330px;max-height:56vh;overflow:auto;background:#fff;' +
                'border:1px solid #ddd;border-radius:6px;box-shadow:0 4px 16px rgba(0,0,0,.18);z-index:2147483647;' +
                'font-size:12px;line-height:1.6;color:#333;text-align:left'
            document.body.appendChild(panel)
            state.panel = panel
        }
        panel.style.display = 'block'
        panel.textContent = '载入评论…'
        try {
            const { total, comments } = await ipcRenderer.invoke('listAlbumComments', {
                groupId: groupId(),
                albumId: photo.albumId,
                picKey: photo.picKey,
            })
            renderPanel(ui, total, comments)
        } catch (error) {
            panel.textContent = errText(error)
        }
    }

    function renderPanel(ui, total, comments) {
        const panel = state.panel
        panel.textContent = ''

        const head = document.createElement('div')
        head.style.cssText =
            'position:sticky;top:0;background:#fff;border-bottom:1px solid #eee;padding:6px 8px'
        const headRow = document.createElement('div')
        headRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px'
        const title = document.createElement('span')
        title.textContent = `${total} 条评论`
        headRow.appendChild(title)
        const headOps = document.createElement('span')
        headOps.style.cssText = 'display:flex;gap:8px;flex:none'
        headOps.appendChild(link('刷新', () => openPanel(ui)))
        headOps.appendChild(link('关闭', () => (panel.style.display = 'none'), '#888'))
        headRow.appendChild(headOps)
        head.appendChild(headRow)
        const target = document.createElement('div')
        target.style.cssText = 'margin-top:2px;color:#999;word-break:break-all'
        target.textContent = `照片 ${state.photo.picKey}`
        head.appendChild(target)
        panel.appendChild(head)

        if (!comments.length) {
            const empty = document.createElement('div')
            empty.style.cssText = 'padding:10px;color:#999'
            empty.textContent = '这条照片还没有评论'
            panel.appendChild(empty)
            return
        }
        for (const comment of comments) {
            panel.appendChild(commentRow(ui, comment))
            for (const reply of comment.replies) panel.appendChild(replyRow(ui, comment, reply))
        }
    }

    function contentLine(item) {
        const line = document.createElement('div')
        const who = document.createElement('b')
        who.textContent = `${item.poster.name || item.poster.uin}：`
        line.appendChild(who)
        line.appendChild(document.createTextNode(item.content))
        return line
    }

    /** 顶层评论：可以定时回复它；自己的评论可以删 */
    function commentRow(ui, comment) {
        const box = document.createElement('div')
        box.style.cssText = 'padding:6px 8px;border-bottom:1px solid #f0f0f0'
        box.appendChild(contentLine(comment))

        const ops = document.createElement('div')
        ops.style.cssText = 'margin-top:3px;display:flex;gap:10px'
        ops.appendChild(
            link('定时回复', async () => {
                await schedule(ui, comment)
                if (state.panel) state.panel.style.display = 'none'
            }),
        )
        if (comment.poster.uin && comment.poster.uin === myUin()) {
            ops.appendChild(link('删除', () => removeComment(ui, comment), '#c0392b'))
        }
        box.appendChild(ops)
        return box
    }

    /** 回复：QZone 只有两级，所以这里只给「删自己的回复」入口 */
    function replyRow(ui, comment, reply) {
        const box = document.createElement('div')
        box.style.cssText = 'padding:6px 8px 6px 20px;border-bottom:1px solid #f0f0f0;background:#fafafa'
        box.appendChild(contentLine(reply))

        if (reply.poster.uin && reply.poster.uin === myUin()) {
            const ops = document.createElement('div')
            ops.style.cssText = 'margin-top:3px;display:flex;gap:10px'
            ops.appendChild(link('删除', () => removeComment(ui, comment, reply), '#c0392b'))
            box.appendChild(ops)
        }
        return box
    }

    /** 删除是即时动作（不进定时队列）：不给 reply 就是删整条评论，连它下面的回复一起删 */
    async function removeComment(ui, comment, reply) {
        const what = reply ? '这条回复' : '这条评论（以及它下面的回复）'
        if (!window.confirm(`确定删除${what}？`)) return
        try {
            await ipcRenderer.invoke('deleteAlbumComment', {
                groupId: groupId(),
                albumId: state.photo.albumId,
                picKey: state.photo.picKey,
                commentId: comment.id,
                ...(reply ? { replyId: reply.id } : {}),
            })
            log('已删除', reply ? reply.id : comment.id)
            openPanel(ui)
        } catch (error) {
            window.alert(errText(error))
        }
    }

    function scan() {
        for (const poster of document.querySelectorAll('.qz-poster')) inject(poster)
    }

    function boot() {
        new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true })
        scan()
        window.__icalinguaAlbumSched = {
            version: 3,
            scan,
            state,
            // 调试/自检用：在页面控制台里可以直接看会取到什么目标与内容
            debug: (root) => ({
                groupId: groupId(),
                photo: currentPhoto(),
                content: readContent(root || document),
            }),
        }
        log('已加载')
    }

    // preload 执行时 documentElement 可能还不存在，等 DOM 可用再挂 observer
    if (document.readyState === 'loading' && !document.documentElement) {
        document.addEventListener('DOMContentLoaded', boot)
    } else {
        boot()
    }
})()
