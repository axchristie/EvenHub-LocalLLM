// Reads saved chats and folders from open-webui, and saves conversations to it.
// Only createChat() and addToChat() change anything on the server.
import { cleanReply } from './text'

const REQUEST_TIMEOUT_MS = 20_000
const SMALLEST_PAGE      = 10   // open-webui sends 10 or more chats per page

export interface ChatServer { base: string; apiKey: string }
export interface ChatSummary { id: string; title: string }
export interface ChatFolder { id: string; name: string; parentId: string | null }
export interface ChatMessage {
  role:     'user' | 'assistant'
  text:     string          // what the glasses show
  forModel: string | null   // what the model gets; null for a reply that has no text
}
export interface SavedChat {
  id:           string
  messages:     ChatMessage[]   // the visible thread, oldest first
  lastId:       string | null   // open-webui's ID for the last of them
  model:        string | null   // the model that wrote the latest reply
  instructions: string          // the chat's own system prompt
  folderId:     string | null
}

// One question and its reply. The IDs are made here, not by the server, so a save
// that is tried again after a lost connection can't add the same messages twice.
export interface ChatTurn {
  question: { id: string; text: string }
  reply:    { id: string; text: string }
}

// The server address, taken from the endpoints already in the settings.
export function serverBase(...endpoints: string[]): string | null {
  for (const url of endpoints) {
    const match = (url ?? '').trim().match(/^(https?:\/\/.+?)\/api\//i)
    if (match) return match[1]
  }
  return null
}

export function generateUUID(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16)
  })
}

