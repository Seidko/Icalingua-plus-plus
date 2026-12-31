// 只从当前大图取目标。缩略图与大图同时存在，按文档顺序查询会误选第一张。
export function currentPhoto(poster) {
    const viewer = poster.closest('#js-viewer-container, .js-viewer-container')
    const image = viewer?.querySelector('#js-img-disp')
    if (!image?.getClientRects().length || !image.complete || !image.naturalWidth) return null
    const url = image.currentSrc || image.src
    const match = url.match(/\/qun-qungz\/([^/]+)\/([^/]+)\//)
    if (!match) return null
    return { albumId: decodeURIComponent(match[1]), picKey: decodeURIComponent(match[2]), url }
}

function readContent(poster) {
    // QQ 的评论框包含两个内容层，可能只填了其中一个。
    let content = ''
    for (const el of poster.querySelectorAll('[id$="_content_content"], [id$="_substitutor_content"]')) {
        const text = (el.innerText || el.textContent || '').trim()
        if (text.length > content.length) content = text
    }
    return content
}

export function setupAlbum({ openComments, notify }) {
    let albumId = new URLSearchParams(location.search).get('icAlbum')
    const scan = () => {
        // 首屏可能已经带着相册 HTML，页面脚本到 load 时才会接管链接。
        if (albumId && document.readyState === 'complete') {
            const item = [...document.querySelectorAll('.js_albumList_item')].find((el) =>
                [el.dataset.id, el.dataset.aid].includes(albumId),
            )
            const link = item?.querySelector('.js_gotoAlbum_btn')
            if (link) {
                albumId = null
                // 等 H5 为新渲染的相册列表绑定完点击事件。
                setTimeout(() => link.click(), 0)
            }
        }
        for (const poster of document.querySelectorAll('#js-viewer-container #js-cmt-poster-wrapper .qz-poster')) {
            if (poster.querySelector('.ic-actions')) continue
            const box = document.createElement('div')
            box.className = 'ic-actions'
            box.innerHTML = `<button type="button" data-scope="photo">照片评论与定时</button>
                <button type="button" data-scope="dynamic">关联动态</button>`
            // 阻止 QQ 编辑器抢回焦点。
            for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'keydown', 'focusin']) {
                box.addEventListener(type, (e) => e.stopPropagation())
            }
            box.addEventListener('click', (e) => {
                e.stopPropagation()
                const scope = e.target.closest('button')?.dataset.scope
                if (!scope) return
                const photo = currentPhoto(poster)
                if (!photo) return notify('未能识别当前大图，请等照片加载后重试')
                openComments({ scope, photos: [photo], draft: readContent(poster) })
            })
            poster.append(box)
        }
    }
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true })
    if (albumId) window.addEventListener('load', scan, { once: true })
    scan()
}
