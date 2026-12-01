import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, nativeImage, powerMonitor, session, shell, WebContentsView } from 'electron'
import { appRoot, dataDir, devUnlocked } from './paths'
import { addAccount, IDLE_POLICIES, loadAccounts, loadDisabled, loadDnd, loadIdleMinutes, loadSelected, loadSidebarCollapsed, saveSidebarCollapsed, orderedAccounts, saveDnd, saveSelected, setIdlePolicy, reorderAccounts, setMuted, setBlurMedia, setServiceEnabled, setZoom, type Account } from './accounts'
import { logOut, removeAccount } from './accountops'
import { overlay } from './composite'
import { cacheFavicon, readIcon, type Fetcher } from './favicon'
import { validateNewAccount } from './validate'
import { presetFor, CHROME_UA } from './presets'
import { redirectAllowed, route } from './links'
import { candidatesFor, homesOf, pickTarget, siblingsFor } from './servicelinks'
import { acceptPopupRequest, createPopups, openTarget } from './popups'
import { blockedLine, isGesture, isSignIn, loadBlocking, popupBlocked, saveBlocking, type BlockingSettings } from './blocking'
import { createAdblock } from './adblock'
import { buildInWorker, loadEngineBytes, PRELOAD_PATH } from './adengine'
import { createBlockState, shieldMenuItems } from './blockstate'
import { createDispatcher } from './webrequest'
import { parseUnread, totalUnread } from './unread'
import { createTray } from './tray'
import { decideNotification } from './notify'
import { permissionAllowed } from './permissions'
import { createHibernator, launchAsleep, limitMinutes } from './hibernate'
import { createLock, isLockShortcut } from './lock'
import { createGuardedIpc } from './guard'
import { wireTriggers } from './triggers'
import { resetData, RESET_WORD } from './reset'
import { isAutostart, setAutostart, startsHidden } from './autostart'
import { applyIdle } from './prefs'
import { checkForUpdate, realRun, type UpdateInfo } from './updater'
import { version } from '../../package.json'
import { buildContextMenu, rowMenuItems } from './contextmenu'
import { doneNotice, loadDownloads, saveDownloads, uniquePath } from './downloads'
import { nextZoom, switchTarget, zoomKey, type KeyInput } from './shortcuts'
import { sidebarOrder } from './services'
import { onPartition, partitionKey, partitionOf } from './sharing'
import { secondLaunch } from './singleinstance'
import { isSidebarShortcut, panelBounds as layoutBounds } from './layout'

// Both must run before `ready`. setName first: it resets the default userData path, which setPath then overrides,
// so sessions and partitions still land in the chosen dir. The name is what notifications and the tray show.
app.setName('GuiseDesk')
app.setDesktopName('guisedesk.desktop')
const dir = dataDir(process.env, homedir())
mkdirSync(dir, { recursive: true })
app.setPath('userData', dir)
// One copy per data dir (D35): the lock follows userData, so dev and test dirs get their own. A second copy exits here,
// before the lock file, the session or any window is touched.
if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

// Content panel inside the renderer layout (D26 compact): numbers in layout.ts, shared with Sidebar.vue.
// Sidebar rail state (D24), loaded from settings in createWindow.
let sidebarCollapsed = false
function panelBounds(win: BrowserWindow) {
  const [w, h] = win.getContentSize()
  return layoutBounds(w, h, sidebarCollapsed)
}
// The account page's corners match the rounded inset panel (10px in tokens.css).
const VIEW_RADIUS = 10

// App lock (D9): main is the source of truth. Locked or in setup, no account data goes to the renderer and no service view
// is on the window. GUISEDESK_DEV_UNLOCKED=1 (dev only, honoured only with GUISEDESK_DATA plus GUISEDESK_DEV or GUISEDESK_SHOT, never for ~/.config/GuiseDesk) skips the lock for screenshot runs.
const lock = createLock({ dir, startUnlocked: devUnlocked(process.env, dir, homedir()) })
const isUnlocked = () => lock.state() === 'unlocked'
// Every channel that returns or acts on account data is registered through this: it refuses while locked.
const gipc = createGuardedIpc(ipcMain, isUnlocked)

// No application menu (its default has Reload and DevTools); DevTools only in dev runs.
Menu.setApplicationMenu(null)
const devTools = process.env.GUISEDESK_DEV === '1'

const views = new Map<string, WebContentsView>()
let attached: WebContentsView | undefined
// While a dialog is open the service view is detached (it would draw over the dialog).
let dialogOpen = false
// Unread count per account id, from page titles. GUISEDESK_FAKE_COUNTS="id=3,id2=12" (dev only) pins them instead.
const counts: Record<string, number> = {}
const fakeCounts = process.env.GUISEDESK_FAKE_COUNTS
let onCounts: () => void = () => {}
let quitting = false
// Global Do Not Disturb (D19), loaded from settings in createWindow.
let dnd = false
// Services switched off in Settings (D6): hidden from the sidebar, no notifications, sessions kept.
let disabled = new Set<string>()
// Which account a service view's webContents belongs to, for notification IPC.
const owner = new Map<number, Account>()
// Hibernation (D7): sleep = view destroyed, partition kept. sleepState feeds the sidebar (ZZ) and the asleep panel.
const hib = createHibernator(Date.now)
const sleepState: Record<string, { minutes: number; waking: boolean }> = {}
let attachedId: string | undefined
// Input anywhere in the app (window or a service view) restarts the idle period; set once the triggers are wired.
let touchIdle: () => void = () => {}
let toggleSidebar: () => void = () => {}
// Zoom keys (D32): true when the key was a zoom key (swallowed), whether or not a view was there to zoom.
let zoomKeyDown: (i: KeyInput) => boolean = () => false
// Ctrl+1..9 / Ctrl+Tab (D33): true when the key switched the account.
let switchKeyDown: (i: KeyInput) => boolean = () => false
const live = new Set<Notification>() // keep references so click handlers survive GC

/** One request to the site for its favicon (Custom URL accounts only, once per host). */
const fetchSite: Fetcher = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) })
  if (!r.ok) return null
  const bytes = new Uint8Array(await r.arrayBuffer())
  return bytes.length > 512 * 1024 ? null : { contentType: r.headers.get('content-type') ?? '', bytes }
}

// Popup windows (D37): middle-click / Ctrl+click on a same-service link. Closed on lock, logout, remove and sleep.
const popups = createPopups<BrowserWindow>((w) => {
  if (!w.isDestroyed()) w.close()
})

