// Local LLM 0.9.1
import {
  waitForEvenAppBridge,
  TextContainerProperty,
  TextContainerUpgrade,
  CreateStartUpPageContainer,
  RebuildPageContainer,
  ListContainerProperty,
  ListItemContainerProperty,
  MenuContainerProperty,
  MenuItemProperty,
  OsEventTypeList,
  utf8ByteLength,
} from '@evenrealities/even_hub_sdk'
import { cleanReply, formatReply, displayText, paginate, questionPages, listLabel } from './text'
import {
  serverBase, recentChats, pinnedChats, folderChats, fetchFolders, fetchChat, addToChat, generateUUID,
  type ChatServer, type ChatSource, type ChatFolder, type ChatMessage, type SavedChat,
} from './chats'

// --- Settings schema ----------------------------------------------------------
interface MenuOptionConfig {
  enabled:   boolean
  key:       string
  menuName?: string   // name in the glasses menu; blank = use the router key
  label:     string
  model:     string
  multiTurn: boolean
  saveChat:  boolean
}

interface AppConfig {
  chatEndpoint:        string
  chatsEndpoint:       string
  sttEndpoint:         string
  apiKey:              string
  routerModel:         string
  manualStop:          boolean
  silenceMultiplier:   number
  silenceDuration:     number
  minSpeechChunks:     number
  calibrationChunks:   number
  options:             MenuOptionConfig[]
}

const STORAGE_KEY = 'app_config_v2'

const DEFAULT_SILENCE_MULTIPLIER = 4.0
const DEFAULT_SILENCE_DURATION   = 20
const DEFAULT_MIN_SPEECH_CHUNKS  = 3
const DEFAULT_CALIBRATION_CHUNKS = 10
const MIN_CHUNKS                 = 10

// Layout - 576x288 canvas
const CONTENT_WIDTH   = 576
const CONTENT_HEIGHT  = 236
const CONTENT_PADDING = 6
const PILL_Y          = 242
const PILL_HEIGHT     = 44
const PAGE_BOX = {
  width:  CONTENT_WIDTH  - 2 * CONTENT_PADDING,
  height: CONTENT_HEIGHT - 2 * CONTENT_PADDING,   // 8 lines of text
}

// One swipe can arrive more than once; ignore repeats in the same direction.
const SWIPE_REPEAT_MS = 300

// Glasses menu (tap, then press and hold). Item IDs must be unique and
// non-zero: options use 1..5 in settings order, "Main menu" and "Chats" 100+.
const MENU_ID_MAIN        = 100
const MENU_ID_CHATS       = 101
const MENU_NAME_MAX_BYTES = 32

// Chats list. Five rows show at once, so only the newest five chats sit above
// the folders; the rest are under "Older chats".
const LIST_MAX_ROWS = 20    // the glasses' limit
const LIST_NEWEST   = 5
const LIST_WIDTH    = 540   // widest title that stays on one row
// -----------------------------------------------------------------------------

type Message  = { role: 'system' | 'user' | 'assistant'; content: string }
type AppState =
  | 'unconfigured'
  | 'menu_listening' | 'menu_processing'
  | 'query_listening' | 'query_processing'
  | 'response'
  | 'chats_loading' | 'chats_list' | 'chats_reading' | 'chats_error'
  | 'followup_listening' | 'followup_processing'

let cfg: AppConfig | null = null
let menuOptions: Record<string, MenuOptionConfig> = {}   // by router key (voice)
let glassesOptions: MenuOptionConfig[] = []               // in order (glasses menu)

let chatServer: ChatServer | null = null                  // where saved chats are read from

let state: AppState = 'unconfigured'
let activeOption: MenuOptionConfig | null = null
let conversationHistory: Message[] = []
let savedTurns = 0   // messages already saved, so one conversation isn't saved twice

// Goes up every time the app moves to a new step. Work that waits on the
// network remembers the number it started with and stops if it has changed,
// so a late reply can't overwrite an option the user has since picked.
let runId = 0

const pcmChunks: Uint8Array[] = []
let silentChunkCount  = 0
let speechChunkCount  = 0
let speechDetected    = false

let ambientRmsBaseline: number | null = null
let ambientRmsSumTemp   = 0
let ambientRmsCountTemp = 0

// Processing animation handle
let pillAnimationTimer: ReturnType<typeof setInterval> | null = null

// -- Bridge init ---------------------------------------------------------------

const bridge = await waitForEvenAppBridge()

// Two layouts share the screen: a page of text or a list, with the status pill
// below. Switching between them needs a rebuild.
let layout: 'text' | 'list' = 'text'

function pageContainers(content: string): TextContainerProperty[] {
  return [
    new TextContainerProperty({
      xPosition:     0,
      yPosition:     0,
      width:         CONTENT_WIDTH,
      height:        CONTENT_HEIGHT,
      borderWidth:   0,
      borderColor:   0,
      borderRadius:  0,
      paddingLength: CONTENT_PADDING,
      containerID:   1,
      containerName: 'content',
      content,
      isEventCapture: 1,
    }),
    pillContainer(''),
  ]
}

function pillContainer(content: string): TextContainerProperty {
  return new TextContainerProperty({
    xPosition:     8,
    yPosition:     PILL_Y,
    width:         560,
    height:        PILL_HEIGHT,
    borderWidth:   2,
    borderColor:   12,
    borderRadius:  10,
    paddingLength: 6,
    containerID:   2,
    containerName: 'hud',
    content,
    isEventCapture: 0,
  })
}

