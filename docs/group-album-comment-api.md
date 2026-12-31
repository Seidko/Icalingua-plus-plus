# 群相册「给指定照片发评论」接口调查报告

> 调查时间：2026-09-17
> 调查对象：Icalingua++ 打开「群相册」时加载的 H5 页面 `https://h5.qzone.qq.com/groupphoto/album?inqq=1&groupId=<群号>`
> 手段：CDP 抓包（`--remote-debugging-port`）+ 静态分析页面 JS（SeaJS 模块 `photo.v7/module/groupPhoto/*`、`common/commentList/*`）
> 状态：**已实测跑通**（冷启动取 token → 列表 API → 发评论 / 真回复 / 删评论，全部返回 `code:0`）
>
> **本文已脱敏**：不含任何 cookie、token、真实 uin / 群号 / 相册 id / 照片 lloc / 评论 id。

## 1. 结论摘要

- 项目自身**没有**群相册相关接口；`openGroupAlbum()` 只是开一个 H5 窗口（`icalingua/src/main/utils/groupWebApps.ts:42`），上传/评论全部由腾讯页面自己发起。
- 评论走一个**非公开的 QZone cgi**：`qun_add_photocmt_v2`，`POST` 表单，凭据是 **qzone cookie + `g_tk` + `qzonetoken`**，无需 QQ 协议栈。
- 因此可以完全脱离 UI 自动化：定时任务只要拿到一次 cookie，就能"查照片 → 发评论 / 回复 / 删评论"。
- **真回复**（回复某条评论，不是往正文里塞「回复 X：」）：同一接口加 `is_reply=1` + `commentId=<父评论 id>`。
- **删评论 / 删回复**：`qun_del_photocmt_v2`；删整条评论用 `is_reply=0` + `commentId`，删单条回复用 `is_reply=1` + `commentId` + `replyId`。
- **页面自带的「回复」按钮已失效**（不是 cookie 的问题）：它走 `InteractionWriter/AddReply`（trpc，打到 `user.qzone.qq.com`），实测返回 `10075 [backend] 遇到一点小问题`，把 cookie 域放宽到 `.qzone.qq.com` 后依然如此，浏览器里直接操作也一样。所以本项目的回复功能改走上面的 cgi。
- 评论内容里的 `@{uin:xxx,nick:yyy,auto:1}` 是 @ 某人的富文本写法，真回复的正文里带上它就是"回复并 @ 对方"。
- **定位目标**：评论只认 `topicId = <群号>|<albumId>|<lloc>`；`albumId` / `lloc` 的取法与可靠性排序见 §4。
- 三个必须知道的坑（详见 §5）：
  1. `g_tk` 必须用 **`p_skey`** 算，不能用 oicq 的 `bot.bkn`（那是 `skey` 算的）；
  2. `qzonetoken` **每次加载页面都会变**，必须现抓；
  3. `groupphoto/inqq` 不带 `X-Requested-With: XMLHttpRequest` 会返回**整页 HTML** 而不是 JSON。

## 2. 涉及的接口一览

| 用途 | 方法 | 地址 |
|---|---|---|
| 发评论 / 发回复（本次目标） | POST | `https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_add_photocmt_v2` |
| 读评论（含回复） | GET | `https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_list_photocmt_v2` |
| 删评论 / 删回复 | POST | `https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_del_photocmt_v2` |
| 列相册 / 列照片 | POST | `https://h5.qzone.qq.com/groupphoto/inqq`（`cmd=qunGetAlbumList` / `cmd=qunGetPhotoList`） |
| 单张照片详情（校验目标、读评论数） | GET | `https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_floatview_photo` |
| 取 `qzonetoken` | GET | `https://h5.qzone.qq.com/groupphoto/album?inqq=1&groupId=<群号>` |

## 3. 发评论接口规格

```http
POST /proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_add_photocmt_v2?g_tk=<g_tk>&qzonetoken=<qzonetoken>
Host: h5.qzone.qq.com
Content-Type: application/x-www-form-urlencoded;charset=UTF-8
X-Requested-With: XMLHttpRequest
Referer: https://h5.qzone.qq.com/groupphoto/album?inqq=1&groupId=<群号>
Cookie: uin=p_uin=...; skey=...; p_skey=...   ← 登录态，见 §5
```

