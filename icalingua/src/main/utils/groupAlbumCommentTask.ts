import { getGroupAlbumInfo, listGroupAlbumComments, postGroupAlbumPhotoComment } from './groupAlbumComment'
import {
    DynamicPost,
    DynamicTarget,
    findDynamicParent,
    listGroupDynamicComments,
    postGroupDynamicComment,
} from './groupDynamicComment'
import { registerTaskKind, TaskKindDefinition } from './scheduledTasks'

type AlbumComment = Awaited<ReturnType<typeof listGroupAlbumComments>>['comments'][number]

const clip = (text: string, max = 14) => (text.length > max ? `${text.slice(0, max)}…` : text)

const validatePhoto: TaskKindDefinition['validate'] = async (payload) => {
    const { groupId, albumId, picKey, content, commentId } = payload || {}
    if (!groupId || !albumId || !picKey || !content || !String(content).trim()) throw new Error('参数不完整')
    const info = await getGroupAlbumInfo(String(groupId), String(albumId), String(picKey))
    if (!info.photos.some((photo) => photo.lloc === picKey)) throw new Error('目标照片已不存在')

    // 回复任务：先确认那条评论还在，顺便把对方昵称写进任务说明
    let parent: AlbumComment
    if (commentId) {
        const listed = await listGroupAlbumComments({
            groupId: String(groupId),
            albumId: String(albumId),
            picKey: String(picKey),
        })
        parent = listed.comments.find((comment) => comment.id === String(commentId))
        if (!parent) throw new Error('目标评论已不存在')
    }

    return {
        title: commentId ? '群相册回复' : '群相册评论',
        detail:
            `群 ${groupId} · ${info.albumName || '未命名相册'}` +
            (parent ? ` · 回复 ${parent.poster.name || parent.poster.uin}: ${clip(parent.content)}` : ''),
        preview: String(content).trim(),
        payload: {
            groupId: String(groupId),
            albumId: String(albumId),
            picKey: String(picKey),
            ownerUin: info.ownerUin,
            sender: info.sender,
            content: String(content).trim(),
            ...(commentId ? { commentId: String(commentId) } : {}),
        },
    }
}

const validateDynamic = async (payload: Record<string, any>) => {
    const { groupId, albumId, srcUin, feedKey, busi, realLloc, content, commentId, replyId } = payload
    if (typeof content !== 'string' || !content.trim()) throw new Error('评论内容为空')
    const target: DynamicTarget = { groupId, albumId, srcUin, feedKey, busi, realLloc }
    const list = await listGroupDynamicComments(target)
    const { parent, reply } = findDynamicParent(list, { ...target, commentId, replyId })
    const quoted = reply || parent
    const detail = `群 ${groupId} · ${busi[2] ? '单图动态' : '批量上传动态'}`
    return {
        title: commentId ? '群动态回复' : '群动态评论',
        detail: detail + (quoted ? ` · 回复 ${quoted.poster.name || quoted.poster.uin}：${clip(quoted.content)}` : ''),
        preview: content.trim(),
        payload: { ...target, content: content.trim(), sender: list.sender, commentId, replyId },
    }
}

const sendPhoto = ({ groupId, albumId, picKey, ownerUin, sender, content, commentId }: Record<string, any>) =>
    postGroupAlbumPhotoComment({ groupId, albumId, picKey, ownerUin, sender, content, commentId })

// 立即发送与定时发送复用校验和发送逻辑，动态、照片始终使用各自的评论接口。
export const sendGroupComment = async (kind: string, payload: Record<string, any>) => {
    if (kind === 'albumComment') return sendPhoto((await validatePhoto(payload)).payload)
    if (kind === 'dynamicComment') return postGroupDynamicComment((await validateDynamic(payload)).payload)
    throw new Error('未知的评论类型')
}

export const registerGroupAlbumCommentTask = () => {
    registerTaskKind({ kind: 'albumComment', validate: validatePhoto, run: (task) => sendPhoto(task.payload) })
    registerTaskKind({
        kind: 'dynamicComment',
        validate: validateDynamic,
        run: (task) => postGroupDynamicComment(task.payload as DynamicPost),
    })
}