function listContainer(rows: string[]): ListContainerProperty {
  return new ListContainerProperty({
    xPosition:     0,
    yPosition:     0,
    width:         CONTENT_WIDTH,
    height:        CONTENT_HEIGHT,
    borderWidth:   0,
    borderColor:   0,
    borderRadius:  0,
    paddingLength: CONTENT_PADDING,
    containerID:   3,
    containerName: 'list',
    isEventCapture: 1,
    itemContainer: new ListItemContainerProperty({
      itemCount: rows.length,
      itemWidth: 0,
      isItemSelectBorderEn: 1,
      itemName:  rows,
    }),
  })
}

// Screen updates go out one at a time, in order, so fast gestures can't overlap.
let screenQueue: Promise<unknown> = Promise.resolve()
function onScreen<T>(update: () => Promise<T>): Promise<T> {
  const result = screenQueue.then(update)
  screenQueue = result.catch(err => console.log('[display] update failed:', err))
  return result
}

// Draws the page again with the current glasses menu. The menu is replaced as a
// whole, so every rebuild has to include it.
async function rebuildPage(content: string): Promise<boolean> {
  const before = layout
  layout = 'text'
  const ok = await onScreen(() => bridge.rebuildPageContainer(
    new RebuildPageContainer({
      containerTotalNum: 2,
      textObject: pageContainers(content),
      menuObject: buildGlassesMenu(),
    }),
  ))
  if (!ok) layout = before
  reportMenu(ok ? 'accepted' : 'rejected')
  return ok
}

async function rebuildList(rows: string[], pill: string): Promise<boolean> {
  const before = layout
  layout = 'list'
  const ok = await onScreen(() => bridge.rebuildPageContainer(
    new RebuildPageContainer({
      containerTotalNum: 2,
      listObject: [listContainer(rows)],
      textObject: [pillContainer(pill)],
      menuObject: buildGlassesMenu(),
    }),
  ))
  if (!ok) {
    layout = before
    console.log(`[display] list rejected, ${rows.length} rows`)
  }
  return ok
}

// Shown on the phone, because the glasses give no sign when a menu is missing.
let createResult = -1
function reportMenu(rebuild: string): void {
  const n = glassesOptions.length
  const text = n === 0
    ? 'Glasses menu: no enabled options'
    : `Glasses menu: ${n} option${n === 1 ? '' : 's'} sent, ${rebuild} (create ${createResult})`
  console.log(`[menu] ${text}`)
  ;(window as any).__showMenuStatus?.(text)
}

// Settings load first, because the menu is declared together with the page.
const existingCfg = await loadConfig()
if (existingCfg) applyOptions(existingCfg)

createResult = await bridge.createStartUpPageContainer(
  new CreateStartUpPageContainer({
    containerTotalNum: 2,
    textObject: pageContainers('Loading...'),
    menuObject: buildGlassesMenu(),
  }),
)
// Creating fails if the glasses still hold a page from an earlier launch. That
// old page keeps working, but without our menu, so always rebuild once.
await rebuildPage('Loading...')

// -- Helpers ------------------------------------------------------------------

function rms(chunk: Uint8Array): number {
  const samples = new Int16Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 2)
  let sum = 0
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
  return Math.sqrt(sum / samples.length)
}

function buildWav(chunks: Uint8Array[]): Blob {
  const pcm = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) { pcm.set(chunk, offset); offset += chunk.byteLength }
  const dataSize      = pcm.byteLength
  const sampleRate    = 16000
  const numChannels   = 1
  const bitsPerSample = 16
  const byteRate      = sampleRate * numChannels * bitsPerSample / 8
  const blockAlign    = numChannels * bitsPerSample / 8
  const header        = new ArrayBuffer(44)
  const view          = new DataView(header)
  const write = (o: number, s: string) =>
    [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)))
  write(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); write(8, 'WAVE')
  write(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true)
  view.setUint16(22, numChannels, true); view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true); view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true); write(36, 'data'); view.setUint32(40, dataSize, true)
  return new Blob([header, pcm], { type: 'audio/wav' })
}

function writeText(containerID: number, containerName: string, content: string): Promise<void> {
  return onScreen(async () => {
    const ok = await bridge.textContainerUpgrade(
      new TextContainerUpgrade({ containerID, containerName, content }),
    )
    if (!ok) console.log(`[display] ${containerName} update rejected, ${content.length} characters`)
  })
}

// Shows one ready-made page of text, replacing the list if one is on screen.
async function writePage(page: string): Promise<void> {
  if (layout === 'list') await rebuildPage(page)
  else await writeText(1, 'content', page)
}

function setContent(text: string): Promise<void> {
  return writePage(paginate(displayText(text), PAGE_BOX)[0] ?? ' ')
}

function setHud(text: string): Promise<void> {
  return writeText(2, 'hud', text)
}

// -- Pages (replies and saved chats) ------------------------------------------

let pages: string[] = []
let currentPage   = 0
let lastSwipeTime = 0
let lastSwipeStep = 0

function responseHud(): string {
  const counter = pages.length > 1 ? `${currentPage + 1}/${pages.length}   ` : ''
  if (state === 'chats_reading') {
    return followUpProblem
      ? `${counter}${followUpProblem.pill}   ● Try again   ●● Back`
      : `${counter}● Follow up   ●━ Menu   ●● Back`
  }
  const tap     = activeOption?.multiTurn ? 'Follow up' : 'Start over'
  return `${counter}● ${tap}   ●━ Menu   ●● Exit`
}

async function showReply(reply: string): Promise<void> {
  pages = paginate(displayText(formatReply(reply)), PAGE_BOX)
  if (pages.length === 0) pages = ['No readable response.']
  currentPage = 0
  await showPage()
}

async function showPage(): Promise<void> {
  await Promise.all([writePage(pages[currentPage]), setHud(responseHud())])
}