// An external link (D40): set in createWindow, which owns the account list and the window. Default: the browser.
let openOut: (url: string) => void = (url) => void shell.openExternal(url)
// Open in another account (D46): set in createWindow too. siblingsOf lists the other-partition accounts of the service.
let siblingsOf: (a: Account) => Account[] = () => []
let openIn: (url: string, c: Account[]) => void = () => {}
// Post under the cursor (D46): main asks the service preload, which answers on 'post:at-result'.
const postWaiters = new Map<number, (url: string | null) => void>()
let postSeq = 0
function postAt(wc: Electron.WebContents, x: number, y: number): Promise<string | null> {
  if (!presetFor(owner.get(wc.id)?.serviceId ?? '')?.postLink) return Promise.resolve(null)
  return new Promise((resolve) => {
    const id = ++postSeq
    const done = (u: string | null) => {
      clearTimeout(t)
      postWaiters.delete(id)
      resolve(u)
    }
    const t = setTimeout(() => done(null), 150)
    postWaiters.set(id, done)
    wc.send('post:at', id, x, y)
  })
}

// Ad and pop-up blocking (D45): read once, changed from Settings > General. Sessions seen so far get the ad blocker.
let blocking: BlockingSettings = loadBlocking(dir)
// Top bar chips: blocked count per account, last dropped pop-up. onBlockChange is set in createWindow (it owns the window).
let onBlockChange: () => void = () => {}
const blockState = createBlockState(() => onBlockChange())
// webContents id -> account id, for service views and their popups (the blocked count and the pop-up chip).
const wcAccount = new Map<number, string>()
const adblock = createAdblock({
  dir,
  build: buildInWorker,
  load: loadEngineBytes,
  handle: (ch, fn) => ipcMain.handle(ch, fn),
  preloadPath: PRELOAD_PATH,
  wanted: () => blocking.ads,
  onBlocked: (wcId, url) => {
    const id = wcAccount.get(wcId)
    if (id) blockState.blocked(id, url)
  }
})
// One webRequest dispatcher per session: features add named handlers, removing one never clears another.
const dispatchers = new WeakMap<Electron.Session, ReturnType<typeof createDispatcher>>()
const dispatcherFor = (ses: Electron.Session) => {
  let d = dispatchers.get(ses)
  if (!d) dispatchers.set(ses, (d = createDispatcher(ses.webRequest as never)))
  return d
}
const blockSessions = new Set<Electron.Session>()
function hookBlocking(ses: Electron.Session): void {
  blockSessions.add(ses)
  void adblock.setSession(ses, dispatcherFor(ses), blocking.ads)
}
// Last click, tap or key press per webContents, for the pop-up rule. Also tags the webContents with its account and
// resets the account's chips on each main-frame navigation.
const lastGesture = new Map<number, number>()
function trackGestures(wc: Electron.WebContents, accountId: string, isView: boolean): void {
  const id = wc.id
  wcAccount.set(id, accountId)
  wc.on('input-event', (_e, i) => {
    if (isGesture(i.type)) lastGesture.set(id, Date.now())
  })
  if (isView) wc.on('did-start-navigation', (d) => {
    if (d.isMainFrame && !d.isSameDocument) blockState.navigated(accountId)
  })
  wc.once('destroyed', () => {
    lastGesture.delete(id)
    wcAccount.delete(id)
  })
}
/**
 * The pop-up rule (D45, D37 amendment): a window the page opened with no click or key in the last 5 s, or an ad
 * click-through page, is dropped, logged and offered in the top bar ("Pop-up blocked", open anyway).
 * Middle-click / Ctrl+click on a link (disposition background-tab) and sign-in pages are always allowed.
 */
function blockedPopup(wc: Electron.WebContents, accountId: string, url: string, disposition?: string): boolean {
  if (!blocking.popups) return false
  const now = Date.now()
  const last = lastGesture.get(wc.id)
  const dropped =
    popupBlocked({ on: true, now, lastGesture: last, disposition, url }) ||
    (blocking.ads && disposition !== 'background-tab' && adblock.isAdPopup(url, wc.getURL()))
  if (!dropped) return false
  console.warn(blockedLine(url, now, last))
  blockState.popup(accountId, url)
  return true
}

/** Link rules (D8) shared by a service view and its popups: in-app stays, external goes to the browser, redirects are checked. */
function hookNav(wc: Electron.WebContents, a: Account): (url: string) => boolean {
  const go = (url: string): boolean => {
    const r = route(url, a)
    if (r.action === 'in-app') {
      if (r.url !== url) wc.loadURL(r.url)
      return r.url === url
    }
    if (r.action === 'external') openOut(r.url)
    return false
  }
  wc.on('will-navigate', (e, url) => {
    if (!go(url)) e.preventDefault()
  })
  wc.on('will-redirect', (e, url, _isInPlace, isMainFrame) => {
    if (!isMainFrame) return
    const d = redirectAllowed(url, a)
    if (d.allow) return
    e.preventDefault()
    if (d.open) openOut(d.open)
    if (d.load) wc.loadURL(d.load)
  })
  return go
}

/** A normal window on the account's session, no app preload (D37). A same-service window.open inside it loads in itself. */
function openPopup(a: Account, url: string): void {
  const w = new BrowserWindow({
    width: 1000,
    height: 800,
    autoHideMenuBar: true,
    backgroundColor: '#15151c',
    icon: join(__dirname, '../../resources/icon.png'),
    webPreferences: { partition: partitionOf(a), sandbox: true, contextIsolation: true, devTools }
  })
  w.removeMenu()
  const wc = w.webContents
  wc.setUserAgent(presetFor(a.serviceId)?.userAgent ?? CHROME_UA)
  const go = hookNav(wc, a)
  trackGestures(wc, a.id, false)
  hookBlocking(wc.session)
  hookSignInWindows(wc, a)
  wc.setWindowOpenHandler(({ url: u, disposition }) => {
    if (blockedPopup(wc, a.id, u, disposition)) return { action: 'deny' }
    if (isSignIn(u)) return SIGN_IN_WINDOW
    const r = route(u, a)
    if (r.action === 'in-app') wc.loadURL(r.url)
    else go(u)
    return { action: 'deny' }
  })
  hookContextMenu(wc)
  wc.setZoomLevel(a.zoom ?? 0)
  wc.on('dom-ready', () => wc.setZoomLevel(a.zoom ?? 0))
  wc.on('page-title-updated', (_e, title) => w.setTitle(title))
  wc.on('before-input-event', (e, input) => {
    hib.touch(a.id)
    touchIdle()
    if (input.type !== 'keyDown') return
    // Ctrl+L locks from a popup too; locking closes every popup (D37).
    if (isLockShortcut(input)) {
      e.preventDefault()
      lock.lock()
      return
    }
    if (input.key === 'Escape' || (input.control && !input.alt && !input.shift && input.key.toLowerCase() === 'w')) {
      e.preventDefault()
      w.close()
    }
  })
  popups.add(a.id, w)
  w.on('closed', () => popups.forget(w))
  void wc.loadURL(url)
}