表单字段：

| 字段 | 值 / 来源 | 备注 |
|---|---|---|
| `uin` | 登录 uin | |
| `commentUin` | 登录 uin | |
| `hostUin` / `ownerUin` | 相册创建者 uin = 列表接口的 `data.albuminfo.createUin` | **不是群号**，也不一定是群主 |
| `topicId` | `` `${群号}|${albumId}|${照片lloc}` `` | 竖线分隔三段，需 `encodeURIComponent` |
| `groupId` | 群号 | |
| `content` | 评论正文 | |
| `ref` | `qunphoto` | 固定 |
| `is_reply` | `0` / `1` | `0` = 评论照片本身；`1` = 回复某条评论（此时必须一起带 `commentId`） |
| `commentId` | 父评论 id | 只有 `is_reply=1` 时才带，见 §3.1 |
| `private` / `with_fwd` / `to_tweet` | `0` / `0` / `0` | 固定 |
| `richval` / `richtype` | 空 | 富文本用，纯文本留空 |
| `inCharset` / `outCharset` | `utf-8` | 固定 |
| `qzreferrer` | 相册页 URL | 固定 |

### 响应格式

返回 `text/html`，里面是 JSONP 包裹的 JSON：

```html
<script>frameElement.callback(
{ "code":0, "subcode":0, "message":"", "default":0,
  "data": { "id" : "<新评论id>", "t" : "" } });</script>
```

- `code === 0` 即成功，新评论 id 在 `data.id`
- 解析：`/frameElement\.callback\(\s*([\s\S]*?)\s*\);/` 取第一组再 `JSON.parse`

### 3.1 真回复（回复某条评论）

同一接口，只多两处：`is_reply=1` 与 `commentId=<父评论 id>`。

```
is_reply=1
commentId=<父评论 id>          ← 其余字段与发评论完全一致
```

- 成功返回 `{"code":0,...,"data":{"id":"<新回复id>"}}`，这个 id 是**回复**的 id，不是父评论的。
- 判定成功的可靠办法：重新 `qun_list_photocmt_v2`，父评论的 `replies[]` 里应该多出这条（顶层评论数 `total` 不变）。
- 字段名就是 `commentId`（**不能**用 `commentid` / `replyId` / `toCommentId` 之类）。
- 正文里可以带 `@{uin:<被回复者uin>,nick:<昵称>,auto:1}` 来实现"回复并 @"；页面自己的回复按钮生成的正文就是这个格式。

### 3.2 删评论 / 删回复

```http
POST /proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_del_photocmt_v2?g_tk=<g_tk>&qzonetoken=<qzonetoken>
```

| 删什么 | 表单字段 |
|---|---|
| 删整条评论（连同它下面的回复） | `is_reply=0` + `commentId=<评论 id>` |
| 只删某条回复 | `is_reply=1` + `commentId=<父评论 id>` + `replyId=<回复 id>` |

另外带上 `uin`、`commentUin`、`hostUin`（相册创建者）、`topicId`、`ref=qunphoto`。

- 返回 `{"code":0,"subcode":0,"message":"","default":0,"data":{"t":""}}`，成功时 `data` 里没有 id，只能靠重新读列表确认。
- 只能删自己发的（群主 / 管理员应有额外权限，未测）。

### 3.3 读评论

```http
GET /proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_list_photocmt_v2
    ?inCharset=utf-8&outCharset=utf-8&uin=<uin>&hostUin=<uin>&ref=qunphoto
    &format=jsonp&start=0&num=20&topicId=<群号>|<albumId>|<照片lloc>
    &g_tk=<g_tk>&qzonetoken=<qzonetoken>&callback=_Callback
```

响应（**jsonp 的回调名是你自己传的**，所以解析要用通用的 `名字(...)` 形式，不能只匹配 `frameElement.callback`）：

