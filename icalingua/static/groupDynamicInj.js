// 群动态与「与我相关」原本依赖手机 QQ 的 mqq 接口打开图片、评论输入和详情。
// 在捕获阶段接管这些点击。原生点赞、展开文字、滚动分页仍交给 H5。
function readFeed(item) {
    const { albumid: albumId, busiparam, srcuin: srcUin, feedskey: feedKey, reallloc: realLloc } = item.dataset
    const busi = JSON.parse(busiparam || '{}')
    if (!albumId || !(busi[2] || busi[21])) throw new Error('这条动态缺少目标信息')
    return { albumId, busi, srcUin, feedKey, realLloc }
}

function readPhotos(item, albumId) {
    return [...item.querySelectorAll('.j-pic, .related-img')].map((pic) => {
        const background = pic.style.backgroundImage.match(/url\(["']?([^"')]+)/)?.[1]
        const url = pic.dataset.img || background || ''
        // 部分通知只有预览图，不根据图片 URL 猜测照片 ID。
        return { albumId, picKey: pic.dataset.lloc, url }
    })
}

export function setupDynamic({ openComments, notify, navigate }) {
    const scan = () => {
        for (const item of document.querySelectorAll('.j-feed-item')) {
            if (item.querySelector('.ic-actions')) continue
            const box = document.createElement('div')
            box.className = 'ic-actions'
            box.innerHTML = `<button type="button">查看动态评论</button><button type="button" data-schedule>定时评论</button>`
            item.append(box)
        }
    }
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true })
    scan()
    document.addEventListener(
        'click',
        (event) => {
            const el = event.target
            const item = el.closest('.j-feed-item')
            if (!item || el.closest('.j-like, .j-packup, .j-unfold, .j-fold')) return
            event.preventDefault()
            event.stopPropagation()
            try {
                const feed = readFeed(item)
                if (el.closest('.album-cover, .album-name, .album-count')) return navigate('album', feed.albumId)
                const picture = el.closest('.j-pic')
                const index = Math.max(0, [...item.querySelectorAll('.j-pic')].indexOf(picture))
                openComments({
                    scope: 'dynamic',
                    feed,
                    photos: readPhotos(item, feed.albumId),
                    index,
                    commentId: el.closest('[data-commentid]')?.dataset.commentid,
                    replyId: el.closest('[data-replyid]')?.dataset.replyid,
                    schedule: !!el.closest('[data-schedule]'),
                })
            } catch (error) {
                notify(error.message)
            }
        },
        true,
    )
}