// step: 1 = next page, -1 = previous page
async function turnPage(step: number): Promise<void> {
  const now    = Date.now()
  const repeat = step === lastSwipeStep && now - lastSwipeTime < SWIPE_REPEAT_MS
  if (repeat) return
  lastSwipeTime = now
  lastSwipeStep = step

  const target = currentPage + step
  if (target < 0 || target >= pages.length) return
  currentPage = target
  await showPage()
}

// Gestures in the pill: ● tap, ●● double-tap, ●━ tap then hold.
function listeningHud(): string {
  return cfg?.manualStop
    ? '■ Listening   ● Stop   ●━ Menu'
    : '■ Listening   ●━ Menu'
}

// Item 3: Processing animation. Fixed-width frames keep "Processing"
// anchored while only the trailing markers change — no horizontal jitter.
const PILL_FRAMES = ['▶  ', '▶▶ ', '▶▶▶']
function startPillAnimation(label = 'Processing'): void {
  stopPillAnimation()
  let i = 0
  // Show first frame immediately, then cycle
  void setHud(`${label} ${PILL_FRAMES[0]}`)
  pillAnimationTimer = setInterval(() => {
    i = (i + 1) % PILL_FRAMES.length
    void setHud(`${label} ${PILL_FRAMES[i]}`)
  }, 400)
}
function stopPillAnimation(): void {
  if (pillAnimationTimer !== null) {
    clearInterval(pillAnimationTimer)
    pillAnimationTimer = null
  }
}

// Item 2: Friendly error mapping. Raw error still goes to console;
// the user sees something actionable.
function friendlyError(err: unknown): { content: string; pill: string } {
  const msg = err instanceof Error ? err.message : String(err)
  console.log('[error]', msg)

  if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
    return {
      content: "Can't reach your server.\nCheck it's running and\non your network.",
      pill: '× No connection',
    }
  }
  if (/\b401\b/.test(msg)) {
    return {
      content: 'Authentication failed.\nCheck your API key\nin settings.',
      pill: '× Auth failed',
    }
  }
  if (/\b403\b/.test(msg)) {
    return {
      content: 'Access denied.\nCheck your API key\nand permissions.',
      pill: '× Access denied',
    }
  }
  if (/\b404\b/.test(msg)) {
    return {
      content: 'Endpoint not found.\nCheck your endpoint URLs\nin settings.',
      pill: '× Not found',
    }
  }
  if (/STT 5\d\d/.test(msg)) {
    return {
      content: "Couldn't process audio.\nPlease try again.",
      pill: '× Audio error',
    }
  }
  if (/\b5\d\d\b/.test(msg)) {
    return {
      content: "The model didn't respond.\nIt may be loading —\ntry again.",
      pill: '× No response',
    }
  }
  if (/Parse error/i.test(msg)) {
    return {
      content: 'Got an unexpected response.\nCheck your model is\nconfigured correctly.',
      pill: '× Bad response',
    }
  }
  return {
    content: `Something went wrong.\n${msg.slice(0, 80)}`,
    pill: '× Error',
  }
}

function resetAudio(): void {
  pcmChunks.length    = 0
  silentChunkCount    = 0
  speechChunkCount    = 0
  speechDetected      = false
  ambientRmsSumTemp   = 0
  ambientRmsCountTemp = 0
}

function resetSession(): void {
  resetAudio()
  ambientRmsBaseline = null
}

function applyOptions(config: AppConfig): void {
  const enabled  = (config.options ?? []).filter(o => o.enabled)
  glassesOptions = enabled.filter(o => o.model)
  menuOptions    = {}
  const base     = serverBase(config.chatsEndpoint, config.chatEndpoint)
  chatServer     = base ? { base, apiKey: config.apiKey } : null
  for (const opt of enabled) {
    if (opt.key) menuOptions[opt.key.toUpperCase()] = opt
  }
}

// -- Glasses menu -------------------------------------------------------------

// The user's menu name, or the router key if they left it blank.
function menuItemName(opt: MenuOptionConfig): string {
  let name = displayText(opt.menuName ?? '').trim() || opt.key || opt.model
  while (utf8ByteLength(name) > MENU_NAME_MAX_BYTES) name = name.slice(0, -1)
  return name.trim()
}

function buildGlassesMenu(): MenuContainerProperty | undefined {
  if (glassesOptions.length === 0) return undefined
  return new MenuContainerProperty({
    menuItems: [
      ...glassesOptions.map((opt, i) =>
        new MenuItemProperty({ itemID: i + 1, itemName: menuItemName(opt) })),
      ...(chatServer ? [new MenuItemProperty({ itemID: MENU_ID_CHATS, itemName: 'Chats' })] : []),
      new MenuItemProperty({ itemID: MENU_ID_MAIN, itemName: 'Main menu' }),
    ],
  })
}

async function onGlassesMenuItem(itemID: number): Promise<void> {
  console.log(`[menu] glasses menu item ${itemID}`)
  if (itemID === MENU_ID_MAIN) {
    saveConversation()
    await startMenuListening()
    return
  }
  if (itemID === MENU_ID_CHATS) {
    saveConversation()
    await startChats()
    return
  }
  const option = glassesOptions[itemID - 1]
  if (!option) return
  // Picking an option always starts a fresh conversation, from any screen.
  saveConversation()
  activeOption = option
  conversationHistory = []
  savedTurns = 0
  await startQueryListening()
}

// -- Settings persistence -----------------------------------------------------

async function loadConfig(): Promise<AppConfig | null> {
  try {
    const raw = await bridge.getLocalStorage(STORAGE_KEY)
    if (!raw) return null
    return JSON.parse(raw) as AppConfig
  } catch {
    return null
  }
}

async function persistConfig(newCfg: AppConfig): Promise<void> {
  await bridge.setLocalStorage(STORAGE_KEY, JSON.stringify(newCfg))
}

// -- App bootstrap ------------------------------------------------------------