```json
{ "code": 0,
  "data": { "total": 3,
    "comments": [ { "id": "42", "content": "123", "postTime": 1789,
                    "poster": { "id": 100, "name": "昵称" },
                    "replies": [ { "id": "55", "content": "@{uin:...} 1",
                                   "postTime": 1789,
                                   "poster": { "id": 200, "name": "大" } } ] } ] } }
```

- 昵称字段是 `poster.name`、用户字段是 `poster.id`（**不是** `nickname` / `uin`）。
- 回复是**平铺在父评论的 `replies[]` 里**的二级结构，没有更深层。

## 4. 如何精确定位要回复的「相册」与「照片」

定位链是 **群号 → albumId → 照片 `lloc`**，三者缺一不可（评论接口的 `topicId` 就是这三段拼出来的）。

### 4.1 总览

```
群号（已知）
 └─[A] cmd=qunGetAlbumList ─────► albumid        （按 albumname 匹配）
      └─[B] cmd=qunGetPhotoList ► photolist[].lloc（按 lloc / 上传时间 / 封面 匹配）
           └─[C] qun_floatview_photo?picKey=<lloc>   校验目标存在、读 cmtTotal
                └─[D] qun_add_photocmt_v2             topicId = <群号>|<albumid>|<lloc>
```

### 4.2 [A] 列相册，拿 `albumId`

`POST https://h5.qzone.qq.com/groupphoto/inqq?g_tk=&qzonetoken=`，必须带 `X-Requested-With: XMLHttpRequest`，表单：

```
cmd=qunGetAlbumList
qunid=<群号>&uin=<登录uin>&hostUin=<登录uin>
start=0&num=20&getMemberRole=1
platform=qzone&inCharset=utf-8&outCharset=utf-8&source=qzone&attach_info=
```

响应 `data` 是 **feed 形状，不是扁平相册数组**：

```
data
├── all_album_list_data: [ … ]     ← 每条是一个 feed 条目
│    └── [i].singlefeed: { "<会变的键>": { albumname, albumid, albumnum, desc,
│                                          lastupdatetime, qunid, actiontype, picdata: [...] } }
├── hasmore: 0 | 1
├── attach_info: ""                ← 翻页游标
├── ownerUin                       ← 群/相册归属 uin
└── adminUin                       ← 管理员 uin
```

- 取 `albumId`：`Object.values(item.singlefeed)[0].albumid`
  ⚠️ **`singlefeed` 的键不是固定的**（实测是 `"5"`，别写死）
- 挑相册：用 `albumname` 精确匹配最稳；`albumnum`（照片数）可做二次校验；`desc` 可能是空串或单个空格
- **重名相册**：用 `albumid`、`lastupdatetime`、`cover_photoid` 区分
- 翻页：`hasmore === 1` 时，把上次响应的 `attach_info` 原样回填到请求再拉下一页

### 4.3 [B] 列照片，拿 `lloc`

同一个地址，换 `cmd`：

```
cmd=qunGetPhotoList
qunId=<群号>&albumId=<albumId>&qunid=<群号>&albumid=<albumId>
uin=<登录uin>&hostUin=<登录uin>
start=0&num=36&getCommentCnt=1&getMemberRole=1&getalbum=1
platform=qzone&inCharset=utf-8&outCharset=utf-8&source=qzone&attach_info=
```

> 群号与 `albumId` 各写了大小写两遍（`qunId`/`qunid`、`albumId`/`albumid`），照抄即可 —— 这是抓包里页面自己的写法。

响应 `data`：

| 字段 | 内容 |
|---|---|
| `albuminfo` | `albumid`、`name`、`desc`、`total`(照片数)、**`createUin`（= 评论接口的 `hostUin`/`ownerUin`）**、`createtime` / `moditytime` / `lastuploadtime`(秒级时间戳)、`cover_photoid`(封面 lloc)、`cover_realLloc`、`cover_url`、`priv`、`topped` |
| `photolist[]` | 照片数组，字段见下表 |
| `hasmore` / `attach_info` | 翻页，同 §4.2 |
| `ownerUin` / `operationMask` / `appid` | 辅助信息 |

