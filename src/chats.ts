// Reads saved chats and folders from open-webui. Nothing in this file changes
// anything on the server.
import { cleanReply } from './text'

const REQUEST_TIMEOUT_MS = 20_000
const SMALLEST_PAGE      = 10   // open-webui sends 10 or more chats per page

export interface ChatServer { base: string; apiKey: string }
export interface ChatSummary { id: string; title: string }
export interface ChatFolder { id: string; name: string; parentId: string | null }
export interface ChatMessage { role: 'user' | 'assistant'; text: string }

// The server address, taken from the endpoints already in the settings.
export function serverBase(...endpoints: string[]): string | null {
  for (const url of endpoints) {
    const match = (url ?? '').trim().match(/^(https?:\/\/.+?)\/api\//i)
    if (match) return match[1]
  }
  return null
}

async function getJson(server: ChatServer, path: string): Promise<any> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch(`${server.base}/api/v1${path}`, {
      headers: { 'Authorization': `Bearer ${server.apiKey}` },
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
      const items = await getJson(this.server, this.path + query)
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
  const items = await getJson(server, '/folders/')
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

export async function fetchChat(server: ChatServer, id: string): Promise<ChatMessage[]> {
  const item = await getJson(server, `/chats/${encodeURIComponent(id)}`)
  if (!item?.chat) throw new Error('Chats parse error')
  return visibleThread(item.chat)
    .filter(m => m.role === 'user' || m.role === 'assistant')
    .map(m => ({ role: m.role, text: messageText(m) }))
}

// open-webui keeps every edit and regenerated reply. The thread on screen is the
// one that ends at currentId, found by following each message to its parent.
function visibleThread(chat: any): any[] {
  const messages: Record<string, any> = chat.history?.messages ?? {}
  const all = Object.values(messages).filter(m => m && typeof m === 'object')
  if (all.length === 0) return Array.isArray(chat.messages) ? chat.messages.filter(Boolean) : []

  let current = messages[chat.history.currentId]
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

function messageText(message: any): string {
  const raw  = contentText(message.content)
  const text = message.role === 'user'
    ? raw.trim()
    // Some versions leave content empty and keep the reply in output
    : cleanReply(raw) || cleanReply(outputText(message.output))
  const parts = [...attachments(message.files), text].filter(Boolean)
  if (parts.length > 0) return parts.join('\n')

  if (message.role === 'user')  return '[No text]'
  if (message.error)            return '[This reply failed]'
  if (message.done === false)   return '[Still replying]'
  return '[No text in this reply]'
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
