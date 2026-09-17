import { getGroupAlbumInfo, postGroupAlbumPhotoComment } from './groupAlbumComment'
import { registerTaskKind } from './scheduledTasks'

/** 把「群相册照片评论」注册成一种定时任务 */
export const registerGroupAlbumCommentTask = () =>
    registerTaskKind({
        kind: 'albumComment',
        validate: async (payload) => {
            const { groupId, albumId, picKey, content } = payload || {}
            if (!groupId || !albumId || !picKey || !content || !String(content).trim()) throw new Error('参数不完整')
            const info = await getGroupAlbumInfo(String(groupId), String(albumId))
            if (!info.photos.some((photo) => photo.lloc === picKey)) throw new Error('目标照片已不存在')
            return {
                title: '群相册评论',
                detail: `群 ${groupId} · ${info.albumName || '未命名相册'}`,
                preview: String(content).trim(),
                payload: {
                    groupId: String(groupId),
                    albumId: String(albumId),
                    picKey: String(picKey),
                    ownerUin: info.ownerUin,
                    content: String(content).trim(),
                },
            }
        },
        run: async (task) => {
            const { groupId, albumId, picKey, ownerUin, content } = task.payload
            const commentId = await postGroupAlbumPhotoComment({ groupId, albumId, picKey, ownerUin, content })
            return commentId ? `评论 ${commentId}` : ''
        },
    })
