import { getGroupAlbumInfo, listGroupAlbumComments, postGroupAlbumPhotoComment } from './groupAlbumComment'
import { registerTaskKind } from './scheduledTasks'

type AlbumComment = Awaited<ReturnType<typeof listGroupAlbumComments>>['comments'][number]

const clip = (text: string, max = 14) => (text.length > max ? `${text.slice(0, max)}…` : text)

/** 把「群相册评论 / 回复」注册成一种定时任务 */
export const registerGroupAlbumCommentTask = () =>
    registerTaskKind({
        kind: 'albumComment',
        validate: async (payload) => {
            const { groupId, albumId, picKey, content, commentId } = payload || {}
            if (!groupId || !albumId || !picKey || !content || !String(content).trim()) throw new Error('参数不完整')
            const info = await getGroupAlbumInfo(String(groupId), String(albumId))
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
                    content: String(content).trim(),
                    ...(commentId ? { commentId: String(commentId) } : {}),
                },
            }
        },
        run: async (task) => {
            const { groupId, albumId, picKey, ownerUin, content, commentId } = task.payload
            const id = await postGroupAlbumPhotoComment({ groupId, albumId, picKey, ownerUin, content, commentId })
            return id ? `${commentId ? '回复' : '评论'} ${id}` : ''
        },
    })
