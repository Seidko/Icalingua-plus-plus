import { getCookies } from '../ipc/botAndStorage'

/**
 * 群相册照片评论（非公开 cgi，详见 docs/group-album-comment-api.md）
 *
 * 用到三个 cgi（都在 .../cgi-bin/upp/ 下，topicId 都是 <群号>|<albumId>|<照片 lloc>）：
 *   - qun_list_photocmt_v2  读评论（含回复）
 *   - qun_add_photocmt_v2   发评论 / 发回复
 *   - qun_del_photocmt_v2   删评论 / 删回复
 *
 * 通用要求：
 *   - 需要 qzone cookie（uin/skey/p_uin/p_skey）
 *   - g_tk = hash33(p_skey)（注意不是 oicq 的 bot.bkn，那个是 hash33(skey)）
 *   - qzonetoken 每次加载页面都会变，需要现抓相册页 HTML
 *   - 真回复是 is_reply=1 + commentId=<父评论 id>；页面自己的回复按钮走 TRPC 且已失效
 *     （4002 / 10075），改走 cgi 这条路是通的
 */

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
const INQQ = 'https://h5.qzone.qq.com/groupphoto/inqq'
const UPP = 'https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp'

const albumPageUrl = (groupId: string) => `https://h5.qzone.qq.com/groupphoto/album?inqq=1&groupId=${groupId}`

