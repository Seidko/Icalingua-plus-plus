import { getCookies } from '../ipc/botAndStorage'

/**
 * 群相册照片评论（非公开 cgi，详见 docs/group-album-comment-api.md）
 *
 * 评论接口：POST https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_add_photocmt_v2
 *   - 需要 qzone cookie（uin/skey/p_uin/p_skey）
 *   - g_tk = hash33(p_skey)（注意不是 oicq 的 bot.bkn，那个是 hash33(skey)）
 *   - qzonetoken 每次加载页面都会变，需要现抓相册页 HTML
 *   - topicId = <群号>|<albumId>|<照片 lloc>
 */

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
const INQQ = 'https://h5.qzone.qq.com/groupphoto/inqq'

const albumPageUrl = (groupId: string) => `https://h5.qzone.qq.com/groupphoto/album?inqq=1&groupId=${groupId}`

/** QZone 的 csrf token 算法（初始值 5381） */
const hash33 = (text: string) => {
    let hash = 5381
    for (let i = 0; i < text.length; i++) hash += (hash << 5) + text.charCodeAt(i)
    return hash & 0x7fffffff
}

type QzoneCtx = {
    cookieHeader: string
    uin: string
    g_tk: number
    qzonetoken: string
}

/** 取 cookie，算 g_tk，并现抓 qzonetoken */
const getQzoneCtx = async (groupId: string): Promise<QzoneCtx> => {
    const cookies = await getCookies('qzone.qq.com')
    const cookieHeader = Object.entries(cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ')
    const cookiesMap = cookies as Record<string, string>
    const skey = cookiesMap.p_skey || cookiesMap.skey
    if (!skey) throw new Error('缺少 qzone 登录 cookie（p_skey），请确认已登录且能打开群相册')

    const html = await fetch(albumPageUrl(groupId), {
        headers: { Cookie: cookieHeader, 'User-Agent': UA, Referer: 'https://h5.qzone.qq.com/' },
    }).then((r) => r.text())
    const matched = html.match(
        /g_qzonetoken\s*=\s*window\.shine0callback\s*=\s*\(function\(\)\{\s*try\{\s*return\s*"([0-9a-f]+)"/,
    )
    if (!matched) throw new Error('未能从相册页拿到 qzonetoken（cookie 可能已失效）')

    return {
        cookieHeader,
        uin: String(cookiesMap.uin || '').replace(/^o/, ''),
        g_tk: hash33(skey),
        qzonetoken: matched[1],
    }
}

const ajaxHeaders = (ctx: QzoneCtx, groupId: string) => ({
    Cookie: ctx.cookieHeader,
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
    Referer: albumPageUrl(groupId),
    'User-Agent': UA,
})

/** 取相册信息：ownerUin（评论要的 hostUin/ownerUin）与照片列表 */
export const getGroupAlbumInfo = async (groupId: string, albumId: string) => {
    const ctx = await getQzoneCtx(groupId)
    const body = [
        'cmd=qunGetPhotoList',
        `qunId=${groupId}`,
        `albumId=${encodeURIComponent(albumId)}`,
        `qunid=${groupId}`,
        `albumid=${encodeURIComponent(albumId)}`,
        `uin=${ctx.uin}`,
        `hostUin=${ctx.uin}`,
        'start=0',
        'num=100',
        'getCommentCnt=1',
        'getMemberRole=1',
        'getalbum=1',
        'platform=qzone',
        'inCharset=utf-8',
        'outCharset=utf-8',
        'source=qzone',
        'attach_info=',
    ].join('&')

    const res = await fetch(`${INQQ}?g_tk=${ctx.g_tk}&qzonetoken=${ctx.qzonetoken}`, {
        method: 'POST',
        headers: ajaxHeaders(ctx, groupId),
        body,
    })
    if (!res.ok) throw new Error(`取相册信息失败 HTTP ${res.status}`)
    const json = await res.json()
    if (json.ret !== 0) throw new Error(`取相册信息失败 ret=${json.ret} ${json.msg || ''}`)

    const info = json.data?.albuminfo || {}
    const photos = (json.data?.photolist || []).map((p: any) => ({
        lloc: String(p.lloc),
        uploadTime: Number(p.uUploadTime || 0),
        isCover: p.isCoverPic === 1 || p.isCoverPic === '1',
    }))
    return {
        albumId: String(info.albumid || albumId),
        albumName: String(info.name || ''),
        total: Number(info.total || photos.length),
        ownerUin: String(info.createUin || ''),
        photos,
    }
}

/** 给某张照片发评论，成功返回评论 id */
export const postGroupAlbumPhotoComment = async (options: {
    groupId: string
    albumId: string
    picKey: string
    content: string
    ownerUin: string
}) => {
    const { groupId, albumId, picKey, content, ownerUin } = options
    const ctx = await getQzoneCtx(groupId)
    const body = [
        `uin=${ctx.uin}`,
        `hostUin=${ownerUin}`,
        `topicId=${encodeURIComponent(`${groupId}|${albumId}|${picKey}`)}`,
        `commentUin=${ctx.uin}`,
        `content=${encodeURIComponent(content)}`,
        'richval=',
        'richtype=',
        'inCharset=utf-8',
        'outCharset=utf-8',
        'ref=qunphoto',
        'is_reply=0',
        `ownerUin=${ownerUin}`,
        'private=0',
        'with_fwd=0',
        'to_tweet=0',
        `qzreferrer=${encodeURIComponent(albumPageUrl(groupId))}`,
        `groupId=${groupId}`,
    ].join('&')

    const res = await fetch(
        `https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_add_photocmt_v2?g_tk=${ctx.g_tk}&qzonetoken=${ctx.qzonetoken}`,
        { method: 'POST', headers: ajaxHeaders(ctx, groupId), body },
    )
    const text = await res.text()
    const matched = text.match(/frameElement\.callback\(\s*([\s\S]*?)\s*\);/)
    if (!matched) throw new Error(`评论接口返回无法解析（HTTP ${res.status}）`)
    const json = JSON.parse(matched[1])
    if (json.code !== 0) throw new Error(`评论失败 code=${json.code} ${json.message || ''}`)
    return String(json.data?.id || '')
}
