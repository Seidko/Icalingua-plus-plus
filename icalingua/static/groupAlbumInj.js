// 群相册「评论框」定时发送控件
//
// 由 icalingua/src/main/utils/groupWebApps.ts 的 openGroupAlbum() 作为 preload 注入
// （contextIsolation: false），所以可以直接操作 H5 页面的 DOM。
//
// 这里只做三件事：取目标照片（albumId + picKey）、取评论内容、取发送时间，
// 然后交给主进程的定时队列（src/main/utils/groupAlbumScheduler.ts）按点发送。
// 这样相册窗口关掉也照样发；任务可在「Icalingua++ → 定时任务」里查看和取消。
const { ipcRenderer } = require('electron')

;(() => {
    const MARK = 'data-icalingua-sched'
    const PREFIX = '[群相册定时]'
    const state = { taskId: null, at: 0, tick: null }

    const log = (...args) => console.log(PREFIX, ...args)
    const pad = (n) => String(n).padStart(2, '0')

    const fmtRemain = (ms) => {
        const s = Math.max(0, Math.round(ms / 1000))
        if (s < 60) return `${s} 秒`
        if (s < 3600) return `${Math.floor(s / 60)} 分 ${pad(s % 60)} 秒`
        return `${Math.floor(s / 3600)} 小时 ${pad(Math.floor((s % 3600) / 60))} 分`
    }

    const groupId = () => new URLSearchParams(location.search).get('groupId') || ''
    const shortKey = (key) => (String(key).length > 14 ? `${key.slice(0, 8)}…${key.slice(-4)}` : String(key))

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

    /** 提交定时任务：真正的发送由主进程负责 */
    async function submit(ui, poster) {
        const [hh, mm] = ui.time.value.split(':').map(Number)
        if (!Number.isFinite(hh) || !Number.isFinite(mm)) return setStatus(ui, '先选时间')
        const content = readContent(poster)
        if (!content) return setStatus(ui, '评论内容为空')
        const photo = currentPhoto()
        if (!photo) return setStatus(ui, '没找到目标照片，请打开照片大图')

        const at = new Date()
        at.setHours(hh, mm, 0, 0)
        // 时间已过就顺延到明天
        if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1)

        ui.btn.textContent = '提交中'
        try {
            const task = await ipcRenderer.invoke('addScheduledTask', 'albumComment', at.getTime(), {
                groupId: groupId(),
                albumId: photo.albumId,
                picKey: photo.picKey,
                content,
            })
            state.taskId = task.id
            state.at = task.at
            ui.btn.textContent = '取消'
            ui.btn.style.color = '#ff6b6b'
            const tick = () =>
                setStatus(
                    ui,
                    `照片 ${shortKey(photo.picKey)} · ${pad(hh)}:${pad(mm)} 发送 · 剩 ${fmtRemain(task.at - Date.now())}`,
                    '#2c7a2c',
                )
            tick()
            state.tick = setInterval(tick, 1000)
            log('已加入定时任务', task.id, new Date(task.at).toLocaleString(), photo.picKey)
        } catch (error) {
            stopTick(ui)
            setStatus(
                ui,
                String(error?.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''),
                '#b3402f',
            )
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
            setStatus(ui, String(error?.message || error), '#b3402f')
        }
    }

    function inject(wrapper) {
        const op = wrapper.querySelector('.qz-poster-ft > .op') || wrapper.querySelector('.op')
        if (!op || op.hasAttribute(MARK)) return
        op.setAttribute(MARK, '1')

        const box = document.createElement('span')
        box.setAttribute('data-icalingua-sched-box', '1')
        box.style.cssText =
            'display:inline-flex;align-items:center;gap:4px;margin-left:8px;font-size:12px;vertical-align:middle'
        box.innerHTML =
            '<input type="time" data-icalingua-sched-time style="background:transparent;border:1px solid #cfcfcf;border-radius:3px;color:inherit;font-size:12px;padding:1px 2px;width:78px">' +
            '<a href="javascript:;" data-icalingua-sched-btn style="cursor:pointer;padding:2px 6px;border:1px solid #cfcfcf;border-radius:3px;color:#4a90d9">定时</a>' +
            '<span data-icalingua-sched-status style="opacity:.75;white-space:nowrap"></span>'

        const ui = {
            root: wrapper,
            time: box.querySelector('[data-icalingua-sched-time]'),
            btn: box.querySelector('[data-icalingua-sched-btn]'),
            status: box.querySelector('[data-icalingua-sched-status]'),
        }
        const next = new Date(Date.now() + 60 * 1000)
        ui.time.value = `${pad(next.getHours())}:${pad(next.getMinutes())}`

        ui.btn.addEventListener('click', () => {
            if (state.tick) cancel(ui)
            else submit(ui, wrapper)
        })

        op.appendChild(box)
        log('已注入定时控件')
    }

    function scan() {
        for (const wrapper of document.querySelectorAll('#js-cmt-poster-wrapper, .qz-poster')) {
            inject(wrapper.closest('#js-cmt-poster-wrapper') || wrapper)
        }
    }

    function boot() {
        new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true })
        scan()
        window.__icalinguaAlbumSched = {
            version: 2,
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
