// Turns a model's reply into pages of plain text for the G2 display.
//   cleanReply()   removes the model's thinking
//   formatReply()  turns markdown into plain text
//   displayText()  replaces characters the glasses' font doesn't have
//   paginate()     splits the result into pages that fit without scrolling
//   questionPages() does the same for a question in a saved chat, under a header
//   listLabel()    shortens a title to fit one row of a list
import { getAdvW, getTextWidth, measureTextWrap, pxTruncate } from '@evenrealities/pretext'

const LINE_HEIGHT    = 27    // fixed by the glasses
const MAX_PAGE_BYTES = 900   // stays under the glasses' limit for one text update
const MAX_ROW_BYTES  = 64    // the glasses' limit for one row of a list
const HEADING        = '\u0001'   // marks heading lines until pages are built

// -- Cleaning -----------------------------------------------------------------

export function cleanReply(reply: string): string {
  return reply
    .replace(/<details[^>]*type="(?:reasoning|tool_calls|code_interpreter)"[^>]*>[\s\S]*?<\/details>/gi, '')
    .replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '')
    // Some models send only the closing tag: everything before it is thinking
    .replace(/^[\s\S]*<\/(think|thinking)>/i, '')
    // Cut off while still thinking: there is no answer
    .replace(/<(think|thinking)>[\s\S]*$/i, '')
    .trim()
}

// -- Markdown -----------------------------------------------------------------

function stripInline(text: string): string {
  return text
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')              // links, images
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1')
    .replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, '$1')
    .replace(/(?<![\w*])\*(?=[^\s*])([^*\n]+?)(?<=\S)\*(?![\w*])/g, '$1')
    .replace(/(?<!\w)_(?=\S)([^_\n]+?)(?<=\S)_(?!\w)/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, '$1')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

const isTableRow     = (l: string) => /^\s*\|.*\|\s*$/.test(l)
const isTableDivider = (l: string) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l) && l.includes('|')

function tableCells(row: string): string[] {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '')
    .split(/(?<!\\)\|/).map(c => stripInline(c).trim())
}

// Tables are too wide for the glasses, so each row becomes a short list item.
function formatTable(header: string[], rows: string[][]): string[] {
  const out: string[] = []
  for (const cells of rows) {
    const [first = '', ...rest] = cells
    if (header.length <= 2) {
      out.push('• ' + [first, rest[0]].filter(Boolean).join(': '))
      continue
    }
    out.push('• ' + first)
    rest.forEach((cell, i) => {
      if (cell) out.push('   ' + (header[i + 1] ? `${header[i + 1]}: ` : '') + cell)
    })
  }
  return out
}