async function startApp(config: AppConfig): Promise<void> {
  cfg = config
  applyOptions(cfg)
  if (Object.keys(menuOptions).length === 0 && glassesOptions.length === 0) {
    runId++
    state = 'unconfigured'
    await setContent('No options enabled.\nConfigure in the\nEven Hub app.')
    await setHud('')
    return
  }
  ;(window as any).__showRunning?.()
  await startMenuListening()
}

;(window as any).__saveSettings = async (newCfg: AppConfig): Promise<void> => {
  await persistConfig(newCfg)
  runId++   // drop anything still in progress under the old settings
  if (isListening()) await bridge.audioControl(false)
  stopPillAnimation()
  saveConversation()
  applyOptions(newCfg)
  // Rebuild the page so the glasses menu matches the new settings.
  await rebuildPage('Local LLM')
  await startApp(newCfg)
}

// Item 1: Connection test. Runs against the SAVED config (cfg), routed
// through the same logic the glasses experience uses. Called from the
// settings page after the user saves. Returns a human-readable result.
;(window as any).__testConnection = async (): Promise<string> => {
  if (!cfg) {
    return '✗ No saved settings. Tap Save & Start first.'
  }

  const results: string[] = []

  // Check 1: Chat endpoint + API key + router model
  try {
    const res = await fetch(cfg.chatEndpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.routerModel,
        messages: [{ role: 'user', content: 'test' }],
      }),
    })
    if (res.ok) {
      results.push('✓ Chat endpoint OK')
    } else if (res.status === 401 || res.status === 403) {
      results.push(`✗ Chat: auth failed (${res.status}) — check API key`)
    } else if (res.status === 404) {
      results.push('✗ Chat: endpoint not found (404) — check URL')
    } else {
      results.push(`✗ Chat: error ${res.status}`)
    }
  } catch (e) {
    results.push(`✗ Chat: can't reach server — ${e instanceof Error ? e.message : 'network error'}`)
  }

  // Check 2: STT endpoint. An empty POST returning 400 (no file) means
  // auth and routing worked — that's a PASS. A 401/403 is a real failure.
  try {
    const res = await fetch(cfg.sttEndpoint, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${cfg.apiKey}` },
      body: new FormData(),
    })
    if (res.status === 401 || res.status === 403) {
      results.push(`✗ STT: auth failed (${res.status}) — check API key / endpoint`)
    } else if (res.status === 404) {
      results.push('✗ STT: endpoint not found (404) — check URL')
    } else {
      // 400 (no file), 422, or 200 all mean auth + routing succeeded
      results.push('✓ STT endpoint OK')
    }
  } catch (e) {
    results.push(`✗ STT: can't reach server — ${e instanceof Error ? e.message : 'network error'}`)
  }

  return results.join('\n')
}

if (existingCfg) {
  ;(window as any).__populateForm?.(existingCfg)
  await startApp(existingCfg)
} else {
  ;(window as any).__showSettings?.()
  await setContent('Open the Even Hub app\nto configure settings.')
  await setHud('')
}

// -- Glasses experience -------------------------------------------------------

function isListening(): boolean {
  return state === 'menu_listening' || state === 'query_listening' || state === 'followup_listening'
}

async function startMenuListening(): Promise<void> {
  const run = ++runId
  stopPillAnimation()
  resetSession()
  activeOption = null
  conversationHistory = []
  savedTurns = 0
  state = 'menu_listening'
  await setContent('Local LLM')
  if (run !== runId) return
  await setHud(listeningHud())
  if (run !== runId) return
  await bridge.audioControl(true)
}

async function startQueryListening(): Promise<void> {
  const run = ++runId
  stopPillAnimation()
  resetAudio()
  state = 'query_listening'
  await setContent(activeOption!.label || menuItemName(activeOption!))
  if (run !== runId) return
  await setHud(listeningHud())
  if (run !== runId) return
  await bridge.audioControl(true)
}

