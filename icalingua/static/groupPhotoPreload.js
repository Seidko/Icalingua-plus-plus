import { ipcRenderer } from 'electron'
import { setupAlbum } from './groupAlbumInj'
import { setupDynamic } from './groupDynamicInj'
import { openCommentDialog } from './groupPhotoComments'
import styles from './groupPhoto.css'

const groupId = process.argv.find((arg) => arg.startsWith('--group-photo='))?.split('=')[1]
const uin = () => document.cookie.match(/(?:^|;\s*)uin=o?(\d+)/)?.[1]
const origin = 'https://h5.qzone.qq.com'
const root = '/groupphoto'

function page() {
    if (location.origin !== origin || !/^\d+$/.test(groupId)) return
    if (location.pathname === `${root}/album` && new URLSearchParams(location.search).get('groupId') === groupId)
        return 'album'
    if (location.pathname === `${root}/inqq/recent/${groupId}/groupphoto`) return 'recent'
    if (location.pathname === `${root}/inqq/relatedme/${groupId}/${uin()}/groupphoto`) return 'relatedme'
}

function notify(message) {
    document.querySelector('.ic-notice')?.remove()
    const notice = document.createElement('div')
    notice.className = 'ic-notice'
    notice.textContent = message
    document.body.append(notice)
    setTimeout(() => notice.remove(), 4000)
}

function navigate(tab, albumId) {
    // 电脑版相册的 <base> 指向 qzs.qq.com，连以 / 开头的路径都会被解析到静态资源域名。
    const base = `${origin}${root}`
    if (tab === 'album') {
        const album = albumId ? `&icAlbum=${encodeURIComponent(albumId)}` : ''
        location.assign(`${base}/album?inqq=1&groupId=${groupId}${album}`)
    } else if (tab === 'relatedme') {
        const account = uin()
        if (!account) return notify('没有获取到登录账号，请重新登录')
        location.assign(`${base}/inqq/relatedme/${groupId}/${account}/groupphoto`)
    } else location.assign(`${base}/inqq/recent/${groupId}/groupphoto`)
}

function boot() {
    const tab = page()
    if (!tab) return
    const style = document.createElement('style')
    style.textContent = styles
    document.head.append(style)
    document.body.dataset.icPage = tab
    const nav = document.createElement('nav')
    nav.className = 'ic-nav'
    nav.innerHTML = `<button data-tab="recent">群动态</button><button data-tab="album">群相册</button>
        <button data-tab="relatedme">与我相关</button><button data-tasks>定时任务</button>`
    nav.querySelector(`[data-tab="${tab}"]`).setAttribute('aria-current', 'page')
    nav.addEventListener('click', (event) => {
        const button = event.target.closest('button')
        if (!button || !event.isTrusted) return
        if (button.dataset.tab) navigate(button.dataset.tab)
        else ipcRenderer.send('openScheduledTasks')
    })
    document.body.prepend(nav)
    const options = { openComments: (source) => openCommentDialog(groupId, source), notify, navigate }
    if (tab === 'album') setupAlbum(options)
    else setupDynamic(options)
}

document.addEventListener('DOMContentLoaded', boot, { once: true })