/**
 * Sign-in pop-up (Google, Apple, Microsoft, Facebook "Continue with ..."): a real child window, so the page keeps
 * window.opener and gets the login result back. In the browser the result never reaches the service view.
 */
const SIGN_IN_WINDOW = { action: 'allow' as const, overrideBrowserWindowOptions: { width: 500, height: 680, autoHideMenuBar: true, backgroundColor: '#ffffff' } }
function hookSignInWindows(wc: Electron.WebContents, a: Account): void {
  wc.on('did-create-window', (w) => {
    w.removeMenu()
    const cw = w.webContents
    cw.setUserAgent(presetFor(a.serviceId)?.userAgent ?? CHROME_UA)
    // Links the sign-in page opens itself (help, privacy) go to the browser.
    cw.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    cw.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        e.preventDefault()
        w.close()
      }
    })
    popups.add(a.id, w)
    w.on('closed', () => popups.forget(w))
  })
}

/** Where a window.open from a service view goes (D8, D37): popup, same view, the browser, or nowhere. */
function openFromView(wc: Electron.WebContents, a: Account, url: string, disposition: string): void {
  const r = route(url, a)
  const target = openTarget(disposition, r.action)
  if (target === 'popup') openPopup(a, r.url)
  else if (target === 'same-view') wc.loadURL(r.url)
  else if (target === 'external') openOut(r.url)
}

/** Link policy (D8): in-app loads in this view; a tab-style open (D37) gets a popup; mailto goes out; the rest is denied or external. */
function hookLinks(v: WebContentsView, a: Account): void {
  const wc = v.webContents
  hookNav(wc, a)
  trackGestures(wc, a.id, true)
  hookSignInWindows(wc, a)
  wc.setWindowOpenHandler(({ url, disposition }) => {
    if (blockedPopup(wc, a.id, url, disposition)) return { action: 'deny' }
    if (isSignIn(url)) return SIGN_IN_WINDOW
    openFromView(wc, a, url, disposition)
    return { action: 'deny' }
  })
  wc.on('before-input-event', (e, input) => {
    hib.touch(a.id)
    touchIdle()
    // Ctrl+B toggles the sidebar, but never while locked (the view is off the window then anyway).
    if (isSidebarShortcut(input) && isUnlocked()) {
      e.preventDefault()
      toggleSidebar()
      return
    }
    if (zoomKeyDown(input) || switchKeyDown(input)) {
      e.preventDefault()
      return
    }
    // Ctrl+L locks even while focus is inside a service page (the page never sees the key).
    if (isLockShortcut(input)) {
      e.preventDefault()
      lock.lock()
    }
  })
  wc.on('page-title-updated', (_e, title) => {
    if (fakeCounts) return
    counts[a.id] = parseUnread(title, presetFor(a.serviceId))
    onCounts()
  })
}

/** Right-click menu (D30): the template builder gives action ids; they map to webContents, clipboard and shell calls here. */
function hookContextMenu(wc: Electron.WebContents): void {
  wc.on('context-menu', async (_e, p) => {
    const nav = wc.navigationHistory
    // Service views only (owner map), not popups or the app UI (D46).
    const me = owner.get(wc.id)
    const sibs = me && isUnlocked() ? siblingsOf(me) : []
    const post = sibs.length && !(p.linkURL && pickTarget(p.linkURL, null, '', homesOf(me!))) ? await postAt(wc, p.x / wc.getZoomFactor(), p.y / wc.getZoomFactor()) : null
    const items = buildContextMenu(p, { canGoBack: nav.canGoBack(), canGoForward: nav.canGoForward(), locked: !isUnlocked(), siblings: sibs.length })
    if (!items.length) return
    const run = (action: string, value?: string) => {
      switch (action) {
        case 'open-link':
          if (/^https?:\/\//i.test(p.linkURL)) void shell.openExternal(p.linkURL)
          break
        case 'open-in-other': if (me) openIn(pickTarget(p.linkURL, post, wc.getURL(), homesOf(me)), sibs); break
        case 'copy-link': clipboard.writeText(p.linkURL); break
        case 'save-image': wc.downloadURL(p.srcURL); break
        case 'copy-image': wc.copyImageAt(p.x, p.y); break
        case 'copy-image-address': clipboard.writeText(p.srcURL); break
        case 'spell': if (value) wc.replaceMisspelling(value); break
        case 'undo': wc.undo(); break
        case 'redo': wc.redo(); break
        case 'cut': wc.cut(); break
        case 'copy': wc.copy(); break
        case 'paste': wc.paste(); break
        case 'select-all': wc.selectAll(); break
        case 'back': nav.goBack(); break
        case 'forward': nav.goForward(); break
        case 'reload': wc.reload(); break
      }
    }
    Menu.buildFromTemplate(
      items.map((i) => ('type' in i ? { type: 'separator' as const } : { label: i.label, enabled: i.enabled, click: () => run(i.action, i.value) }))
    ).popup()
  })
}

/** Downloads (D31): hooked once per account session (a session is shared by a rebuilt view). */
const hookedSessions = new WeakSet<object>()
let onDownloadDone: (ok: boolean, file: string) => void = () => {}
function hookDownloads(ses: Electron.Session): void {
  if (hookedSessions.has(ses)) return
  hookedSessions.add(ses)
  ses.on('will-download', (_e, item) => {
    const s = loadDownloads(dir)
    const folder = s.dir ?? app.getPath('downloads')
    const name = item.getFilename()
    if (s.ask) item.setSaveDialogOptions({ defaultPath: uniquePath(folder, name, existsSync) })
    else item.setSavePath(uniquePath(folder, name, existsSync))
    item.once('done', (_ev, state) => {
      const path = item.getSavePath()
      onDownloadDone(state === 'completed', path)
    })
  })
}

function viewFor(a: Account): WebContentsView {
  let v = views.get(a.id)
  if (!v) {
    v = new WebContentsView({
      webPreferences: {
        partition: partitionOf(a),
        sandbox: true,
        contextIsolation: true,
        devTools,
        preload: join(__dirname, '../preload/index.js'),
        additionalArguments: ['--gd-service', ...(presetFor(a.serviceId)?.postLink ? ['--gd-postlink=' + JSON.stringify(presetFor(a.serviceId)!.postLink)] : []), ...(presetFor(a.serviceId)?.blurMedia ? ['--gd-blur=' + JSON.stringify(presetFor(a.serviceId)!.blurMedia)] : []), ...(presetFor(a.serviceId)?.dragScroll ? ['--gd-dragscroll'] : [])]
      }
    })
    owner.set(v.webContents.id, a)
    const ses = v.webContents.session
    hookDownloads(ses)
    hookBlocking(ses)
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(permissionAllowed(permission)))
    ses.setPermissionCheckHandler((_wc, permission) => permissionAllowed(permission))
    const preset = presetFor(a.serviceId)
    v.setBorderRadius(VIEW_RADIUS)
    v.webContents.setUserAgent(preset?.userAgent ?? CHROME_UA)
    hookLinks(v, a)
    hookContextMenu(v.webContents)
    // Saved zoom (D32): applied now and again after each load (a new origin starts at 100%).
    v.webContents.setZoomLevel(a.zoom ?? 0)
    v.webContents.on('dom-ready', () => v!.webContents.setZoomLevel(owner.get(v!.webContents.id)?.zoom ?? 0))
    v.webContents.loadURL(preset?.startUrl ?? a.custom?.url ?? 'about:blank')
    views.set(a.id, v)
  }
  return v
}