async function transcribeAudio(wav: Blob): Promise<string> {
  const form = new FormData()
  form.append('file', wav, 'recording.wav')
  form.append('model', 'whisper-1')
  const attempt = async () => fetch(cfg!.sttEndpoint, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${cfg!.apiKey}` },
    body: form,
  })
  let res = await attempt()
  if (res.status === 500) {
    await new Promise(r => setTimeout(r, 1000))
    res = await attempt()
  }
  if (!res.ok) throw new Error(`STT ${res.status} ${res.statusText}`)
  const json = await res.json()
  return json.text ?? ''
}

async function chatCompletion(history: Message[], model: string, extra: object = {}): Promise<string> {
  const res = await fetch(cfg!.chatEndpoint, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${cfg!.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model, messages: history, ...extra }),
  })
  if (!res.ok) {
    const noModel = /model not found/i.test(await res.text().catch(() => ''))
    throw new Error(`Chat ${res.status} ${res.statusText}${noModel ? ' (model not found)' : ''}`)
  }
  const text = await res.text()
  console.log(`[chat] raw response length: ${text.length}`)

  // Streaming (SSE) response
  if (text.trimStart().startsWith('data:')) {
    let answer = ''
    let thinking = ''
    for (const line of text.split('\n').map(l => l.trim())) {
      // Accept "data:" with or without a space; skip the [DONE] marker
      if (!line.startsWith('data:') || line.includes('[DONE]')) continue
      try {
        const choice = JSON.parse(line.replace(/^data:\s*/, '')).choices?.[0]
        answer   += choice?.delta?.content ?? choice?.message?.content ?? ''
        thinking += choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? ''
      } catch { /* skip malformed lines */ }
    }
    // Reasoning is only shown if the model sent nothing else
    const parsed = answer.trim() ? answer : thinking
    console.log(`[chat] parsed streamed reply length: ${parsed.length}`)
    return parsed
  }

  // Non-streaming JSON response
  try {
    const json = JSON.parse(text)
    const choice = json.choices?.[0]
    const content = choice?.message?.content
                 || choice?.message?.reasoning_content
                 || ''
    console.log(`[chat] parsed non-stream reply length: ${content.length}`)
    return content
  } catch {
    throw new Error('Parse error')
  }
}

async function saveChat(history: Message[], model: string): Promise<void> {
  const timestamp = Math.floor(Date.now() / 1000)
  const ids = history.map(() => generateUUID())
  const messages: Record<string, object> = {}
  history.forEach((msg, i) => {
    messages[ids[i]] = {
      id:          ids[i],
      role:        msg.role,
      content:     msg.content,
      timestamp:   timestamp + i,
      parentId:    i === 0 ? null : ids[i - 1],
      childrenIds: i < history.length - 1 ? [ids[i + 1]] : [],
      ...(msg.role === 'assistant'
        ? { model, modelIdx: 0, done: true }
        : { models: [model] }),
    }
  })
  const res = await fetch(cfg!.chatsEndpoint, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${cfg!.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      chat: {
        title:   history[0]?.content.slice(0, 60) ?? 'G2 Chat',
        models:  [model],
        history: { currentId: ids[ids.length - 1], messages },
        messages: history,
      },
    }),
  })
  if (!res.ok) throw new Error(`Save ${res.status} ${res.statusText}`)
  console.log('chat saved, turns:', history.length / 2)
}

// Saves the current conversation in the background if its option asks for it.
// A failed save is logged and never blocks the glasses.
function saveConversation(): void {
  if (!activeOption?.saveChat) return
  // Only complete question + answer pairs
  const complete = conversationHistory.slice(0, conversationHistory.length - conversationHistory.length % 2)
  if (complete.length === 0 || complete.length === savedTurns) return
  savedTurns = complete.length
  saveChat(complete, activeOption.model)
    .catch(err => console.log('[save] failed:', err))
}

async function processMenuAudio(): Promise<void> {
  const run = runId
  state = 'menu_processing'
  startPillAnimation()
  await bridge.audioControl(false)
  if (run !== runId) return
  try {
    if (pcmChunks.length < MIN_CHUNKS) { await startMenuListening(); return }
    const wav        = buildWav(pcmChunks)
    const transcript = await transcribeAudio(wav)
    if (run !== runId) return
    console.log(`[menu] transcript: "${transcript}"`)
    if (!transcript.trim()) { await startMenuListening(); return }
    const routerReply = await chatCompletion(
      [{ role: 'user', content: transcript }], cfg!.routerModel,
    )
    if (run !== runId) return
    const key    = cleanReply(routerReply).toUpperCase()
    console.log(`[menu] router key: "${key}"`)
    const option = menuOptions[key]
    if (!option) {
      stopPillAnimation()
      await setContent('Not recognised.\nPlease try again.')
      await setHud('')
      await new Promise(r => setTimeout(r, 2000))
      if (run !== runId) return
      await startMenuListening()
      return
    }
    activeOption = option
    conversationHistory = []
    savedTurns = 0
    await startQueryListening()
  } catch (err) {
    if (run !== runId) return
    stopPillAnimation()
    const fe = friendlyError(err)
    await setContent(fe.content)
    await setHud(fe.pill)
    await new Promise(r => setTimeout(r, 2500))
    if (run !== runId) return
    await startMenuListening()
  }
}

async function processQueryAudio(): Promise<void> {
  const run = runId
  state = 'query_processing'
  startPillAnimation()
  await bridge.audioControl(false)
  if (run !== runId) return
  try {
    if (pcmChunks.length < MIN_CHUNKS) { await startQueryListening(); return }
    const wav        = buildWav(pcmChunks)
    const transcript = await transcribeAudio(wav)
    if (run !== runId) return
    console.log(`[query] transcript: "${transcript}"`)
    if (!transcript.trim()) { await startQueryListening(); return }

    conversationHistory.push({ role: 'user', content: transcript })
    const reply = cleanReply(await chatCompletion(conversationHistory, activeOption!.model))
    if (run !== runId) return

    // Never leave the old text on screen when a reply comes back empty
    const safeReply = reply ||
      'No readable response.\nThe model may have returned\nan empty or unsupported reply.\nTap to try again.'

    conversationHistory.push({ role: 'assistant', content: safeReply })

    stopPillAnimation()
    state = 'response'

    await showReply(safeReply)
    if (!activeOption!.multiTurn && reply) saveConversation()
  } catch (err) {
    if (run !== runId) return
    stopPillAnimation()
    state = 'response'
    // Drop the unanswered question so a follow-up doesn't send it again
    if (conversationHistory.at(-1)?.role === 'user') conversationHistory.pop()
    const fe = friendlyError(err)
    pages = []
    await setContent(fe.content + '\n\n(Tap to try again)')
    await setHud(fe.pill)
  }
}

// -- Saved chats --------------------------------------------------------------
// chatViews holds the lists the user came through, newest last, so going back
// never needs the network.

interface ListRow { label: string; open?: () => Promise<void> }

let chatViews: ListRow[][] = []
let chatFolders: ChatFolder[] = []
let retryChats: (() => Promise<void>) | null = null
let openedChat: SavedChat | null = null

// Set when a follow-up couldn't be answered or saved. It shows in the pill, so
// the page stays readable, until the user tries again or double-taps.
interface FollowUpProblem { pill: string; retry: () => Promise<void> }
let followUpProblem: FollowUpProblem | null = null

const LIST_HUD        = '● Open   ●━ Menu   ●● Back'
const CHATS_ERROR_HUD = '● Try again   ●━ Menu   ●● Back'

async function startChats(): Promise<void> {
  const wasListening = isListening()
  const run = ++runId
  stopPillAnimation()
  resetSession()
  activeOption = null
  conversationHistory = []
  savedTurns  = 0
  chatViews   = []
  chatFolders = []
  followUpProblem = null
  state = 'chats_loading'
  if (wasListening) await bridge.audioControl(false)
  if (run !== runId) return
  await setContent('Chats')
  if (run !== runId) return
  await openList(async () => {
    const server = chatServer!
    const recent = recentChats(server)
    const pinned = pinnedChats(server)
    // Folders can be switched off in open-webui, or off limits to an API key.
    // Carry on without them then, but report any other failure as usual.
    const optional = (err: unknown) => {
      if (!/\b40[134]\b/.test(String(err))) throw err
      console.log('[chats] skipped:', String(err))
    }
    const [, , folders] = await Promise.all([
      recent.load(LIST_NEWEST + 1),
      pinned.load(1).catch(optional),
      fetchFolders(server).catch(optional),
    ])
    chatFolders = folders ?? []
    return listRows(recent, null, pinned)
  })
}

// Loads a list and shows it. While it loads, whatever is on screen stays there.
async function openList(load: () => Promise<ListRow[]>): Promise<void> {
  await loadChats(() => openList(load), async isCurrent => {
    const rows = await load()
    if (!isCurrent()) return
    chatViews.push(rows)
    await showList()
  })
}

async function openChat(id: string): Promise<void> {
  await loadChats(() => openChat(id), async isCurrent => {
    const chat = await fetchChat(chatServer!, id)
    if (!isCurrent()) return
    await showChat(chat)
  })
}

// Runs one loading step, with the pill animation and the error screen.
async function loadChats(
  retry: () => Promise<void>,
  work: (isCurrent: () => boolean) => Promise<void>,
): Promise<void> {
  const run = ++runId
  state = 'chats_loading'
  startPillAnimation('Loading')
  try {
    await work(() => run === runId)
  } catch (err) {
    if (run !== runId) return
    stopPillAnimation()
    state = 'chats_error'
    retryChats = retry
    await setContent(chatsError(err))
    if (run !== runId) return
    await setHud(CHATS_ERROR_HUD)
  }
}

function chatsError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (/\b401\b/.test(msg) && chatViews.length > 0) {
    // The list loaded with the same key, so it's this one chat that is missing
    console.log('[error]', msg)
    return "Couldn't open this chat.\nIt may have been deleted."
  }
  if (/\b404\b|parse error/i.test(msg)) {
    console.log('[error]', msg)
    return "Couldn't read your chats.\nCheck the Chats Endpoint\nin settings."
  }
  if (/\b5\d\d\b/.test(msg)) {
    console.log('[error]', msg)
    return 'open-webui had a problem.\nPlease try again.'
  }
  return friendlyError(err).content
}

// Newest chats first, then pinned chats and folders, then Back.
async function listRows(
  source: ChatSource, folderId: string | null, pinned?: ChatSource,
): Promise<ListRow[]> {
  const folders = chatFolders.filter(f => f.parentId === folderId)
  const below: ListRow[] = []
  if (pinned && pinned.chats.length > 0) {
    below.push({ label: 'Pinned', open: () => openChatRows(pinned, 0) })
  }
  const room = LIST_MAX_ROWS - LIST_NEWEST - 2 - below.length   // 2: Older chats, Back
  below.push(...folderRows(folders, room))

  // With nothing below the chats, there is no reason to stop at the newest few
  const rows = [
    ...await chatRows(source, 0, below.length > 0 ? LIST_NEWEST : LIST_MAX_ROWS - 2),
    ...below,
  ]
  if (rows.length === 0) rows.push({ label: 'No chats here' })
  return [...rows, backRow()]
}

async function chatRows(source: ChatSource, from: number, count: number): Promise<ListRow[]> {
  await source.load(from + count + 1)
  const rows: ListRow[] = source.chats.slice(from, from + count).map(chat => ({
    label: listLabel(chat.title, LIST_WIDTH) || 'Untitled chat',
    open:  () => openChat(chat.id),
  }))
  if (source.chats.length > from + count) {
    rows.push({ label: 'Older chats', open: () => openChatRows(source, from + count) })
  }
  return rows
}

function openChatRows(source: ChatSource, from: number): Promise<void> {
  return openList(async () => [...await chatRows(source, from, LIST_MAX_ROWS - 2), backRow()])
}

function folderRows(folders: ChatFolder[], room: number): ListRow[] {
  const shown = folders.length <= room ? folders : folders.slice(0, room - 1)
  const rows: ListRow[] = shown.map(folder => ({
    label: listLabel(`Folder: ${folder.name}`, LIST_WIDTH),
    open:  () => openFolder(folder.id),
  }))
  if (shown.length < folders.length) {
    const rest = folders.slice(shown.length)
    rows.push({
      label: 'More folders',
      open:  () => openList(async () => [...folderRows(rest, LIST_MAX_ROWS - 1), backRow()]),
    })
  }
  return rows
}

function openFolder(id: string): Promise<void> {
  return openList(() => listRows(folderChats(chatServer!, id), id))
}

const backRow = (): ListRow => ({ label: 'Back', open: chatsBack })

async function showList(): Promise<void> {
  stopPillAnimation()
  state = 'chats_list'
  const run = runId
  const ok  = await rebuildList(chatViews.at(-1)!.map(row => row.label), LIST_HUD)
  if (ok || run !== runId) return
  state = 'chats_error'
  retryChats = showList
  await setContent("Couldn't show this list.")
  await setHud(CHATS_ERROR_HUD)
}

async function onListTap(index: number): Promise<void> {
  if (state !== 'chats_list') return
  await chatViews.at(-1)?.[index]?.open?.()
}

// Up one level: chat to list, folder to the list above it, top list to the main menu.
// During a follow-up it cancels that and stays on the same page.
async function chatsBack(): Promise<void> {
  runId++
  stopPillAnimation()
  if (state === 'followup_listening' || state === 'followup_processing' || followUpProblem) {
    const wasListening = isListening()
    followUpProblem = null
    state = 'chats_reading'
    await setHud(responseHud())
    if (wasListening) await bridge.audioControl(false)
    return
  }
  if (state === 'chats_list') chatViews.pop()
  if (chatViews.length === 0) {
    await startMenuListening()
  } else if (state === 'chats_loading' && layout === 'list') {
    state = 'chats_list'   // the list is still on screen
    await setHud(LIST_HUD)
  } else {
    await showList()
  }
}

// Page numbers count through the whole chat. It opens on the latest reply, so
// "80/85" shows there is more above.
async function showChat(chat: SavedChat, problem: FollowUpProblem | null = null): Promise<void> {
  stopPillAnimation()
  openedChat      = chat
  followUpProblem = problem
  pages           = []
  currentPage     = 0
  for (const message of chat.messages) {
    if (message.role === 'assistant' || message === chat.messages.at(-1)) currentPage = pages.length
    pages.push(...messagePages(message))
  }
  if (pages.length === 0) pages = ['This chat is empty.']
  currentPage = Math.min(currentPage, pages.length - 1)
  state = 'chats_reading'
  await showPage()
}

function messagePages(message: ChatMessage): string[] {
  const text = displayText(message.role === 'user' ? message.text : formatReply(message.text))
  const shown = text.trim() ? text : '[Nothing the glasses can show]'   // e.g. only emoji
  return message.role === 'user' ? questionPages(shown, PAGE_BOX) : paginate(shown, PAGE_BOX)
}

function inChats(): boolean {
  return state.startsWith('chats_') || state.startsWith('followup_')
}

// -- Follow-ups in a saved chat -----------------------------------------------
// Can start from any page. The page stays on screen until the reply is ready.

async function startFollowUp(): Promise<void> {
  const run = ++runId
  stopPillAnimation()
  resetAudio()
  followUpProblem = null
  state = 'followup_listening'
  await setHud(listeningHud())
  if (run !== runId) return
  await bridge.audioControl(true)
}

async function processFollowUpAudio(): Promise<void> {
  const run = runId
  state = 'followup_processing'
  startPillAnimation()
  await bridge.audioControl(false)
  if (run !== runId) return
  if (pcmChunks.length < MIN_CHUNKS) { await startFollowUp(); return }
  await transcribeFollowUp(buildWav(pcmChunks))
}

async function transcribeFollowUp(wav: Blob): Promise<void> {
  await followUpStep(() => transcribeFollowUp(wav), async isCurrent => {
    const question = (await transcribeAudio(wav)).trim()
    if (!isCurrent()) return
    console.log(`[followup] transcript: "${question}"`)
    if (question) await askFollowUp(question)
    else await startFollowUp()
  })
}

async function askFollowUp(question: string): Promise<void> {
  await followUpStep(() => askFollowUp(question), async isCurrent => {
    // Read the chat again, in case it has moved on in the browser
    const server = chatServer!
    const chat   = await fetchChat(server, openedChat!.id)
    if (!isCurrent()) return
    if (!chat.model) throw new Error('No model (model not found)')

    const answer = cleanReply(await chatCompletion(
      followUpMessages(chat, question),
      chat.model,
      chat.folderId ? { folder_id: chat.folderId } : {},   // applies the folder's instructions
    ))
    if (!isCurrent()) return
    if (!answer) throw new Error('Empty reply')

    const asked   = { id: generateUUID(), text: question }
    const replied = { id: generateUUID(), text: answer }
    const updated: SavedChat = {
      ...chat,
      lastId: replied.id,
      messages: [
        ...chat.messages,
        { role: 'user',      text: question, forModel: question },
        { role: 'assistant', text: answer,   forModel: answer },
      ],
    }
    await saveFollowUp(updated, () => addToChat(server, chat, asked, replied, chat.model!))
  })
}

// Saves first, so a reply on screen without a warning is always in the chat.
async function saveFollowUp(updated: SavedChat, save: () => Promise<void>): Promise<void> {
  const run = runId
  try {
    await save()
    console.log('[followup] saved')
    if (run === runId) await showChat(updated)
  } catch (err) {
    console.log('[followup] save failed:', String(err))
    if (run !== runId) return
    // The reply is still worth reading
    await showChat(updated, { pill: '× Not saved', retry: () => retrySave(save) })
  }
}

async function retrySave(save: () => Promise<void>): Promise<void> {
  const run = ++runId
  state = 'followup_processing'
  startPillAnimation('Saving')
  let saved = true
  await save().catch(err => {
    saved = false
    console.log('[followup] save failed:', String(err))
  })
  if (run !== runId) return
  stopPillAnimation()
  if (saved) followUpProblem = null
  state = 'chats_reading'
  await setHud(responseHud())
}

// Runs one step of a follow-up. If it fails, the user is back on the same page
// with the reason in the pill, and can try again without repeating themselves.
async function followUpStep(
  retry: () => Promise<void>,
  work: (isCurrent: () => boolean) => Promise<void>,
): Promise<void> {
  const run = ++runId
  state = 'followup_processing'
  startPillAnimation()
  try {
    await work(() => run === runId)
  } catch (err) {
    if (run !== runId) return
    stopPillAnimation()
    state = 'chats_reading'
    followUpProblem = { pill: followUpError(err), retry }
    await setHud(responseHud())
  }
}

function followUpError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (/model not found/i.test(msg))     { console.log('[error]', msg); return '× Model not found' }
  if (/\bChats 40[14]\b/.test(msg))     { console.log('[error]', msg); return '× Chat not found' }
  if (/empty reply/i.test(msg))         { console.log('[error]', msg); return '× Empty reply' }
  return friendlyError(err).pill
}

// The chat so far, plus the new question. Some models refuse two messages in a
// row from the same side, which happens after a failed reply, so those are joined.
function followUpMessages(chat: SavedChat, question: string): Message[] {
  const messages: Message[] = []
  for (const { role, forModel } of [...chat.messages, { role: 'user' as const, forModel: question }]) {
    if (!forModel) continue
    const last = messages.at(-1)
    if (last?.role === role) last.content += '\n\n' + forModel
    else messages.push({ role, content: forModel })
  }
  if (chat.instructions) messages.unshift({ role: 'system', content: chat.instructions })
  return messages
}

// -- Audio --------------------------------------------------------------------

async function onAudio(audioPcm: Uint8Array): Promise<void> {
  if (!isListening()) return
  const chunk    = new Uint8Array(audioPcm)
  const chunkRms = rms(chunk)
  pcmChunks.push(chunk)

  if (cfg?.manualStop) return

  if (ambientRmsBaseline === null) {
    ambientRmsSumTemp += chunkRms
    ambientRmsCountTemp++
    if (ambientRmsCountTemp >= (cfg?.calibrationChunks ?? DEFAULT_CALIBRATION_CHUNKS)) {
      ambientRmsBaseline = ambientRmsSumTemp / ambientRmsCountTemp
      console.log(`[audio] baseline: ${ambientRmsBaseline.toFixed(0)}`)
    }
    return
  }

  const dynamicThreshold = ambientRmsBaseline * (cfg?.silenceMultiplier ?? DEFAULT_SILENCE_MULTIPLIER)

  if (chunkRms > dynamicThreshold) {
    speechChunkCount++
    silentChunkCount = 0
    if (!speechDetected && speechChunkCount >= (cfg?.minSpeechChunks ?? DEFAULT_MIN_SPEECH_CHUNKS)) {
      speechDetected = true
      console.log('[audio] speech confirmed')
    }
    return
  }

  speechChunkCount = 0
  if (!speechDetected) return
  silentChunkCount++
  if (silentChunkCount >= (cfg?.silenceDuration ?? DEFAULT_SILENCE_DURATION)) {
    console.log('[audio] end of speech detected')
    await finishRecording()
  }
}

async function finishRecording(): Promise<void> {
  if (state === 'menu_listening') await processMenuAudio()
  else if (state === 'query_listening') await processQueryAudio()
  else if (state === 'followup_listening') await processFollowUpAudio()
}

// -- Event routing -------------------------------------------------------------
// Each event carries exactly one of: menuItemClickEvent, audioEvent, listEvent,
// textEvent, sysEvent. A tap is type 0, which the host leaves out, so a tap looks like an
// envelope with no type. That default must only apply when the envelope is
// there: otherwise audio, scrolls and menu picks would all count as taps.
function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

const unsubscribe = bridge.onEvenHubEvent(async event => {
  if (event.menuItemClickEvent) {
    const itemID = event.menuItemClickEvent.itemID
    if (itemID !== undefined) await onGlassesMenuItem(itemID)
    return
  }

  if (event.audioEvent) {
    await onAudio(event.audioEvent.audioPcm)
    return
  }

  const sysType  = eventTypeOf(event.sysEvent)
  const textType = eventTypeOf(event.textEvent)
  const listType = eventTypeOf(event.listEvent)

  // Double-tap goes back inside Chats. Everywhere else it opens the system exit
  // dialog. The user can still cancel there, so recording and processing carry
  // on until a real exit.
  if ([sysType, textType, listType].includes(OsEventTypeList.DOUBLE_CLICK_EVENT)) {
    if (inChats()) { await chatsBack(); return }
    saveConversation()
    await bridge.shutDownPageContainer(1)
    return
  }

  if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
    runId++
    stopPillAnimation()
    saveConversation()
    await bridge.audioControl(false)
    unsubscribe()
    return
  }

  // Opening the glasses menu sends FOREGROUND_ENTER and closing it sends
  // FOREGROUND_EXIT, so EXIT must never switch the microphone off. The system
  // can also interrupt capture, so make sure it is on whenever we're listening.
  if (sysType === OsEventTypeList.FOREGROUND_ENTER_EVENT || sysType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
    if (isListening()) await bridge.audioControl(true)
    return
  }

  // The glasses scroll lists themselves and leave the index out for the first row.
  if (event.listEvent) {
    if (listType === OsEventTypeList.CLICK_EVENT) await onListTap(event.listEvent.currentSelectItemIndex ?? 0)
    return
  }

  // Each page fits the screen, so every swipe arrives as reaching the top or bottom.
  if (textType === OsEventTypeList.SCROLL_TOP_EVENT || textType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
    if (state === 'response' || state === 'chats_reading') await turnPage(textType === OsEventTypeList.SCROLL_BOTTOM_EVENT ? 1 : -1)
    return
  }

  // Everything else that isn't a tap is ignored.
  if (sysType !== OsEventTypeList.CLICK_EVENT && textType !== OsEventTypeList.CLICK_EVENT) return

  if (isListening()) {
    if (cfg?.manualStop) await finishRecording()
    return
  }

  if (state === 'chats_error') {
    await retryChats?.()
    return
  }

  if (state === 'chats_reading') {
    if (followUpProblem) await followUpProblem.retry()
    else await startFollowUp()
    return
  }

  if (state === 'response') {
    if (activeOption?.multiTurn) await startQueryListening()
    else await startMenuListening()
  }
})