`photolist[]` 元素关键字段（共 30+ 个，只列有用的）：

| 字段 | 用途 |
|---|---|
| `lloc` | **照片唯一标识**，就是评论 `topicId` 第三段（= `picKey`；`sloc` 同值） |
| `realLloc` | 另一套编码，**只用于拼图片 URL，不能当 `topicId` 用** |
| `uUploadTime` | 上传时间（秒）→ 用于「某天的照片」这类筛选 |
| `uploadUin` | 上传者 |
| `photourl` | `{ "0"/"1"/"11"/"14": { url, width, height, focus_x, focus_y, enlarge_rate, size, md5 } }` 多尺寸图 |
| `origin_width` / `origin_height` / `origin_size` | 原图宽高与字节数 |
| `isCoverPic` | 是否封面 |
| `videoflag` / `videodata` | 视频标记 |
| `batchid` | 批量上传批次（同批多张时可用） |

⚠️ **`photolist` 的顺序不保证等于页面展示顺序，也不保证跨请求稳定**；分页时更不要用「第 N 张」当标识。

### 4.4 选目标照片：策略优先级

按可靠性从高到低：

1. **已知 `lloc`** → 直接用（最稳）
2. **按上传时间** → `uUploadTime` 落在目标时间窗内的那张；同批多张按 `batchid` 分组
3. **按封面** → `albuminfo.cover_photoid`，或 `isCoverPic === 1`
4. **按描述** → 部分照片带 `desc`
5. **按序号** → `photolist[n]`（最不可靠，只适合人工预览时确认）

选完建议走 §4.5 校验一次，避免照片已被删除/移到别的相册导致评论打错地方或直接报错。

### 4.5 [C] 校验目标（只读）

```http
GET /proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_floatview_photo
    ?g_tk=<g_tk>&qzonetoken=<qzonetoken>&t=<毫秒时间戳>
    &topicId=<群号>_<albumId>
    &picKey=<lloc>
    &cmtNum=10&likeNum=5&cmtOrder=1&fupdate=1&plat=qzone&source=qzone
    &inCharset=utf-8&outCharset=utf-8&callbackFun=viewer
    &offset=0&number=20&uin=<登录uin>&hostUin=<登录uin>
    &appid=421&isFirst=1&sortOrder=3&showMode=1&prevNum=9&postNum=18
Host: h5.qzone.qq.com
X-Requested-With: XMLHttpRequest
```

⚠️ 这里的 `topicId` 是 **「下划线两段」`<群号>_<albumId>`**，与评论接口的 **「竖线三段」`<群号>|<albumId>|<lloc>`** 不同，别混用。

响应是 `viewer_Callback({...})` 包裹的 JSON，`data.photos[0]` 里：

- `cmtTotal`：**该照片当前评论数** → 可用于「发完确认 +1」或「判断自己是否已经评论过」
- `albumId`、`groupId`、`picKey`、`height`/`width`、`is_video`、`ownerUin`、`likeTotal`、`likeList`

> 实测：对两张照片分别查询，`cmtTotal` 各返回 1，能精确区分评论挂在哪张照片上 —— 这也是验证 `topicId` 第三段确实生效的手段。

### 4.6 兜底：从页面 DOM 取 `picKey`

不想调列表接口时，可以直接在相册页里读 DOM：

- 每张照片是一个 `li.js-photo-item`
- 其中 `img.js-group-photo` 的 `src` 形如
  `https://qungz.photo.store.qq.com/qun-qungz/<albumId>/<picKey>/640?ek=1&…`
- 正则 `/qun-qungz\/[^/]+\/([^/]+)\//` 的第 1 组就是 `lloc`

⚠️ 缺点：依赖 DOM（改版即失效）且需要窗口存在，只适合「人在页面上手动确认目标」的场景。

### 4.7 一句话结论

发评论只认 `topicId = <群号>|<albumId>|<lloc>`；`albumId` 由 `qunGetAlbumList` 按相册名取，`lloc` 由 `qunGetPhotoList` 按上传时间/封面/批次取，取完可用 `qun_floatview_photo` 校验；**任何情况下都不要用「第几张」当照片标识**。