/** Page notification (D4): decide, then show a native one; click shows the window and selects the account. */
function notify(win: BrowserWindow, a: Account, p: { title?: string; body?: string; icon?: string }, onClick: () => void): void {
  const d = decideNotification(
    {
      accountId: a.id,
      serviceName: presetFor(a.serviceId)?.name ?? a.custom?.name ?? a.serviceId,
      label: a.label,
      title: String(p.title ?? '').slice(0, 200),
      body: String(p.body ?? '').slice(0, 1000),
      icon: p.icon
    },
    { muted: a.muted, dnd, asleep: hib.isAsleep(a.id), locked: !isUnlocked(), disabled: disabled.has(a.serviceId) }
  )
  if (d.action === 'drop' || !Notification.isSupported()) return
  // Linux has no subtitle: the service line goes under the body (frame 7).
  const n = new Notification({ title: d.title, body: [d.body, d.subtitle].filter(Boolean).join('\n') })
  live.add(n)
  n.on('click', onClick)
  n.on('close', () => live.delete(n))
  n.show()
}

/** Puts the selected view in the panel. A view rebuilt from sleep is attached only once its page has loaded; the asleep panel covers the gap. */
function attach(win: BrowserWindow, v: WebContentsView): void {
  if (win.isDestroyed() || dialogOpen || !isUnlocked() || attached !== v || (attachedId && sleepState[attachedId]?.waking)) return
  win.contentView.addChildView(v)
  v.setBounds(panelBounds(win))
}

function detach(win: BrowserWindow, v: WebContentsView): void {
  if (!win.isDestroyed() && win.contentView.children.includes(v)) win.contentView.removeChildView(v)
}

function show(win: BrowserWindow, a: Account, push: () => void): void {
  if (attached) detach(win, attached)
  hib.touch(a.id)
  const wasAsleep = hib.isAsleep(a.id)
  if (wasAsleep) {
    hib.wake(a.id)
    sleepState[a.id] = { ...sleepState[a.id], waking: true }
  }
  const v = viewFor(a)
  attached = v
  attachedId = a.id
  if (wasAsleep) {
    const done = () => {
      if (!sleepState[a.id]?.waking) return
      delete sleepState[a.id]
      push()
      attach(win, v)
    }
    v.webContents.once('did-finish-load', done)
    v.webContents.once('did-fail-load', done)
    push()
    return
  }
  attach(win, v)
}

function sleepAccount(a: Account, minutes = limitMinutes(a) ?? 0): void {
  popups.closeFor(a.id)
  const v = views.get(a.id)
  if (v) {
    owner.delete(v.webContents.id)
    views.delete(a.id)
    v.webContents.close()
  }
  sleepState[a.id] = { minutes, waking: false }
}

