import { callGroupPhoto, getQzoneCtx } from './groupAlbumComment'

// 群动态的评论区由 albumid + busi_param 标识。批量上传的动态没有照片 lloc，
// 其评论列表可能比所有照片的评论加起来还多。不得回退到第一张照片。
type Params = Record<string, string>
export interface DynamicTarget {
    groupId: string
    albumId: string
    feedKey: string
    srcUin: string
    busi: Params
    realLloc?: string
}

type DynamicAction = DynamicTarget & {
    commentId?: string
    replyId?: string
}

export type DynamicPost = DynamicAction & { content: string; sender: string }

const sameFeed = (a: Params, b: Params) =>
    !!(a?.[2] || a?.[21]) &&
    String(a[2] || '') === String(b?.[2] || '') &&
    String(a[21] || '') === String(b?.[21] || '')

// H5 将 busi_param 平铺为 busi_param.2、busi_param.21 等表单字段。
const fieldsFor = (busi: Params, realLloc?: string) => {
    const fields: Params = {}
    for (const [key, value] of Object.entries(busi)) {
        if (/^\d+$/.test(key)) fields[`busi_param.${key}`] = String(value)
    }
    if (realLloc) fields['busi_param.185'] = realLloc
    return fields
}

/** 从相册照片或「与我相关」定位原动态。只有照片或业务参数确实匹配才返回。 */
export const findGroupDynamic = async (options: {
    groupId: string
    albumId: string
    picKey?: string
    busi?: Params
}): Promise<DynamicTarget> => {
    const { groupId, albumId, picKey, busi } = options
    if (!albumId || (!picKey && !busi)) throw new Error('缺少关联动态信息')
    const ctx = await getQzoneCtx(groupId)
    const seen = new Set<string>()
    let cursor = ''
    do {
        seen.add(cursor)
        const data = await callGroupPhoto(ctx, groupId, 'qunGetFeeds', {
            relation_type: 0,
            refresh_type: cursor ? 2 : 1,
            attach_info: cursor,
        })
        for (const { singlefeed: feed } of data?.all_feeds_data || []) {
            const album = feed?.[5]
            const params = feed?.[18]?.busi_param
            if (album?.albumid !== albumId || !params) continue
            const photos = album.picdata || []
            if (picKey ? !photos.some((photo) => photo.lloc === picKey) : !sameFeed(busi, params)) continue
            return {
                groupId,
                albumId,
                feedKey: String(feed[0]?.feedskey || ''),
                srcUin: String(feed[1]?.user?.uin || ''),
                busi: params,
                realLloc: photos.length === 1 ? photos[0].realLloc : '',
            }
        }
        cursor = Number(data?.hasmore) ? data.attach_info : ''
    } while (cursor && !seen.has(cursor))
    throw new Error('没有找到对应的群动态，请在群动态页查看')
}

const entry = (raw: any) => ({
    id: String(raw.replyid ?? raw.commentid ?? ''),
    content: String(raw.content || '').replace(/^@\{uin:\d+,nick:(.*?),who:1,auto:1\}\s*/, '回复 $1：'),
    postTime: Number(raw.date || 0),
    poster: { uin: String(raw.user?.uin || ''), name: String(raw.user?.nickname || '') },
})

const parseComment = (raw: any): ReturnType<typeof entry> & { replies: ReturnType<typeof entry>[] } => ({
    ...entry(raw),
    replies: (raw.replys || []).filter((r) => r.replyid && !Number(r.isDeleted)).map(entry),
})

export const listGroupDynamicComments = async (
    target: DynamicTarget,
    context?: Awaited<ReturnType<typeof getQzoneCtx>>,
) => {
    const { groupId, albumId, busi, srcUin, feedKey } = target
    if (!albumId || !feedKey || !/^\d+$/.test(srcUin) || !(busi?.[2] || busi?.[21])) throw new Error('无法定位群动态')
    const ctx = context || (await getQzoneCtx(groupId))
    const comments = new Map<string, ReturnType<typeof parseComment>>()
    const seen = new Set<string>()
    let cursor = 'start_count=0'
    do {
        if (seen.has(cursor)) throw new Error('动态评论分页异常，请刷新')
        seen.add(cursor)
        const data = await callGroupPhoto(ctx, groupId, 'qunGetDetail', {
            albumid: albumId,
            ...fieldsFor(busi),
            refresh_type: 2,
            attach_info: cursor,
        })
        const detail = data?.detail_data?.singledetail
        if (!sameFeed(busi, detail?.[18]?.busi_param)) throw new Error('群动态已不存在或目标发生变化')
        // 接口原字段拼写为 commments，包含三个 m。
        for (const raw of detail[10]?.commments || []) {
            if (raw.commentid && !Number(raw.isDeleted)) comments.set(String(raw.commentid), parseComment(raw))
        }
        cursor = data.attach_info
    } while (cursor)
    return { total: comments.size, comments: [...comments.values()], sender: ctx.uin }
}

export const findDynamicParent = (
    list: Awaited<ReturnType<typeof listGroupDynamicComments>>,
    action: DynamicAction,
) => {
    const parent = list.comments.find((c) => c.id === action.commentId)
    const reply = parent?.replies.find((r) => r.id === action.replyId)
    if (action.commentId && !parent) throw new Error('原动态评论已不存在，请刷新')
    if (action.replyId && !reply) throw new Error('原动态回复已不存在，请刷新')
    return { parent, reply }
}

export const postGroupDynamicComment = async (action: DynamicPost) => {
    const { groupId, albumId, srcUin, commentId, content } = action
    const ctx = await getQzoneCtx(groupId)
    if (ctx.uin !== action.sender) throw new Error('登录账号已切换，已停止发送')
    const fields = { ownuin: srcUin, albumId, ...fieldsFor(action.busi, commentId ? undefined : action.realLloc) }
    if (commentId) {
        // 到点时重新校验原评论。回复楼中楼时，按手机端格式标明被回复者。
        const { parent, reply } = findDynamicParent(await listGroupDynamicComments(action, ctx), action)
        const mention = reply ? `@{uin:${reply.poster.uin},nick:${reply.poster.name},who:1,auto:1} ` : ''
        const data = await callGroupPhoto(ctx, groupId, 'qunAddReply', {
            ...fields,
            commentid: commentId,
            commentuin: parent.poster.uin,
            content: mention + content,
        })
        if (!data?.replyid) throw new Error('未返回回复 ID，请刷新确认后再重试')
        return String(data.replyid)
    }
    const data = await callGroupPhoto(ctx, groupId, 'qunAddComment', {
        ...fields,
        srcid: albumId,
        comment_type: 1,
        content,
    })
    if (!data?.commentid) throw new Error('未返回评论 ID，请刷新确认后再重试')
    return String(data.commentid)
}

export const deleteGroupDynamicComment = async (action: DynamicAction) => {
    const { groupId, albumId, srcUin, commentId, replyId } = action
    const ctx = await getQzoneCtx(groupId)
    const { parent, reply } = findDynamicParent(await listGroupDynamicComments(action, ctx), action)
    if (!commentId || (reply || parent).poster.uin !== ctx.uin) throw new Error('只能删除自己的评论或回复')
    await callGroupPhoto(ctx, groupId, replyId ? 'qunDelReply' : 'qunDelComment', {
        albumid: albumId,
        srcuin: srcUin,
        commentid: commentId,
        ...(replyId ? { replyid: replyId } : {}),
        ...fieldsFor(action.busi, action.realLloc),
    })
}