## 5. 签名与凭据（三个坑）

| 项 | 获取方式 | 坑 |
|---|---|---|
| cookie | 应用内 `getCookies('qzone.qq.com')` → 至少需要 `uin`、`skey`、`p_uin`、`p_skey` | 打开相册窗口时注入的就是这四个（`groupWebApps.ts` 里那段 cookie 循环），已实测足够 |
| `g_tk` | `hash33(p_skey)`，hash33 初值 **5381**：`h=5381; for(c of s) h += (h<<5)+c.charCodeAt(); h & 0x7fffffff` | ⚠️ 项目 `adapter.getBkn()` 返回 `bot.bkn`，而 oicq 的 `bkn` 是 `hash33(skey)`（`node_modules/oicq-icalingua-plus-plus/lib/client.js:229`）——**实测两者不相等**，必须自己算 |
| `qzonetoken` | GET 相册页 HTML 后正则抓：`g_qzonetoken\s*=\s*window\.shine0callback\s*=\s*\(function\(\)\{\s*try\{\s*return\s*"([0-9a-f]+)"` | ⚠️ 150 位 hex，**每次页面加载都变**；定时任务每次执行都要重新抓一次（或复用当前打开页面里的 `window.g_qzonetoken`） |

请求头方面：`Referer` 指向相册页，`X-Requested-With: XMLHttpRequest` 必须带（见下）。

### 为什么必须带 `X-Requested-With`

`groupphoto/inqq` 是**内容协商**的同一个 URL：带 `X-Requested-With: XMLHttpRequest` 返回 JSON；不带则返回**整页 HTML**（群内动态页，数据塞在 `window.syncData` 里）。jQuery 的 `$.ajax` 默认带该头，所以只看抓包容易漏掉这个差异。

## 6. 已实测的验证记录

流程（全部在相册页上下文内执行，未读取/打印任何密钥）：

1. 取 cookie → 算 `g_tk` → 与抓包中的 `g_tk` 比对：**一致**
2. `fetch` 相册页（`cache: no-store`）→ 正则抓 `qzonetoken`：**150 位，抓到**（证明不依赖已打开页面的全局变量）
3. `cmd=qunGetPhotoList` + `X-Requested-With` → **`ret:0`**，拿到 `albuminfo.createUin` 与 2 张照片的 `lloc`
4. `POST qun_add_photocmt_v2` → **`{"code":0,...,"data":{"id":"<新评论id>"}}`**，评论在相册页面正常可见
5. 真回复：`is_reply=1` + `commentId=<已有评论 id>` → **`code:0`**，返回新回复 id；重读 `qun_list_photocmt_v2`，该回复出现在父评论的 `replies[]` 里、顶层 `total` 不变（确认是**真回复**而不是又发了一条顶层评论）
6. 删回复：`is_reply=1` + `commentId=<父>` + `replyId=<回复 id>` → **`code:0`**，重读列表该回复消失
7. 删评论：`is_reply=0` + `commentId=<评论 id>` → **`code:0`**，重读列表该评论消失（它下面的回复一并消失）
8. 对照组：页面自带的回复按钮（trpc `InteractionWriter/AddReply`）→ `10075 [backend] 遇到一点小问题`，**服务端问题，无解**，只能改走 cgi

> 结论：不依赖窗口、不依赖 oicq 协议栈，纯 HTTP 可完成「读 / 发 / 回复 / 删」。

## 7. 最小实现骨架（伪代码，脱敏）