function setDialog(win: BrowserWindow, open: boolean): void {
  if (open === dialogOpen) return
  dialogOpen = open
  if (!attached) return
  if (open) detach(win, attached)
  else attach(win, attached)
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1240,
    height: 780,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: '#15151c',
    autoHideMenuBar: true,
    title: 'GuiseDesk',
    icon: join(__dirname, '../../resources/icon.png'),
    // Started on login (--hidden): stay in the tray. The lock still starts locked.
    show: !startsHidden(process.argv),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      devTools
    }
  })
  // Dev-only: GUISEDESK_SHOT_DIALOG=add opens the Add account dialog, =reset the reset confirm screen, for the screenshot.
  // =settings opens Settings with the sheet of account GUISEDESK_SHOT_SHEET.
  const dialogQuery =
    process.env.GUISEDESK_SHOT && ['add', 'reset', 'settings'].includes(process.env.GUISEDESK_SHOT_DIALOG ?? '')
      ? `dialog=${process.env.GUISEDESK_SHOT_DIALOG}&sheet=${encodeURIComponent(process.env.GUISEDESK_SHOT_SHEET ?? '')}&tab=${encodeURIComponent(process.env.GUISEDESK_SHOT_TAB ?? '')}`
      : ''
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL + (dialogQuery && `?${dialogQuery}`))
  else win.loadFile(join(__dirname, '../renderer/index.html'), { search: dialogQuery })

  const showWindow = () => {
    win.show()
    win.focus()
  }
  // A second launch: raise this window (lock state unchanged) unless it was a --hidden login start.
  app.on('second-instance', (_e, argv) => {
    if (secondLaunch(argv) === 'ignore') return
    if (win.isMinimized()) win.restore()
    showWindow()
  })
  dnd = loadDnd(dir)
  // Tray Settings: raise the window, and open the screen only when unlocked (the renderer ignores it otherwise too).
  const openSettings = () => {
    showWindow()
    if (isUnlocked()) win.webContents.send('settings:open')
  }
  const tray = createTray(showWindow, () => lock.lock(), openSettings, dnd, (on) => {
    dnd = on
    saveDnd(dir, on)
    if (!win.isDestroyed() && isUnlocked()) win.webContents.send('prefs:dnd-changed', on)
  })
  // Close hides to the tray; only quitting (tray Quit, session end) really closes.
  win.on('close', (e) => {
    if (quitting) return
    e.preventDefault()
    win.hide()
  })

  disabled = new Set(loadDisabled(dir))
  sidebarCollapsed = loadSidebarCollapsed(dir)
  // The rail changes the panel width: tell the renderer and resize the attached view at once.
  const setSidebar = (c: boolean) => {
    if (c === sidebarCollapsed) return
    sidebarCollapsed = c
    saveSidebarCollapsed(dir, c)
    attached?.setBounds(panelBounds(win))
    if (!win.isDestroyed()) win.webContents.send('sidebar:changed', c)
  }
  toggleSidebar = () => setSidebar(!sidebarCollapsed)
  let accounts = orderedAccounts(loadAccounts(dir))
  const enabled = () => accounts.filter((a) => !disabled.has(a.serviceId))
  let selectedId = loadSelected(dir)
  if (!enabled().some((a) => a.id === selectedId)) selectedId = enabled()[0]?.id
  // Custom icons are cached files; the renderer gets them as data URLs.
  const snapshot = () => ({
    accounts: accounts.map((a) =>
      a.custom ? { ...a, custom: { ...a.custom, icon: readIcon(dir, a.custom.icon) } } : a
    ),
    selectedId,
    disabledServices: [...disabled],
    sidebarCollapsed
  })
  // Zoom (D32): Ctrl+= / Ctrl+- / Ctrl+0 act on the shown account; saved per account, pushed to the renderer for the top bar chip.
  const changeZoom = (id: string, level: number) => {
    accounts = orderedAccounts(setZoom(dir, id, level))
    const v = views.get(id)
    const held = owner.get(v?.webContents.id ?? -1)
    if (held) held.zoom = level === 0 ? undefined : level
    v?.webContents.setZoomLevel(level)
    if (!win.isDestroyed() && isUnlocked()) win.webContents.send('accounts:zoom', snapshot())
  }
  zoomKeyDown = (input) => {
    const dirKey = zoomKey(input)
    if (!dirKey) return false
    const a = isUnlocked() && !dialogOpen ? accounts.find((x) => x.id === attachedId) : undefined
    if (a) changeZoom(a.id, nextZoom(a.zoom ?? 0, dirKey))
    return true
  }
  const fromApp = (e: { sender: { id: number } }) => e.sender.id === win.webContents.id
  ipcMain.removeHandler('lock:state')
  ipcMain.handle('lock:state', (e) => (fromApp(e) ? lock.info() : { state: 'locked' }))
  ipcMain.removeHandler('lock:setup')
  ipcMain.handle('lock:setup', (e, kind, secret, repeat) => (fromApp(e) ? lock.setup(kind, secret, repeat) : { error: 'Refused' }))
  ipcMain.removeHandler('lock:unlock')
  ipcMain.handle('lock:unlock', (e, entry) => (fromApp(e) ? lock.unlock(entry) : { result: 'wrong' }))
  ipcMain.removeAllListeners('lock:lock')
  ipcMain.on('lock:lock', (e) => fromApp(e) && lock.lock())
  // Idle (D15): the app window and service views report mouse input through the preload; keys come from before-input-event.
  // The setting is read at start; Settings changes it through applyIdle (setMinutes).
  const triggers = wireTriggers({ lock, power: powerMonitor, now: Date.now, minutes: loadIdleMinutes(dir) })
  touchIdle = triggers.touch
  setInterval(triggers.check, 10_000).unref()
  ipcMain.removeAllListeners('idle:touch')
  ipcMain.removeHandler('blur:state')
  ipcMain.handle('blur:state', (e) => !!owner.get(e.sender.id)?.blurMedia)
  ipcMain.on('popup:request', (e, url) => {
    const a = owner.get(e.sender.id)
    const u = a && isUnlocked() ? acceptPopupRequest(url, a) : null
    if (a && u) openPopup(a, u)
  })
  ipcMain.on('post:at-result', (e, id, url) => {
    if (owner.has(e.sender.id) && typeof id === 'number') postWaiters.get(id)?.(typeof url === 'string' ? url : null)
  })
  ipcMain.on('idle:touch', (e) => (fromApp(e) || owner.has(e.sender.id)) && triggers.touch())
  // Self-update (D29): check once the window is up and every 12 h; apply hands over to a temp copy of update.sh and quits.
  const root = appRoot(app.getAppPath(), existsSync)
  let update: UpdateInfo | { state: 'checking' } = { state: 'checking' }
  const setUpdate = (u: UpdateInfo) => {
    update = u
    if (!win.isDestroyed() && isUnlocked()) win.webContents.send('update:changed', u)
  }
  const runCheck = async () => {
    const u = await checkForUpdate({ root, current: version, env: process.env, run: realRun })
    setUpdate(u)
    return u
  }
  win.webContents.once('did-finish-load', () => void runCheck())
  setInterval(() => void runCheck(), 12 * 3600_000).unref()
  gipc.handle('update:state', (e: { sender: { id: number } }) => (fromApp(e) ? update : undefined))
  gipc.handle('update:check', (e: { sender: { id: number } }) => (fromApp(e) ? runCheck() : undefined))
  gipc.handle('update:apply', (e: { sender: { id: number } }) => {
    if (!fromApp(e) || update.state !== 'available' || !('latest' in update) || !update.latest) return false
    // update.sh is copied first: the checkout rewrites launchers/update.sh while the script runs.
    const copy = join(mkdtempSync(join(tmpdir(), 'guisedesk-update-')), 'update.sh')
    copyFileSync(join(root, 'launchers', 'update.sh'), copy)
    const log = openSync(join(dir, 'update.log'), 'a')
    spawn('sh', [copy, update.latest, String(process.pid), root, join(dir, 'update.log')], { detached: true, stdio: ['ignore', log, log] }).unref()
    app.quit()
    return true
  })
  // Downloads (D31): finished notice respects DND; locked hides the name; a click shows the file in its folder.
  onDownloadDone = (ok, path) => {
    if (dnd || !Notification.isSupported()) return
    const d = doneNotice({ ok, file: basename(path), locked: !isUnlocked() })
    const n = new Notification({ title: d.title, body: d.body })
    live.add(n)
    if (ok && path) n.on('click', () => shell.showItemInFolder(path))
    n.on('close', () => live.delete(n))
    n.show()
  }
  const downloadsView = () => {
    const s = loadDownloads(dir)
    return { dir: s.dir ?? app.getPath('downloads'), ask: s.ask }
  }
  gipc.handle('downloads:get', (e: { sender: { id: number } }) => (fromApp(e) ? downloadsView() : undefined))
  gipc.handle('downloads:set', (e: { sender: { id: number } }, v: { ask?: unknown }) => {
    if (!fromApp(e) || !v || typeof v !== 'object') return false
    saveDownloads(dir, { ...loadDownloads(dir), ask: v.ask === true })
    return true
  })
  gipc.handle('downloads:pick', async (e: { sender: { id: number } }) => {
    if (!fromApp(e)) return undefined
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: downloadsView().dir })
    const picked = r.canceled ? undefined : r.filePaths[0]
    if (picked) saveDownloads(dir, { ...loadDownloads(dir), dir: picked })
    return picked
  })
  // Ad and pop-up blocking (D45): Settings > General. Ads apply to every open session at once; pop-ups to the next window.open.
  gipc.handle('blocking:get', (e: { sender: { id: number } }) => (fromApp(e) ? blocking : undefined))
  gipc.handle('blocking:set', async (e: { sender: { id: number } }, v: { ads?: unknown; popups?: unknown }) => {
    if (!fromApp(e) || !v || typeof v !== 'object') return false
    const next = { ads: typeof v.ads === 'boolean' ? v.ads : blocking.ads, popups: typeof v.popups === 'boolean' ? v.popups : blocking.popups }
    const adsChanged = next.ads !== blocking.ads
    blocking = next
    saveBlocking(dir, next)
    if (adsChanged) {
      await Promise.all([...blockSessions].map((ses) => adblock.setSession(ses, dispatcherFor(ses), next.ads)))
      for (const v of views.values()) if (!v.webContents.isDestroyed()) v.webContents.reload()
    }
    pushBlock()
    return true
  })
  // Top bar chips (D45): counts and the dropped pop-up per account; "open anyway" runs the normal window.open handling.
  const pushBlock = () => {
    if (!win.isDestroyed() && isUnlocked()) win.webContents.send('block:update', { ads: blocking.ads, accounts: blockState.snapshot() })
  }
  onBlockChange = pushBlock
  gipc.handle('block:state', (e: { sender: { id: number } }) => (fromApp(e) ? { ads: blocking.ads, accounts: blockState.snapshot() } : undefined))
  // Shield chip (D45): a native menu (it shows above the service view) with the stats and actions.
  gipc.on('block:menu', (e: { sender: { id: number } }, id: string) => {
    const a = fromApp(e) && accounts.find((x) => x.id === id)
    if (!a) return
    Menu.buildFromTemplate(
      shieldMenuItems(blockState.get(a.id), blocking.ads).map((i) =>
        i.separator ? { type: 'separator' as const } : {
          label: i.label,
          enabled: i.enabled,
          click: () => {
            if (i.action === 'settings') win.webContents.send('settings:open-tab', 'General')
            else if (i.action === 'open-popup') {
              const v = views.get(a.id)
              const url = v && !v.webContents.isDestroyed() ? blockState.take(a.id) : undefined
              if (v && url) openFromView(v.webContents, a, url, 'foreground-tab')
            }
          }
        }
      )
    ).popup({ window: win })
  })
  gipc.handle('block:open-popup', (e: { sender: { id: number } }, id: string) => {
    if (!fromApp(e) || typeof id !== 'string') return false
    const a = accounts.find((x) => x.id === id)
    const v = views.get(id)
    const url = a && v && !v.webContents.isDestroyed() ? blockState.take(id) : undefined
    if (!a || !v || !url) return false
    openFromView(v.webContents, a, url, 'foreground-tab')
    return true
  })
  // Settings > Lock, Notifications, General. All behind the guard; the idle choice reaches the running timer.
  const autostartOpts = () => ({ env: process.env, home: homedir(), appPath: appRoot(app.getAppPath(), existsSync) })
  gipc.handle('prefs:get', (e: { sender: { id: number } }) =>
    fromApp(e) ? { idleLock: loadIdleMinutes(dir), dnd, startOnLogin: isAutostart(autostartOpts()) } : undefined
  )
  gipc.handle('prefs:idle', (e: { sender: { id: number } }, v: unknown) => fromApp(e) && applyIdle(dir, v, triggers))
  gipc.handle('prefs:dnd', (e: { sender: { id: number } }, on: unknown) => {
    if (!fromApp(e)) return false
    dnd = !!on
    saveDnd(dir, dnd)
    tray.setDnd(dnd)
    return true
  })
  gipc.handle('prefs:autostart', (e: { sender: { id: number } }, on: unknown) => {
    if (!fromApp(e)) return false
    try {
      setAutostart(autostartOpts(), !!on)
      return true
    } catch (err) {
      console.error('autostart failed:', err)
      return false
    }
  })
  gipc.handle('lock:change', (e: { sender: { id: number } }, current: string, kind: 'pin' | 'password', secret: string, repeat: string) =>
    fromApp(e) ? lock.change(String(current ?? ''), kind, String(secret ?? ''), String(repeat ?? '')) : { error: 'Refused' }
  )
  // Reset (D14): after RESET is typed, drop every view, wipe the partitions' storage, delete the files, back to setup.
  ipcMain.removeHandler('lock:reset')
  ipcMain.handle('lock:reset', async (e, typed) => {
    if (!fromApp(e) || lock.state() === 'setup') return { error: 'Refused' }
    if (typed !== RESET_WORD) return { error: `Type ${RESET_WORD} to confirm` }
    const keys = new Set([...loadAccounts(dir).map(partitionKey), ...views.keys()])
    if (attached) detach(win, attached)
    attached = undefined
    attachedId = undefined
    for (const v of views.values()) {
      owner.delete(v.webContents.id)
      v.webContents.close()
    }
    views.clear()
    for (const key of keys) {
      const ses = session.fromPartition(`persist:${key}`)
      await ses.clearStorageData().catch(() => {})
      await ses.clearCache().catch(() => {})
    }
    const r = resetData(dir, typed)
    if ('error' in r) return r
    accounts = []
    selectedId = undefined
    for (const k of Object.keys(counts)) delete counts[k]
    for (const k of Object.keys(sleepState)) delete sleepState[k]
    lock.reset()
    return r
  })
  // Ctrl+L inside the app UI (a focused service view is handled in hookLinks).
  win.webContents.on('before-input-event', (e, input) => {
    touchIdle()
    if (isSidebarShortcut(input) && isUnlocked()) {
      e.preventDefault()
      toggleSidebar()
      return
    }
    if (zoomKeyDown(input) || switchKeyDown(input)) {
      e.preventDefault()
      return
    }
    if (!isLockShortcut(input)) return
    e.preventDefault()
    lock.lock()
  })
  lock.onChange(() => {
    if (win.isDestroyed()) return
    if (isUnlocked()) {
      if (attached) attach(win, attached)
    } else {
      // Views keep running; they just leave the window. The renderer wipes its own account data on 'locked'.
      dialogOpen = false
      pending = undefined
      popups.closeAll()
      if (attached) detach(win, attached)
      win.webContents.focus()
    }
    tray.setUnread(totalUnread(counts), !isUnlocked())
    win.webContents.send('lock:changed', lock.info())
  })
  gipc.handle('accounts:state', snapshot)
  const push = () => {
    tray.setUnread(totalUnread(counts), !isUnlocked())
    if (!win.isDestroyed() && isUnlocked()) win.webContents.send('unread:update', counts)
  }
  const pushSleep = () => {
    if (!win.isDestroyed() && isUnlocked()) win.webContents.send('sleep:update', { ...sleepState })
  }
  gipc.handle('sleep:get', () => ({ ...sleepState }))
  // D39: every account but the selected one starts asleep, like Sleep now (minutes 0). No views exist yet, so only state is set.
  for (const id of launchAsleep(accounts, selectedId)) {
    hib.sleep(id)
    sleepState[id] = { minutes: 0, waking: false }
  }
  // Dev-only: GUISEDESK_FAKE_ASLEEP=<id> starts that account asleep (stays asleep even if selected, so the panel can be shot).
  const fakeAsleep = process.env.GUISEDESK_FAKE_ASLEEP
  if (accounts.some((a) => a.id === fakeAsleep)) {
    hib.sleep(fakeAsleep!)
    sleepState[fakeAsleep!] = { minutes: 30, waking: false }
  }
  // GUISEDESK_SLEEP_TICK_MS (dev-only) shortens the one-minute sweep.
  setInterval(() => {
    for (const id of hib.sweep(accounts, selectedId)) sleepAccount(accounts.find((a) => a.id === id)!)
    pushSleep()
  }, Number(process.env.GUISEDESK_SLEEP_TICK_MS) || 60_000).unref()
  onCounts = push
  for (const pair of fakeCounts?.split(',') ?? []) {
    const [id, n] = pair.split('=')
    if (id) counts[id] = Number(n) || 0
  }
  gipc.handle('unread:get', () => ({ ...counts }))
  push()
  // Selected account gone or its service switched off: show the first account still in the sidebar, or none.
  const reconcile = () => {
    if (enabled().some((a) => a.id === selectedId)) return
    if (attached) detach(win, attached)
    attached = undefined
    attachedId = undefined
    const next = enabled()[0]
    selectedId = next?.id
    if (!next) return
    saveSelected(dir, next.id)
    show(win, next, pushSleep)
  }
  gipc.handle('services:set', (_e: unknown, serviceId: string, on: boolean) => {
    if (typeof serviceId !== 'string') return snapshot()
    disabled = new Set(setServiceEnabled(dir, serviceId, !!on))
    reconcile()
    return snapshot()
  })
  // Drag reorder (D28): a bad id list is ignored and the current snapshot returned.
  gipc.handle('accounts:reorder', (_e: unknown, ids: unknown) => {
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string')) return snapshot()
    try {
      accounts = orderedAccounts(reorderAccounts(dir, ids))
    } catch (err) {
      console.error('reorder failed:', err)
    }
    push()
    return snapshot()
  })
  gipc.handle('accounts:policy', (_e: unknown, id: string, policy: string) => {
    if (!accounts.some((a) => a.id === id) || !IDLE_POLICIES.includes(policy)) return snapshot()
    accounts = orderedAccounts(setIdlePolicy(dir, id, policy))
    const held = owner.get(views.get(id)?.webContents.id ?? -1)
    if (held) held.idlePolicy = policy
    return snapshot()
  })
  const clearStorage = async (key: string) => {
    const ses = session.fromPartition(`persist:${key}`)
    await ses.clearStorageData().catch(() => {})
    await ses.clearCache().catch(() => {})
  }
  gipc.handle('accounts:logout', async (_e: unknown, id: string) => {
    const a = accounts.find((x) => x.id === id)
    if (!a) return snapshot()
    // A shared login logs out every account on it, so their popups go too.
    for (const x of onPartition(a, accounts)) popups.closeFor(x.id)
    await logOut(dir, id, {
      clearStorage,
      closeView: () => {},
      reloadView: () => {
        const preset = presetFor(a.serviceId)
        void views.get(id)?.webContents.loadURL(preset?.startUrl ?? a.custom?.url ?? 'about:blank')
      }
    })
    return snapshot()
  })
  gipc.handle('accounts:remove', async (_e: unknown, id: string) => {
    if (!accounts.some((a) => a.id === id)) return snapshot()
    popups.closeFor(id)
    try {
      await removeAccount(dir, id, {
        clearStorage,
        reloadView: () => {},
        closeView: () => {
          const v = views.get(id)
          if (!v) return
          if (attached === v) {
            detach(win, v)
            attached = undefined
            attachedId = undefined
          }
          owner.delete(v.webContents.id)
          views.delete(id)
          v.webContents.close()
        }
      })
    } catch (err) {
      console.error('remove account failed:', err)
    }
    accounts = orderedAccounts(loadAccounts(dir))
    delete counts[id]
    delete sleepState[id]
    blockState.forget(id)
    reconcile()
    push()
    pushSleep()
    return snapshot()
  })
  gipc.handle('accounts:zoom-reset', (_e: unknown, id: string) => {
    if (accounts.some((a) => a.id === id)) changeZoom(id, 0)
    return snapshot()
  })
  gipc.on('sidebar:set', (e: { sender: { id: number } }, c: unknown) => fromApp(e) && setSidebar(!!c))
  // Reload (top bar): an asleep account wakes through the normal show path, otherwise its view reloads.
  gipc.on('accounts:reload', (e: { sender: { id: number } }, id: string) => {
    const a = fromApp(e) && enabled().find((x) => x.id === id)
    if (!a) return
    if (hib.isAsleep(a.id)) show(win, a, pushSleep)
    else views.get(a.id)?.webContents.reload()
  })
  // Sleep now (D27): works on any account; minutes 0 marks it manual. The selected one is detached so the asleep panel shows.
  gipc.on('accounts:sleep', (e: { sender: { id: number } }, id: string) => {
    const a = fromApp(e) && enabled().find((x) => x.id === id)
    if (!a || hib.isAsleep(a.id)) return
    if (attachedId === a.id && attached) {
      detach(win, attached)
      attached = undefined
      attachedId = undefined
    }
    hib.sleep(a.id)
    sleepAccount(a, 0)
    pushSleep()
  })
  // Row menu (D41): native so it draws over the service view; the pick goes back to the sidebar.
  gipc.on('sidebar:menu', (e: { sender: { id: number } }, id: string) => {
    const a = fromApp(e) && enabled().find((x) => x.id === id)
    if (!a) return
    Menu.buildFromTemplate(
      rowMenuItems({ muted: !!a.muted, asleep: hib.isAsleep(a.id) }).map((i) => ({
        label: i.label,
        click: () => win.webContents.send('sidebar:menu-pick', { id: a.id, action: i.action })
      }))
    ).popup({ window: win })
  })
  // Links to another service (D40): none -> browser, one -> popup, several -> the renderer's chooser (one pending at a time).
  let pending: { id: number; url: string; ids: string[] } | undefined
  let choiceSeq = 0
  const offer = (url: string, c: Account[]) => {
    if (c.length === 1) return openPopup(c[0], url)
    pending = { id: ++choiceSeq, url, ids: c.map((a) => a.id) }
    showWindow()
    win.webContents.send('links:choose', {
      id: pending.id,
      url,
      candidates: c.map((a) => ({ id: a.id, label: a.label, colour: a.colour, serviceId: a.serviceId }))
    })
  }
  openOut = (url) => {
    const c = isUnlocked() ? candidatesFor(url, accounts, [...disabled]) : []
    if (!c.length) return void shell.openExternal(url)
    offer(url, c)
  }
  siblingsOf = (a) => siblingsFor(a, accounts, [...disabled])
  openIn = (url, c) => {
    if (isUnlocked() && c.length) offer(url, c)
  }
  gipc.on('links:chosen', (e: { sender: { id: number } }, id: unknown, choice: unknown) => {
    const p = pending
    if (!fromApp(e) || !p || id !== p.id) return
    pending = undefined
    if (choice === 'browser') void shell.openExternal(p.url)
    else if (typeof choice === 'string' && p.ids.includes(choice)) {
      const a = enabled().find((x) => x.id === choice)
      if (a) openPopup(a, p.url)
    }
  })
  gipc.on('ui:dialog', (_e: unknown, open: boolean) => setDialog(win, !!open))
  gipc.handle('accounts:mute', (_e: unknown, id: string, muted: boolean) => {
    if (!accounts.some((a) => a.id === id)) return snapshot()
    accounts = orderedAccounts(setMuted(dir, id, !!muted))
    // The notification path reads the Account captured when the view was built: keep it current.
    const held = owner.get(views.get(id)?.webContents.id ?? -1)
    if (held) held.muted = !!muted
    return snapshot()
  })
  gipc.handle('accounts:blur', (_e: unknown, id: string, on: boolean) => {
    if (!accounts.some((a) => a.id === id)) return snapshot()
    accounts = orderedAccounts(setBlurMedia(dir, id, !!on))
    const v = views.get(id)
    const held = owner.get(v?.webContents.id ?? -1)
    if (held) held.blurMedia = !!on
    if (v && !v.webContents.isDestroyed()) v.webContents.send('blur:set', !!on)
    return snapshot()
  })
  gipc.handle('accounts:add', async (_e: unknown, input: any) => {
    const v = validateNewAccount(input)
    if (!v.ok) return { error: v.error }
    const icon = v.value.custom ? await cacheFavicon(dir, v.value.custom.url, fetchSite) : undefined
    let account: Account
    try {
      account = addAccount(dir, input, icon)
    } catch (err) {
      return { error: (err as Error).message }
    }
    accounts = orderedAccounts(loadAccounts(dir))
    selectedId = account.id
    saveSelected(dir, account.id)
    show(win, account, pushSleep)
    return snapshot()
  })
  gipc.on('accounts:select', (_e: unknown, id: string) => {
    const a = enabled().find((x) => x.id === id)
    if (!a) return
    selectedId = id
    saveSelected(dir, id)
    show(win, a, pushSleep)
  })
  // Keyboard switching (D33): same path as a click (wakes an asleep account); the renderer follows through accounts:selected.
  // Not while locked or with a dialog/Settings open (dialogOpen covers both).
  switchKeyDown = (input) => {
    if (!isUnlocked() || dialogOpen) return false
    const id = switchTarget(input, sidebarOrder(enabled()).map((a) => a.id), selectedId)
    const a = id ? enabled().find((x) => x.id === id) : undefined
    if (!a) return false
    selectedId = a.id
    saveSelected(dir, a.id)
    show(win, a, pushSleep)
    win.webContents.send('accounts:selected', a.id)
    return true
  }
  const selectFromNotification = (a: Account) => {
    win.show()
    win.focus()
    if (!isUnlocked() || disabled.has(a.serviceId)) return // a click while locked only raises the window
    selectedId = a.id
    saveSelected(dir, a.id)
    show(win, a, pushSleep)
    win.webContents.send('accounts:selected', a.id)
  }
  ipcMain.removeAllListeners('notify:show')
  ipcMain.on('notify:show', (e, p) => {
    const a = owner.get(e.sender.id)
    if (a && p && typeof p === 'object') notify(win, a, p, () => selectFromNotification(a))
  })
  // Dev-only: GUISEDESK_FAKE_NOTIFY=<account id> fires one fake notification 4 s after load.
  const fake = accounts.find((a) => a.id === process.env.GUISEDESK_FAKE_NOTIFY)
  if (fake)
    win.webContents.once('did-finish-load', () =>
      setTimeout(() => notify(win, fake, { title: 'Alice', body: 'Lunch at 12?' }, () => selectFromNotification(fake)), 4000)
    )
  const first = accounts.find((a) => a.id === selectedId)
  if (first && !hib.isAsleep(first.id)) show(win, first, pushSleep)
  win.on('resize', () => attached?.setBounds(panelBounds(win)))

  const shot = process.env.GUISEDESK_SHOT
  if (shot) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const image = await win.webContents.capturePage()
          // Service views are separate surfaces: paste the selected one into the content panel, and save it raw next to it.
          if (attached && !dialogOpen && isUnlocked()) {
            const v = await attached.webContents.capturePage()
            writeFileSync(shot.replace(/\.png$/, '') + '-view.png', v.toPNG())
            const b = attached.getBounds()
            const sw = image.getSize()
            const k = sw.width / win.getContentSize()[0]
            // HiDPI: the window capture is k times the DIP size; bring the view capture to the same scale before pasting.
            const tw = Math.round(b.width * k)
            const th = Math.round(b.height * k)
            const scaled = v.getSize().width === tw ? v : v.resize({ width: tw, height: th, quality: 'best' })
            const vs = scaled.getSize()
            const c = overlay(
              { ...sw, data: image.toBitmap() },
              { ...vs, data: scaled.toBitmap() },
              Math.round(b.x * k),
              Math.round(b.y * k)
            )
            writeFileSync(shot, nativeImage.createFromBitmap(c.data, { width: c.width, height: c.height }).toPNG())
          } else writeFileSync(shot, image.toPNG())
        } finally {
          app.quit()
        }
      }, 3000)
    })
  }
  return win
}

app.whenReady().then(createWindow)
app.on('before-quit', () => {
  quitting = true
})