export function formatReply(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let inCode = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(```|~~~)/.test(line)) { inCode = !inCode; continue }
    if (inCode) { out.push(line); continue }

    if (isTableRow(line) && isTableDivider(lines[i + 1] ?? '')) {
      const header = tableCells(line)
      const rows: string[][] = []
      for (i += 2; i < lines.length && isTableRow(lines[i]); i++) rows.push(tableCells(lines[i]))
      i--
      out.push(...formatTable(header, rows))
      continue
    }

    const heading = line.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/)
    if (heading) { out.push('', HEADING + stripInline(heading[1])); continue }

    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push(''); continue }   // --- divider

    const bullet = line.match(/^(\s*)[-*+]\s+(.*)$/)
    if (bullet) {
      const indent = '   '.repeat(Math.min(2, Math.floor(bullet[1].replace(/\t/g, '    ').length / 2)))
      const task = bullet[2].match(/^\[([ xX])\]\s+(.*)$/)
      out.push(indent + (task
        ? (task[1] === ' ' ? '□ ' : '■ ') + stripInline(task[2])
        : '• ' + stripInline(bullet[2])))
      continue
    }

    out.push(stripInline(line.replace(/^\s*>\s?/, '')))
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

// -- Characters ---------------------------------------------------------------

const REPLACEMENTS: Record<string, string> = {
  '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2015': '-', '\u2212': '-',
  '\u00A0': ' ', '\u2002': ' ', '\u2003': ' ', '\u2007': ' ', '\u2009': ' ', '\u200A': ' ', '\u202F': ' ',
  '\u2153': '1/3', '\u2154': '2/3', '\u215B': '1/8', '\u215C': '3/8', '\u215D': '5/8', '\u215E': '7/8',
  '\u2713': '√', '\u2714': '√', '\u2717': '×', '\u2718': '×', '\u2044': '/', '\t': '  ',
  '░': '▒',   // the font has no light shade, so progress bars would collapse
}

// Keeps every character the glasses' font has (accents, ½, ×, curly quotes,
// Cyrillic, CJK...) and replaces or drops the rest. Emoji are dropped: Even's
// docs say they aren't supported.
export function displayText(text: string): string {
  let out = ''
  for (const ch of text.normalize('NFC')) {
    const cp = ch.codePointAt(0)!
    if (ch === '\n' || ch === HEADING || (cp >= 0x20 && cp < 0x7F)) { out += ch; continue }
    if (ch in REPLACEMENTS) {
      const r = REPLACEMENTS[ch]
      // "1⅓" must become "1 1/3", never "11/3"
      out += (/^\d\//.test(r) && /\d$/.test(out) ? ' ' : '') + r
      continue
    }
    if (cp >= 0x2500 && cp <= 0x25FF) { out += ch; continue }   // lines, bars, shapes
    if (cp >= 0x1F000 || (cp >= 0x2600 && cp <= 0x27BF) || (cp >= 0xFE00 && cp <= 0xFE0F)) continue
    if (getAdvW(cp) > 0) out += ch
  }
  // A long divider would wrap onto a second line
  return out.replace(/([─━═])\1{27,}/g, (_, c: string) => c.repeat(27))
}

// -- Pages --------------------------------------------------------------------

const byteLength = (s: string) => new TextEncoder().encode(s).length

function countLines(text: string, width: number): number {
  if (!text) return 1
  return Math.max(1, measureTextWrap(text, width).lineCount)
}

// Longest start of `text` that fits, ending at a space where possible.
function splitToFit(text: string, width: number, maxLines: number, maxBytes: number): [string, string] {
  const chars = [...text]
  const fits = (n: number) => {
    const part = chars.slice(0, n).join('').trimEnd()
    return byteLength(part) <= maxBytes && countLines(part, width) <= maxLines
  }
  let lo = 1, hi = Math.min(chars.length, Math.max(1, maxBytes))   // every character is a byte or more
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(mid)) lo = mid
    else hi = mid - 1
  }
  if (lo === chars.length) return [text, '']
  let cut = lo
  while (cut > 0 && !/\s/.test(chars[cut])) cut--
  if (cut < lo / 2) cut = lo   // one very long word, or text without spaces
  return [chars.slice(0, cut).join('').trimEnd(), chars.slice(cut).join('').trimStart()]
}

export function paginate(text: string, box: { width: number; height: number }): string[] {
  const maxLines = Math.max(1, Math.floor(box.height / LINE_HEIGHT))
  const width    = box.width - 6   // measure slightly narrow so a page never overflows
  const pages: string[] = []
  let page: string[] = []
  let used = 0

  const flush = () => {
    while (page.length && !page[page.length - 1].trim()) page.pop()
    if (page.length) pages.push(page.join('\n'))
    page = []
    used = 0
  }
  const bytesLeft = () => MAX_PAGE_BYTES - byteLength(page.join('\n')) - 1

  const queue = text.split('\n')
  while (queue.length) {
    const raw     = queue.shift()!
    const heading = raw.startsWith(HEADING)
    const line    = raw.replaceAll(HEADING, '').trimEnd()
    if (!line && !page.length) continue   // no blank line at the top of a page

    const lines = countLines(line, width)
    const room  = maxLines - used
    const need  = lines + (heading && queue.length ? 1 : 0)   // keep a heading with its text

    if (need <= room && byteLength(line) <= bytesLeft()) {
      page.push(line)
      used += lines
      if (used >= maxLines) flush()
      continue
    }
    // Start a new page unless enough of this paragraph fits here to be worth it
    if (page.length && (heading || room < 2 || lines <= 3 || bytesLeft() < 120)) {
      flush()
      queue.unshift(raw)
      continue
    }
    const [first, rest] = splitToFit(line, width, room, bytesLeft())
    page.push(first)
    flush()
    if (rest) queue.unshift(rest)
  }
  flush()
  return pages
}

// -- Saved chats --------------------------------------------------------------

const QUESTION_TITLE  = 'Your question '
const QUESTION_INDENT = '   '

// A question's pages all start with the same header row: the title, then a line
// out to the right edge. The text below is slightly indented.
export function questionPages(text: string, box: { width: number; height: number }): string[] {
  const width = box.width - 6
  let header  = QUESTION_TITLE
  while (getTextWidth(header + '━') <= width) header += '━'

  const perPage = Math.max(1, Math.floor(box.height / LINE_HEIGHT) - 1)
  const lines   = wrapLines(text.replaceAll(HEADING, ''), width - getTextWidth(QUESTION_INDENT))
  const pages: string[] = []
  for (let i = 0; i < lines.length;) {
    if (!lines[i]) { i++; continue }   // no blank line at the top of a page
    const page = lines.slice(i, i + perPage)
    i += perPage
    pages.push([header, ...page.map(l => l && QUESTION_INDENT + l)].join('\n').trimEnd())
  }
  return pages
}

// Splits text into lines that each fit the width
function wrapLines(text: string, width: number): string[] {
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let rest = paragraph.trimEnd()
    if (!rest) { lines.push(''); continue }
    while (rest) {
      // A line is far shorter than this, so there's no need to measure it all
      const [line, after] = splitToFit(rest.slice(0, 400), width, 1, 300)
      lines.push(line)
      rest = (after + rest.slice(400)).trimStart()
    }
  }
  return lines
}

export function listLabel(text: string, width: number): string {
  const line = displayText(text).replaceAll(HEADING, '').replace(/\s+/g, ' ').trim()
  let label  = pxTruncate(line, width)
  if (byteLength(label) <= MAX_ROW_BYTES) return label
  label = label.replace(/\.\.\.$/, '')
  while (byteLength(label) > MAX_ROW_BYTES - 3) label = [...label].slice(0, -1).join('')
  return label.trimEnd() + '...'
}