// Sends a GET, or a POST if there is a body.
async function request(server: ChatServer, path: string, body?: object): Promise<any> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch(`${server.base}/api/v1${path}`, {
      method:  body ? 'POST' : 'GET',
      headers: {
        'Authorization': `Bearer ${server.apiKey}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body:   body ? JSON.stringify(body) : undefined,
      signal: abort.signal,
    })
    if (!res.ok) throw new Error(`Chats ${res.status} ${res.statusText}`)
    const text = await res.text()
    try {
      return JSON.parse(text)
    } catch {
      throw new Error('Chats parse error')   // e.g. a web page instead of data
    }
  } catch (err) {
    if (abort.signal.aborted) throw new Error('Failed to fetch (timed out)')
    throw err
  } finally {
    clearTimeout(timer)
  }
}

// -- Lists --------------------------------------------------------------------

// A list of chats that is fetched a page at a time, only as far as needed.
export class ChatSource {
  chats: ChatSummary[] = []
  private nextPage = 1
  private done     = false

  constructor(private server: ChatServer, private path: string, private paged = true) {}

  // Fetches until there are `count` chats, or no more to fetch.
  async load(count: number): Promise<void> {
    while (!this.done && this.chats.length < count) {
      const query = this.paged ? `?page=${this.nextPage}&sort_by=updated_at&sort_dir=desc` : ''
      const items = await request(this.server, this.path + query)
      if (!Array.isArray(items)) throw new Error('Chats parse error')

      // A chat can move between pages while we read them, so skip repeats
      const known = new Set(this.chats.map(c => c.id))
      const fresh = items.filter(c => c?.id && !known.has(c.id))
      this.chats.push(...fresh.map(c => ({ id: String(c.id), title: String(c.title ?? '') })))
      this.nextPage++
      this.done = !this.paged || items.length < SMALLEST_PAGE || fresh.length === 0
    }
  }
}

export const recentChats = (server: ChatServer) => new ChatSource(server, '/chats/list')
export const pinnedChats = (server: ChatServer) => new ChatSource(server, '/chats/pinned', false)
export const folderChats = (server: ChatServer, folderId: string) =>
  new ChatSource(server, `/chats/folder/${encodeURIComponent(folderId)}/list`)

// Most recently changed first, as in open-webui's sidebar.
export async function fetchFolders(server: ChatServer): Promise<ChatFolder[]> {
  const items = await request(server, '/folders/')
  if (!Array.isArray(items)) throw new Error('Chats parse error')
  const ids = new Set(items.map(f => f.id))
  return items
    .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
    .map(f => ({
      id:       String(f.id),
      name:     String(f.name ?? ''),
      // A folder whose parent we can't see goes at the top level
      parentId: ids.has(f.parent_id) ? f.parent_id : null,
    }))
}

// -- One chat -----------------------------------------------------------------

const chatPath = (id: string) => `/chats/${encodeURIComponent(id)}`

export async function fetchChat(server: ChatServer, id: string): Promise<SavedChat> {
  const item = await request(server, chatPath(id))
  if (!item?.chat) throw new Error('Chats parse error')
  const chat   = item.chat
  const thread = visibleThread(historyOf(chat))
  const newest = [...thread].reverse()
  const model  = newest.find(m => m.role === 'assistant' && m.model)?.model
    ?? newest.find(m => m.models?.[0])?.models[0]
    ?? chat.models?.[0]
  return {
    id,
    messages:     thread.filter(m => m.role === 'user' || m.role === 'assistant').map(readMessage),
    lastId:       thread.at(-1)?.id ?? null,
    model:        model ?? null,
    instructions: String(chat.params?.system ?? '').trim(),
    folderId:     item.folder_id ?? null,
  }
}

export function newTurn(question: string, reply: string): ChatTurn {
  return {
    question: { id: generateUUID(), text: question },
    reply:    { id: generateUUID(), text: reply },
  }
}

// Adds turns to the end of a chat, leaving out any that are already in it.
export async function addToChat(
  server: ChatServer, chat: { id: string; lastId: string | null }, turns: ChatTurn[], model: string,
): Promise<void> {
  // Start from the chat as it is now: older versions of open-webui replace the
  // whole history with what we send, so nothing may be missing from it.
  const item = await request(server, chatPath(chat.id))
  if (!item?.chat) throw new Error('Chats parse error')
  const history  = historyOf(item.chat)
  const messages = history.messages
  const missing  = turns.filter(turn => !messages[turn.reply.id])
  if (missing.length === 0) return
  if (chat.lastId && messages[chat.lastId]) history.currentId = chat.lastId
  appendTurns(history, missing, model)

  const saved = await request(server, chatPath(chat.id), {
    chat: {
      history,
      // Older versions also keep the visible thread as a list, and search in it
      ...(Array.isArray(item.chat.messages) ? { messages: visibleThread(history) } : {}),
    },
  })
  if (!isSaved(saved, missing)) throw new Error('Chats save failed')
}

async function createChat(server: ChatServer, turns: ChatTurn[], model: string): Promise<string> {
  const history: ChatHistory = { messages: {}, currentId: null }
  appendTurns(history, turns, model)
  const saved = await request(server, '/chats/new', {
    chat: {
      title:    turns[0].question.text.slice(0, 60),
      models:   [model],
      history,
      messages: visibleThread(history),
    },
  })
  if (!saved?.id || !isSaved(saved, turns)) throw new Error('Chats save failed')
  return saved.id
}

const isSaved = (item: any, turns: ChatTurn[]): boolean =>
  turns.every(turn => item?.chat?.history?.messages?.[turn.reply.id])

function appendTurns(history: ChatHistory, turns: ChatTurn[], model: string): void {
  const timestamp = Math.floor(Date.now() / 1000)
  for (const { question, reply } of turns) {
    const parent = visibleThread(history).at(-1)
    if (parent) parent.childrenIds = [...(parent.childrenIds ?? []), question.id]
    history.messages[question.id] = {
      id: question.id, parentId: parent?.id ?? null, childrenIds: [reply.id],
      role: 'user', content: question.text, timestamp, models: [model],
    }
    history.messages[reply.id] = {
      id: reply.id, parentId: question.id, childrenIds: [],
      role: 'assistant', content: reply.text, timestamp, model, modelIdx: 0, done: true,
    }
    history.currentId = reply.id
  }
}

// A conversation started on the glasses, kept in one chat as it grows. Turns that
// couldn't be saved are kept, and go along with the next save.
export class NewChat {
  private turns: ChatTurn[] = []
  private savedTurns = 0
  private id: string | null = null
  private triedToCreate = false
  private lastSave: Promise<void> = Promise.resolve()

  constructor(private server: ChatServer | null, private model: string) {}

  add(question: string, reply: string): void {
    this.turns.push(newTurn(question, reply))
  }

  // Saves whatever isn't saved yet, after any save that is still running.
  save(): Promise<void> {
    this.lastSave = this.lastSave.catch(() => {}).then(() => this.saveRest())
    return this.lastSave
  }

  private async saveRest(): Promise<void> {
    const count = this.turns.length
    if (count === this.savedTurns) return
    if (!this.server) throw new Error('Chats address missing')

    // An earlier try may have created the chat without us hearing back
    if (!this.id && this.triedToCreate) this.id = await this.findChat(this.server)
    if (this.id) {
      const lastId = this.turns[this.savedTurns - 1]?.reply.id ?? null
      await addToChat(this.server, { id: this.id, lastId }, this.turns.slice(this.savedTurns, count), this.model)
    } else {
      this.triedToCreate = true
      this.id = await createChat(this.server, this.turns.slice(0, count), this.model)
    }
    this.savedTurns = count
  }

  private async findChat(server: ChatServer): Promise<string | null> {
    const recent = recentChats(server)
    await recent.load(1)
    const title = this.turns[0].question.text.slice(0, 60)
    for (const chat of recent.chats.filter(c => c.title === title).slice(0, 3)) {
      const item = await request(server, chatPath(chat.id))
      if (item?.chat?.history?.messages?.[this.turns[0].question.id]) return chat.id
    }
    return null
  }
}

interface ChatHistory { messages: Record<string, any>; currentId: string | null }

function historyOf(chat: any): ChatHistory {
  const stored = chat.history?.messages ?? {}
  if (Object.keys(stored).length > 0 || !Array.isArray(chat.messages)) {
    return { ...chat.history, messages: stored, currentId: chat.history?.currentId ?? null }
  }
  // Very old chats have only a list, so link its messages together
  const messages: Record<string, any> = {}
  let previous: any = null
  for (const item of chat.messages.filter(Boolean)) {
    const message = { ...item, id: item.id ?? generateUUID(), parentId: previous?.id ?? null, childrenIds: [] }
    previous?.childrenIds.push(message.id)
    messages[message.id] = message
    previous = message
  }
  return { messages, currentId: previous?.id ?? null }
}

// open-webui keeps every edit and regenerated reply. The thread on screen is the
// one that ends at currentId, found by following each message to its parent.
function visibleThread({ messages, currentId }: ChatHistory): any[] {
  const all = Object.values(messages).filter(m => m && typeof m === 'object')
  if (all.length === 0) return []

  let current = messages[currentId ?? '']
    ?? all.reduce((a, b) => ((b.timestamp ?? 0) >= (a.timestamp ?? 0) ? b : a))
  const thread: any[] = []
  const seen = new Set<any>()
  while (current && !seen.has(current)) {
    seen.add(current)
    thread.unshift(current)
    current = messages[current.parentId]
  }
  return thread
}

function readMessage(message: any): ChatMessage {
  const raw  = contentText(message.content)
  const text = message.role === 'user'
    ? raw.trim()
    // Some versions leave content empty and keep the reply in output
    : cleanReply(raw) || cleanReply(outputText(message.output))
  const parts = [...attachments(message.files), text].filter(Boolean)
  const role  = message.role
  if (parts.length > 0) return { role, text: parts.join('\n'), forModel: parts.join('\n') }

  const note = role === 'user'      ? '[No text]'
    : message.error                 ? '[This reply failed]'
    : message.done === false        ? '[Still replying]'
    : '[No text in this reply]'
  return { role, text: note, forModel: null }
}

// Text, or a list of text and image parts
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(p => p?.type === 'text' ? p.text ?? '' : p?.type === 'image_url' ? '[Image]' : '')
    .filter(Boolean).join('\n')
}

function outputText(output: unknown): string {
  if (!Array.isArray(output)) return ''
  return output
    .filter(item => item?.type === 'message' && Array.isArray(item.content))
    .flatMap(item => item.content)
    .filter(part => part?.type === 'output_text')
    .map(part => part.text ?? '')
    .join('\n\n')
}

function attachments(files: unknown): string[] {
  if (!Array.isArray(files)) return []
  return files.map(f => {
    if (f?.type === 'image' || String(f?.content_type ?? '').startsWith('image/')) return '[Image]'
    const name = f?.name ?? f?.file?.filename
    return name ? `[File: ${name}]` : '[File]'
  })
}