```js
const cookies = await getCookies('qzone.qq.com') // uin / skey / p_uin / p_skey
const uin = cookies.uin.replace(/^o/, '')
const g_tk = hash33(cookies.p_skey) // hash33 初值 5381

const albumPage = `https://h5.qzone.qq.com/groupphoto/album?inqq=1&groupId=${groupId}`
const html = await GET(albumPage, { cookies })
const qzonetoken = html.match(/g_qzonetoken\s*=\s*window\.shine0callback\s*=\s*\(function\(\)\{\s*try\{\s*return\s*"([0-9a-f]+)"/)[1]
const qs = `?g_tk=${g_tk}&qzonetoken=${qzonetoken}`
const AJAX = { 'X-Requested-With': 'XMLHttpRequest' }

// 1) 定位照片
const list = await POST(`https://h5.qzone.qq.com/groupphoto/inqq${qs}`,
    form({ cmd: 'qunGetPhotoList', qunId: groupId, qunid: groupId, albumId, albumid: albumId,
           uin, hostUin: uin, start: 0, num: 36, getCommentCnt: 1, getMemberRole: 1, getalbum: 1,
           platform: 'qzone', inCharset: 'utf-8', outCharset: 'utf-8', source: 'qzone', attach_info: '' }),
    { ...AJAX, cookies })

// 2) 发评论
const owner = list.data.albuminfo.createUin
const target = list.data.photolist[/* 按需筛选 */]
const res = await POST(`https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_add_photocmt_v2${qs}`,
    form({ uin, hostUin: owner, ownerUin: owner, commentUin: uin, groupId,
           topicId: `${groupId}|${albumId}|${target.lloc}`, content,
           ref: 'qunphoto', is_reply: 0, private: 0, with_fwd: 0, to_tweet: 0,
           richval: '', richtype: '', inCharset: 'utf-8', outCharset: 'utf-8',
           qzreferrer: albumPage }),
    { ...AJAX, cookies })
// 成功判定
const json = JSON.parse(res.match(/frameElement\.callback\(\s*([\s\S]*?)\s*\);/)[1])
if (json.code !== 0) throw new Error(`发评论失败 code=${json.code}`)

// 3) 真回复某条评论：和发评论同一个接口，只是 is_reply=1 + commentId=<父评论 id>
//    parentId 来自 qun_list_photocmt_v2 的 data.comments[].id
await POST(`https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_add_photocmt_v2${qs}`,
    form({ uin, hostUin: owner, ownerUin: owner, commentUin: uin, groupId,
           topicId: `${groupId}|${albumId}|${target.lloc}`, content,
           is_reply: 1, commentId: parentId,
           ref: 'qunphoto', private: 0, with_fwd: 0, to_tweet: 0,
           richval: '', richtype: '', inCharset: 'utf-8', outCharset: 'utf-8',
           qzreferrer: albumPage }),
    { ...AJAX, cookies })

// 4) 删评论 / 删回复：不给 replyId 就是删整条评论
await POST(`https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_del_photocmt_v2${qs}`,
    form({ uin, commentUin: uin, hostUin: owner, ref: 'qunphoto',
           topicId: `${groupId}|${albumId}|${target.lloc}`,
           is_reply: replyId ? 1 : 0, commentId: parentId,
           ...(replyId ? { replyId } : {}),
           inCharset: 'utf-8', outCharset: 'utf-8' }),
    { ...AJAX, cookies })

// 5) 读评论：GET + 自己指定的 jsonp 回调名，解析要用通用的 名字(...) 形式
const listed = await GET(`https://h5.qzone.qq.com/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_list_photocmt_v2` +
    `?inCharset=utf-8&outCharset=utf-8&uin=${uin}&hostUin=${uin}&ref=qunphoto&format=jsonp` +
    `&start=0&num=20&topicId=${encodeURIComponent(`${groupId}|${albumId}|${target.lloc}`)}` +
    `&g_tk=${g_tk}&qzonetoken=${qzonetoken}&callback=_Callback`, { ...AJAX, cookies })
const commentList = JSON.parse(listed.match(/^[A-Za-z_$][\w$]*\s*\(\s*([\s\S]*?)\s*\)\s*;?\s*$/)[1]).data.comments
```

## 8. 未覆盖 / 待确认

- **点赞 / 相册管理（建册、传图、改封面）**：未调查。
- **风控与频率限制**：未测。建议加随机延迟、失败退避，避免固定间隔高频发送。
- **只有两级回复**：`replies[]` 是平铺的二级结构，「回复某条回复」实际还是挂到同一个父评论下，UI 上靠 `@{uin:...}` 区分对象；服务端没有三级楼层。
- **权限边界**：群主 / 管理员能否删别人的评论，未测。
- **token 失效**：`qzonetoken`/cookie 过期后的表现未测，实现里应对失败重试并重新抓 token。
- **接口稳定性**：非公开接口，腾讯随时可能改参数或下线；页面 JS 版本号（`v=202501041954`）可作变更监控点。

## 9. 安全与卫生

- 抓包文件（`/tmp/album-net*.jsonl`、`/tmp/cdp-net.jsonl`）里含**仍然有效的 `qzonetoken` / `g_tk`**，分析完请删除。
- 不要把 `p_skey`、`qzonetoken`、cookie 串写入日志、报告或提交进仓库。
- 自动化动作会以**你本人的账号**在你所在的群相册里留下真实评论，测试请用测试群，并在完成后清理测试评论。

## 10. 附：群动态（群内动态 / 相册 / 与我相关）能不能进

**能进，而且内容是全的**——就是群相册同一套 H5（`groupphoto/inqq`），三个 tab 各有一条 URL：

| Tab | URL |
|---|---|
| 群内动态 | `https://h5.qzone.qq.com/groupphoto/inqq/recent/<群号>/groupphoto` |
| 相册 | `https://h5.qzone.qq.com/groupphoto/inqq/album/<群号>/groupphoto` |
| 与我相关 | `https://h5.qzone.qq.com/groupphoto/inqq/relatedme/<群号>/<自己的uin>/groupphoto` |

### 10.1 ⚠️ 关键坑：群号必须是**路径段**，写成 `?groupId=` 会得到空壳

页面自己的所有请求都取 `window.params.qunid`，而这个值只在**路径形式**下才会被服务端填好：

| 入口写法 | `window.params.qunid` | 服务端 `syncData` | 页面表现 |
|---|---|---|---|
| `/inqq/recent/<群号>/groupphoto` | `"<群号>"` ✓ | `feeds` 有数据、`qunGetMainPage.album_count` 有值 | **正常渲染**（实测 3 条动态、相册 tab 列出 2 个相册） |
| `/inqq?inqq=1&groupId=<群号>` | 空/undefined ✗ | `feeds: []`、`qunGetMainPage: {}` | 「暂无群相册动态」空壳 |

- 后果链：入口写成 `?groupId=` → `params.qunid` 为空 → 页面自己发的请求带上 `qunid=undefined`（抓包可见，形如
  `…/groupphoto/inqq?qua=…&g_tk=…&qunid=undefined&cmd=qunGetAlbumList,qunGetMainPage&uin=…&format=json`）→ 服务端照样 `200 ret:0`，但返回的是空集 → 页面渲染成空壳（「暂无群相册动态」/只剩「新建相册」）。
- 服务端渲染本身是正常的，与 `qua`、`_wv=3&_proxy=1`、`refresh_type=1` 都无关（几种组合实测结果一致）。`_wv/_proxy/qua` 只在页面自己拼 tab 链接时出现，不是必需的。
- 在项目里 `loadURL` 用**路径形式**即可，cookie 沿用 `openGroupAlbum()` 那套（`.qzone.qq.com` 域），无需额外配置。

### 10.2 三个 tab 的切换依赖触摸事件

- tab 的点击处理是移动端 `tap`（Zepto），**只响应 touch 事件**：桌面鼠标点击 / `element.click()` 都不会触发（实测 `mqq.ui.openUrl` 与跳转都不发生），派发 `touchstart`+`touchend` 才会走。
- 命中后先调 `mqq.ui.openUrl({url, target:0})`（手机 QQ 客户端桥，桌面端是空实现），再兜底 `location.href = <路径形式的 tab URL>?​_wv=3&_proxy=1&qua=…`。
- 所以桌面窗口里 tab 点不动，要能切只能自己补一个 click 处理（把三个 tab id `#j-album` / `#j-relatedme` / `#recent-list-link` 映射到上面的路径 URL）。

### 10.2.1 桌面端的群动态与相册

`groupPhotoPreload.js` 由主进程的 Rspack 配置打包，在沙盒中加载。群动态和「与我相关」保留腾讯 H5 列表，群相册使用电脑版页面。点击图片、评论或回复可打开评论面板。勾选「定时发送」后按本地日期和时间入队，主进程登录后恢复计时。

电脑版相册的 `<base>` 指向 `https://qzs.qq.com`。调用 `location.assign('/groupphoto/...')` 会请求这个静态资源域名并返回 404。三个入口都使用 `https://h5.qzone.qq.com/groupphoto/` 下的完整 URL。回归时要覆盖从相册列表和相册内页切回「群动态」和「与我相关」。

| 面板 | 目标与接口 | 任务类型 |
|---|---|---|
| 动态评论 | `albumid`、`srcuin`、`feedskey` 和 `busi_param`，通过 `qunGetDetail` 读取 | `dynamicComment` |
| 照片评论 | 当前大图的 `albumId` 与 `lloc`，通过 `qun_list_photocmt_v2` 读取 | `albumComment` |

批量上传的动态通常只有 `busi_param.21` 等字段，没有 `busi_param.2`。实测向整条动态发送的评论和回复可从动态列表和详情回读，在两张照片的评论列表里均不可见。必须保留原动态的业务参数，不能用第一张照片代替。相册大图里的「关联动态」按相册和照片标识从 `qunGetFeeds` 查找原动态，匹配不到时会提示用户。

动态接口使用 `POST /groupphoto/inqq`，认证和请求头与 §5 一致，业务参数以 `busi_param.数字键` 平铺进表单。实现见 `src/main/utils/groupDynamicComment.ts`。

- `qunGetDetail` 返回 `data.detail_data.singledetail[10].commments`（原字段含三个 `m`）和每条评论的 `replys`，继续传 `data.attach_info` 读取后续页。
- `qunAddComment` 返回 `data.commentid`。`qunAddReply` 传原评论 `commentid` 和作者 `commentuin`，返回 `data.replyid`。发送前重新核对回复目标，账号变化或目标消失时中止。
- `qunDelReply` 和 `qunDelComment` 只用于即时删除自己的内容。以上五个接口均已在批量动态上验证。

### 10.3 取数接口（已实测 `ret:0`）

```http
GET https://h5.qzone.qq.com/groupphoto/inqq
    ?qua=<客户端 qua>&g_tk=<hash33(p_skey)>&qunid=<群号>&uin=<uin>
    &cmd=qunGetFeeds,qunGetMainPage&format=json&inCharset=utf-8&outCharset=utf-8
    &refresh_type=1&attach_info=
X-Requested-With: XMLHttpRequest      ← 不带就返回整页 HTML（与 §5 同一个内容协商坑）
```

- `cmd` **支持逗号批量**；批量时结果按 cmd 名分桶在 `data.<cmd>`，只传一条 cmd 时 `data` 就是它本身。
- `data.qunGetFeeds = { hasmore, attach_info, all_feeds_data[], auto_load }`；`all_feeds_data[]` 每项形如
  `{ singlefeed: { "<数字键>": { time, feedskey, orglikekey, curlikekey, ... } } }`（与 `qunGetAlbumList` 的 feed 形状一致，`orglikekey` 里能看到 `<群号>|<albumId>|<picKey>`）。
- 分页：`hasmore` + `attach_info`（原样回传翻页）；页面刷新时还会把 `offset` 置 0。
- `relation_type` 是过滤口径：实测同一群 `0`→3 条、`1`→1 条、`2`→1 条（对应三个 tab）。
- `data.qunGetMainPage = { album_count, photo_count }`。

### 同页面的其他 cmd（未逐个实测）

`qunViewFeeds`、`qunDelPhoto`、`qunAddLike`、`qunGetPhotoListEx`、`qunRedPoint`。
另有 JSON 接口 `http://h5.qzone.qq.com/webapp/json/groupphoto/qunViewFeeds`（页面用于曝光上报，参数 `uin` / `qunid` / `feeds_commcount_key`）。
