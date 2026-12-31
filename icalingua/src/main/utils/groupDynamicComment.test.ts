import assert from 'node:assert/strict'
import test from 'node:test'
import type { DynamicTarget } from './groupDynamicComment'

// 仅替换登录适配器和网络。保留正式的表单编码、分页和目标校验。
const bot = require.resolve('../ipc/botAndStorage')
require.cache[bot] = {
    exports: { getCookies: async () => ({ uin: 'o100', p_skey: 'test' }) },
} as NodeModule
const { findGroupDynamic, listGroupDynamicComments, postGroupDynamicComment, deleteGroupDynamicComment } =
    require('./groupDynamicComment') as typeof import('./groupDynamicComment')
const { getGroupAlbumInfo } = require('./groupAlbumComment') as typeof import('./groupAlbumComment')
delete require.cache[bot]

const target: DynamicTarget = {
    groupId: '123',
    albumId: 'album',
    srcUin: '200',
    feedKey: 'feed',
    busi: { 7: '1', 21: 'batch' },
}
const action = { ...target, sender: '100', content: '你好 + & ?' }
const comment = {
    commentid: 42,
    user: { uin: 300, nickname: '甲' },
    content: '动态评论',
    replys: [{ replyid: 55, user: { uin: 100, nickname: '乙' }, content: '回复' }],
}
const detail = (comments = [comment], cursor = '') => ({
    detail_data: { singledetail: { 10: { commments: comments }, 18: { busi_param: target.busi } } },
    attach_info: cursor,
})

function mockServer(handler: (cmd: string, fields: URLSearchParams) => unknown) {
    return async (url: string, options: RequestInit) => {
        if (new URL(url).pathname === '/groupphoto/album') {
            return new Response('g_qzonetoken = window.shine0callback = (function(){ try{ return "abc"')
        }
        assert.equal(new URL(url).pathname, '/groupphoto/inqq')
        const fields = new URLSearchParams(String(options.body))
        assert.equal(fields.get('qunid'), '123')
        return Response.json({ ret: 0, data: handler(fields.get('cmd'), fields) })
    }
}

test('a batch feed keeps its own thread, including replies on later pages', async (t) => {
    t.mock.method(
        globalThis,
        'fetch',
        mockServer((cmd, fields) => {
            assert.equal(cmd, 'qunGetDetail')
            assert.equal(fields.get('busi_param.21'), 'batch')
            assert.equal(fields.has('busi_param.2'), false)
            return fields.get('attach_info') === 'start_count=0' ? detail([], 'next') : detail()
        }),
    )
    const list = await listGroupDynamicComments(target)
    assert.equal(list.total, 1)
    assert.equal(list.comments[0].id, '42')
    assert.equal(list.comments[0].replies[0].id, '55')
})

test('feed posts and replies use their own commands, source album and parent', async (t) => {
    t.mock.method(
        globalThis,
        'fetch',
        mockServer((cmd, fields) => {
            if (cmd === 'qunGetDetail') return detail()
            assert.equal(fields.get('busi_param.21'), 'batch')
            assert.equal(fields.get('albumId'), target.albumId)
            assert.equal(fields.get('ownuin'), target.srcUin)
            assert.equal(fields.get('content'), action.content)
            if (cmd === 'qunAddComment') {
                assert.equal(fields.get('srcid'), target.albumId)
                assert.equal(fields.has('commentid'), false)
                return { commentid: 43 }
            }
            assert.equal(cmd, 'qunAddReply')
            assert.equal(fields.get('commentid'), '42')
            assert.equal(fields.get('commentuin'), '300')
            return { replyid: 56 }
        }),
    )
    assert.equal(await postGroupDynamicComment(action), '43')
    assert.equal(await postGroupDynamicComment({ ...action, commentId: '42' }), '56')
})

test('missing or mismatched targets, switched accounts and other users’ comments block writes', async (t) => {
    t.mock.method(
        globalThis,
        'fetch',
        mockServer((cmd) => {
            assert.equal(cmd, 'qunGetDetail')
            return detail()
        }),
    )
    await assert.rejects(postGroupDynamicComment({ ...action, commentId: 'gone' }), /原动态评论/)
    await assert.rejects(postGroupDynamicComment({ ...action, commentId: '42', replyId: 'gone' }), /原动态回复/)
    await assert.rejects(postGroupDynamicComment({ ...action, sender: '101' }), /账号已切换/)
    await assert.rejects(deleteGroupDynamicComment({ ...target, commentId: '42' }), /只能删除自己的/)
    await assert.rejects(listGroupDynamicComments({ ...target, busi: { 21: 'different' } }), /目标发生变化/)
})

test('a successful response without an ID is not a confirmed send', async (t) => {
    t.mock.method(
        globalThis,
        'fetch',
        mockServer(() => ({})),
    )
    await assert.rejects(postGroupDynamicComment(action), /未返回评论 ID/)
})

test('a photo resolves to its original feed and album page, never an unrelated first item', async (t) => {
    t.mock.method(
        globalThis,
        'fetch',
        mockServer((cmd, fields) => {
            if (cmd === 'qunGetPhotoList') {
                const start = Number(fields.get('start'))
                return {
                    albuminfo: { total: 101 },
                    photolist: Array.from({ length: start ? 1 : 100 }, (_, i) => ({ lloc: `pic-${start + i}` })),
                }
            }
            assert.equal(cmd, 'qunGetFeeds')
            const next = !!fields.get('attach_info')
            return {
                hasmore: next ? 0 : 1,
                attach_info: 'next',
                all_feeds_data: [
                    {
                        singlefeed: {
                            0: { feedskey: next ? 'feed' : 'other' },
                            1: { user: { uin: 200 } },
                            5: { albumid: 'album', picdata: [{ lloc: 'first' }, { lloc: next ? 'pic-100' : 'other' }] },
                            18: { busi_param: target.busi },
                        },
                    },
                ],
            }
        }),
    )
    const photo = { groupId: '123', albumId: 'album', picKey: 'pic-100' }
    assert.equal((await findGroupDynamic(photo)).feedKey, 'feed')
    assert.equal((await getGroupAlbumInfo(photo.groupId, photo.albumId, photo.picKey)).photos[100].lloc, photo.picKey)
})
