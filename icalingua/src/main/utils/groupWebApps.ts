import type Room from '@icalingua/types/Room'
import { BrowserWindow, screen } from 'electron'
import fs from 'fs'
import path from 'path'
import getStaticPath from '../../utils/getStaticPath'
import removeGroupNameEmotes from '../../utils/removeGroupNameEmotes'
import { newIcalinguaWindow, openMannounceWindow } from '../../utils/IcalinguaWindow'
import socketIoProvider from '../providers/socketIoProvider'
import { getConfig } from './configManager'
import gfsTokenManager from './gfsTokenManager'
import isAdmin from './isAdmin'
import { getCookies, requestGfsToken } from '../ipc/botAndStorage'
import { download } from '../ipc/downloadManager'
import openImage from '../ipc/openImage'

export const openGroupEssence = async (room: Room) => {
    if (room.roomId >= 0) return

    const size = screen.getPrimaryDisplay().size
    const win = newIcalinguaWindow({
        height: size.height - 200,
        width: 500,
        autoHideMenuBar: true,
        title: '群精华',
        webPreferences: {
            preload: path.join(getStaticPath(), 'essenceInj.js'),
            contextIsolation: false,
        },
    })
    const cookies = await getCookies('qun.qq.com')
    for (const i in cookies) {
        await win.webContents.session.cookies.set({
            url: 'https://qun.qq.com',
            domain: '.qun.qq.com',
            name: i,
            value: cookies[i],
        })
    }
    await win.loadURL('https://qun.qq.com/essence/index?gc=' + -room.roomId)
}

const groupPhotoWindows = new Map<number, BrowserWindow>()

/** 群动态和相册共享一个窗口。移动版动态的群号必须放在路径里，电脑版相册用查询参数。 */
export const openGroupDynamic = async (room: Room) => {
    if (room.roomId >= 0) return
    const existing = groupPhotoWindows.get(room.roomId)
    if (existing && !existing.isDestroyed()) {
        existing.show()
        existing.focus()
        return
    }

    const groupId = String(-room.roomId)
    const size = screen.getPrimaryDisplay().workAreaSize
    const win = newIcalinguaWindow(
        {
            height: Math.min(860, size.height - 64),
            width: Math.min(920, size.width),
            minWidth: 480,
            minHeight: 420,
            autoHideMenuBar: true,
            webPreferences: {
                preload: path.join(__dirname, 'groupPhotoPreload.js'),
                contextIsolation: true,
                sandbox: true,
                additionalArguments: [`--group-photo=${groupId}`],
            },
        },
        { stableTitle: `群动态与相册 · ${room.roomName}` },
    )
    groupPhotoWindows.set(room.roomId, win)
    win.once('closed', () => groupPhotoWindows.delete(room.roomId))
    const cookies = await getCookies('qzone.qq.com')
    for (const i in cookies) {
        // 写 .qzone.qq.com 域而不是只写 h5.qzone.qq.com：
        // 回复评论是由页面跨域打到 user.qzone.qq.com 的 trpc 接口，
        // 只写 h5 的话那个域没有登录态，服务端会返回 4002 uin not found（页面照样显示已回复）
        await win.webContents.session.cookies.set({
            url: 'https://h5.qzone.qq.com',
            domain: '.qzone.qq.com',
            name: i,
            value: cookies[i],
        })
    }
    win.webContents.setWindowOpenHandler((details) => {
        const parsedUrl = new URL(details.url)
        if (parsedUrl.hostname === 'qungz.photo.store.qq.com') openImage(details.url)
        else if (parsedUrl.hostname === 'download.photo.qq.com') {
            const roomName = getConfig().removeGroupNameEmotes ? removeGroupNameEmotes(room.roomName) : room.roomName
            download(details.url, `${roomName}(${-room.roomId})的群相册_${new Date().getTime()}.zip`, undefined, true)
        }
        return { action: 'deny' }
    })
    await win.loadURL(`https://h5.qzone.qq.com/groupphoto/inqq/recent/${groupId}/groupphoto`)
}

// 兼容既有聊天窗口的 openGroupAlbum IPC。
export const openGroupAlbum = openGroupDynamic

export const openGroupAnnouncements = async (room: Room) => {
    if (room.roomId >= 0) return

    const size = screen.getPrimaryDisplay().size
    const win = newIcalinguaWindow({
        height: size.height - 200,
        width: 500,
        autoHideMenuBar: true,
        title: '群公告',
        webPreferences: {
            preload: path.join(getStaticPath(), 'mannouncePreload.js'),
            contextIsolation: false,
        },
    })
    const cookies = await getCookies('qun.qq.com')
    for (const i in cookies) {
        await win.webContents.session.cookies.set({
            url: 'https://web.qun.qq.com',
            domain: '.qun.qq.com',
            name: i,
            value: cookies[i],
        })
    }
    win.webContents.setWindowOpenHandler((details) => {
        if (details.url.startsWith('https://web.qun.qq.com/mannounce/')) {
            const detailWindow = openMannounceWindow(
                details.url.includes('detail') ? '查看群公告' : '发布新公告',
                250,
                details.url,
            )
            detailWindow.on('closed', () => {
                if (win.isDestroyed()) return
                win.webContents.reload()
            })
        }
        return { action: 'deny' }
    })
    win.webContents.on('did-finish-load', () => {
        win.webContents.executeJavaScript(fs.readFileSync(path.join(getStaticPath(), 'mannounceInj.js'), 'utf-8'))
    })
    await win.loadURL('https://web.qun.qq.com/mannounce/index.html#gc=' + -room.roomId)
}

export const openGroupFiles = async (room: Room) => {
    if (room.roomId >= 0) return

    const external = getConfig().externalGfsBrowser
    let url: string
    if (external) {
        url = external.replace('{groupId}', String(-room.roomId))
    } else if (getConfig().adapter === 'socketIo') {
        const token = await requestGfsToken(-room.roomId)
        url = `${getConfig().server}/file-manager/?${token}`
    } else {
        const token = gfsTokenManager.create(-room.roomId)
        url = `http://localhost:${socketIoProvider.getPort()}/file-manager/?${token}`
    }

    const size = screen.getPrimaryDisplay().size
    const win = newIcalinguaWindow({
        autoHideMenuBar: true,
        height: size.height - 200,
        width: 1500,
        webPreferences: {
            // 隔离群文件页与主窗口下载会话，避免转交后的下载再次触发当前监听器
            partition: 'file-manager',
            preload: path.join(getStaticPath(), 'fileManagerPreload.js'),
            contextIsolation: false,
        },
    })
    win.webContents.session.on('will-download', (_event, item) => {
        item.cancel()
        download(item.getURL(), item.getFilename())
    })
    await win.loadURL(url)
    await win.webContents.executeJavaScript('window.isAdmin = "' + (await isAdmin(room.roomId)) + '"')
}