/** cgi 都吃 form 表单 */
const formBody = (fields: Record<string, string | number>) =>
    Object.entries(fields)
        .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`)
        .join('&')

/** cgi 返回的是 jsonp：既有 `frameElement.callback({...});` 也有 `_Callback({...});` */
const parseJsonp = (text: string) => {
    const wrapped = text.match(/frameElement\.callback\(\s*([\s\S]*?)\s*\);/)
    const named = text.match(/^[A-Za-z_$][\w$]*\s*\(\s*([\s\S]*?)\s*\)\s*;?\s*$/)
    return JSON.parse(wrapped ? wrapped[1] : named ? named[1] : text)
}

/** 调 upp 下的 cgi，返回 {code,data}；code 非 0 直接抛错（错误信息带上业务名，方便界面直接显示） */
const callUpp = async (
    ctx: QzoneCtx,
    groupId: string,
    cgi: string,
    action: string,
    fields: Record<string, string | number>,
) => {
    const res = await fetch(`${UPP}/${cgi}?g_tk=${ctx.g_tk}&qzonetoken=${ctx.qzonetoken}`, {
        method: 'POST',
        headers: ajaxHeaders(ctx, groupId),
        body: formBody(fields),
    })
    if (!res.ok) throw new Error(`${action}失败 HTTP ${res.status}`)
    const json = parseJsonp(await res.text())
    if (json.code !== 0) throw new Error(`${action}失败 code=${json.code} ${json.message || ''}`)
    return json as { code: number; message?: string; data?: any }
}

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
export const getQzoneCtx = async (groupId: string): Promise<QzoneCtx> => {
    if (!/^\d+$/.test(groupId)) throw new Error('群号无效')
    const cookies = await getCookies('qzone.qq.com')
    const cookieHeader = Object.entries(cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ')
    const skey = cookies.p_skey || cookies.skey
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
        uin: String(cookies.uin || '').replace(/^o/, ''),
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

/** 群动态、相册共用的 H5 接口，单个 cmd 的结果直接在 data 下。 */
export const callGroupPhoto = async (
    ctx: QzoneCtx,
    groupId: string,
    cmd: string,
    fields: Record<string, string | number>,
) => {
    const res = await fetch(`${INQQ}?g_tk=${ctx.g_tk}&qzonetoken=${ctx.qzonetoken}`, {
        method: 'POST',
        headers: ajaxHeaders(ctx, groupId),
        body: formBody({
            ...fields,
            cmd,
            qunid: groupId,
            uin: ctx.uin,
            format: 'json',
            inCharset: 'utf-8',
            outCharset: 'utf-8',
        }),
    })
    if (!res.ok) throw new Error(`${cmd} 失败 HTTP ${res.status}`)
    const json = await res.json()
    if (json.ret !== 0) throw new Error(`${cmd} 失败 ret=${json.ret} ${json.msg || ''}`)
    return json.data
}

/** 需要验证目标时逐页查找，取相册信息（如删除评论）只需第一页。 */
export const getGroupAlbumInfo = async (groupId: string, albumId: string, picKey?: string) => {
    const ctx = await getQzoneCtx(groupId)
    const photos: { lloc: string; uploadTime: number; isCover: boolean }[] = []
    const seen = new Set<string>()
    let info
    do {
        const data = await callGroupPhoto(ctx, groupId, 'qunGetPhotoList', {
            qunId: groupId,
            albumId,
            albumid: albumId,
            hostUin: ctx.uin,
            start: photos.length,
            num: 100,
            getCommentCnt: 1,
            getMemberRole: 1,
            getalbum: 1,
            platform: 'qzone',
            source: 'qzone',
            attach_info: '',
        })
        info ??= data?.albuminfo || {}
        const page = data?.photolist || []
        if (!page.length || seen.has(page[0].lloc)) break
        seen.add(page[0].lloc)
        for (const p of page)
            photos.push({
                lloc: String(p.lloc),
                uploadTime: Number(p.uUploadTime || 0),
                isCover: p.isCoverPic === 1 || p.isCoverPic === '1',
            })
        if (!picKey || page.some((p) => p.lloc === picKey)) break
    } while (photos.length < Number(info.total))
    return {
        albumId: String(info.albumid || albumId),
        albumName: String(info.name || ''),
        total: Number(info.total || photos.length),
        ownerUin: String(info.createUin || ''),
        sender: ctx.uin,
        photos,
    }
}

/** 评论列表：顶层评论，每条带自己的回复 */
export const listGroupAlbumComments = async (options: { groupId: string; albumId: string; picKey: string }) => {
    const { groupId, albumId, picKey } = options
    const ctx = await getQzoneCtx(groupId)
    const query = new URLSearchParams({
        inCharset: 'utf-8',
        outCharset: 'utf-8',
        uin: ctx.uin,
        hostUin: ctx.uin,
        ref: 'qunphoto',
        format: 'jsonp',
        start: '0',
        num: '50',
        topicId: `${groupId}|${albumId}|${picKey}`,
        g_tk: String(ctx.g_tk),
        qzonetoken: ctx.qzonetoken,
        callback: '_Callback',
    })

    const res = await fetch(`${UPP}/qun_list_photocmt_v2?${query}`, { headers: ajaxHeaders(ctx, groupId) })
    if (!res.ok) throw new Error(`取评论失败 HTTP ${res.status}`)
    const json = parseJsonp(await res.text())
    if (json.code !== 0) throw new Error(`取评论失败 code=${json.code} ${json.message || ''}`)

    // 注意这里是 poster:{ id, name }，不是 { uin, nickname }
    const poster = (raw: any) => ({ uin: String(raw?.id ?? raw?.uin ?? ''), name: String(raw?.name || '') })
    const reply = (raw: any) => ({
        id: String(raw?.id ?? raw?.replyid ?? ''),
        content: String(raw?.content || ''),
        postTime: Number(raw?.postTime || 0),
        poster: poster(raw?.poster),
    })
    const comments = (json.data?.comments || []).map((raw: any) => ({
        id: String(raw?.id ?? raw?.commentid ?? ''),
        content: String(raw?.content || ''),
        postTime: Number(raw?.postTime || 0),
        poster: poster(raw?.poster),
        replies: (raw?.replies || []).map(reply),
    }))
    return { total: Number(json.data?.total || comments.length), comments, sender: ctx.uin }
}

/**
 * 给某张照片发评论，成功返回评论 id。
 * 传了 commentId 就是回复那条评论（真回复，而不是往正文里塞「回复 X：」）
 */
export const postGroupAlbumPhotoComment = async (options: {
    groupId: string
    albumId: string
    picKey: string
    content: string
    ownerUin: string
    sender?: string
    commentId?: string
}) => {
    const { groupId, albumId, picKey, content, ownerUin, commentId } = options
    const ctx = await getQzoneCtx(groupId)
    if (options.sender && options.sender !== ctx.uin) throw new Error('登录账号已切换，已停止发送')
    const json = await callUpp(ctx, groupId, 'qun_add_photocmt_v2', commentId ? '发回复' : '发评论', {
        uin: ctx.uin,
        hostUin: ownerUin,
        topicId: `${groupId}|${albumId}|${picKey}`,
        commentUin: ctx.uin,
        content,
        richval: '',
        richtype: '',
        inCharset: 'utf-8',
        outCharset: 'utf-8',
        ref: 'qunphoto',
        is_reply: commentId ? 1 : 0,
        ...(commentId ? { commentId } : {}),
        ownerUin,
        private: 0,
        with_fwd: 0,
        to_tweet: 0,
        qzreferrer: albumPageUrl(groupId),
        groupId,
    })
    if (!json.data?.id) throw new Error('未返回评论 ID，请刷新确认后再重试')
    return String(json.data.id)
}

/** 删评论 / 删回复：不传 replyId 就是删整条评论（连它下面的回复一起） */
export const deleteGroupAlbumComment = async (options: {
    groupId: string
    albumId: string
    picKey: string
    commentId: string
    replyId?: string
    ownerUin?: string
}) => {
    const { groupId, albumId, picKey, commentId, replyId } = options
    const ownerUin = options.ownerUin || (await getGroupAlbumInfo(groupId, albumId)).ownerUin
    const ctx = await getQzoneCtx(groupId)
    await callUpp(ctx, groupId, 'qun_del_photocmt_v2', '删评论', {
        uin: ctx.uin,
        hostUin: ownerUin,
        topicId: `${groupId}|${albumId}|${picKey}`,
        commentUin: ctx.uin,
        is_reply: replyId ? 1 : 0,
        commentId,
        ...(replyId ? { replyId } : {}),
        inCharset: 'utf-8',
        outCharset: 'utf-8',
        ref: 'qunphoto',
    })
}
