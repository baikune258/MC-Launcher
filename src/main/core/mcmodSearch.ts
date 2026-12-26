import type { CommunitySource } from '../../shared/types'
import { normalizeChineseModKeyword } from './community-zh'

/** MC百科 exposes public HTML, not a documented JSON download API. We read only
 * result titles and the entry's explicit related-project links. No page code is
 * executed; neither a translated title nor a fuzzy match becomes a download ID. */
export interface McmodProjectLink { source: CommunitySource; slug: string }
export interface McmodEntry { id: string; title: string; url: string; projects: McmodProjectLink[] }
export interface McmodSearchResult { entries: McmodEntry[]; warnings: string[] }
interface Candidate { id: string; title: string; url: string }
const MAX_BYTES = 2 * 1024 * 1024
const MAX_ENTRIES = 5
const cache = new Map<string, { at: number; result: McmodSearchResult }>()
const pending = new Map<string, Promise<McmodSearchResult>>()
/** Electron's Chromium transport uses the desktop session's proxy/PAC and
 * certificate store. Standalone validation keeps a replaceable standard fetch. */
const desktopHtmlFetch: typeof fetch = (input, init) => process.versions.electron
  ? import('electron').then(({ net }) => net.fetch(String(input), init))
  : fetch(input, init)
let activeRequests = 0
const requestWaiters: Array<() => void> = []
async function requestSlot(signal: AbortSignal): Promise<() => void> {
  let reserved = false
  if (activeRequests >= 2) await new Promise<void>((resolve, reject) => {
    const wake = () => { signal.removeEventListener('abort', cancel); activeRequests++; reserved = true; resolve() }
    const cancel = () => { const index = requestWaiters.indexOf(wake); if (index >= 0) requestWaiters.splice(index, 1); reject(signal.reason) }
    signal.addEventListener('abort', cancel, { once: true }); requestWaiters.push(wake)
    if (signal.aborted) cancel()
  })
  const release = () => { activeRequests--; requestWaiters.shift()?.() }
  if (signal.aborted) { if (reserved) release(); signal.throwIfAborted() }
  if (!reserved) activeRequests++
  return release
}

function text(html: string): string {
  return html.replace(/<[^>]*>/g, '').replace(/&#(x[0-9a-f]+|\d+);/gi, (_m, value: string) => {
    const point = value[0].toLowerCase() === 'x' ? parseInt(value.slice(1), 16) : Number(value)
    return point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ''
  }).replace(/&(?:amp|quot|apos|lt|gt|nbsp);/gi, entity => ({ '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>', '&nbsp;': ' ' })[entity.toLowerCase()] ?? '').replace(/\s+/g, ' ').trim()
}
function anchors(html: string): Array<{ href: string; title: string }> {
  return [...html.matchAll(/<a\b[^>]*\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a\s*>/gi)].map(match => ({ href: text(match[2]), title: text(match[3]) }))
}
/** Slash-separated names are explicit names in an encyclopedia heading, not
 * fuzzy synonyms inferred from article text. Keep similarly named editions
 * separate, and do not use an English subtitle as a Chinese download identity. */
export function mcmodNameRank(title: string, keyword: string): number {
  const name = title.replace(/^\[[^\]]+\]\s*/, '').replace(/\s+\([^一-鿿]*\)\s*$/, '').trim()
  const key = normalizeChineseModKeyword(keyword), main = normalizeChineseModKeyword(name)
  if (!key) return Infinity
  if (main === key) return 0
  if (name.split(/[／/]/).some(part => normalizeChineseModKeyword(part) === key)) return 1
  return main.includes(key) ? 2 : Infinity
}
export function parseMcmodEntryTitle(html: string): string | undefined {
  const heading = html.match(/<div\b[^>]*class=["'][^"']*\bclass-title\b[^"']*["'][^>]*>([\s\S]*?)<h3\b[^>]*>([\s\S]*?)<\/h3>/i)?.[2]
  return heading ? text(heading) : undefined
}
export function parseMcmodSearch(html: string, keyword: string): Candidate[] {
  // Limit parsing to the result list. Navigation, article bodies and unrelated
  // "recommended" entries cannot contribute project identities.
  const list = html.match(/<div\b[^>]*class=["'][^"']*\bsearch-result-list\b[^"']*["'][^>]*>([\s\S]*?)(?=<div\b[^>]*class=["'][^"']*search-result-pages|<footer\b|$)/i)?.[1]
  // "没有找到与…有关的内容" is a normal empty result, not an outage. Treating
  // it as a failure made Chinese searches warn that the encyclopedia was
  // unavailable even though the site had answered.
  if (list == null) {
    if (/没有找到与/.test(html) || /全部\s*\(\s*0\s*\)/.test(html)) return []
    throw new Error('MC百科搜索页面格式变化或访问受限')
  }
  const key = normalizeChineseModKeyword(keyword)
  const found: Candidate[] = []
  for (const item of list.split(/<div\b[^>]*class=["']result-item["'][^>]*>/i).slice(1)) {
    const head = item.split(/<div\b[^>]*class=["']body["']/i)[0]
    for (const anchor of anchors(head)) {
      let url: URL
      try { url = new URL(anchor.href, 'https://www.mcmod.cn') } catch { continue }
      const id = url.pathname.match(/^\/class\/(\d+)\.html$/)?.[1]
      if (url.protocol !== 'https:' || url.hostname !== 'www.mcmod.cn' || url.username || url.password || !id || !anchor.title) continue
      // The English subtitle is useful for display only. Exact Chinese title
      // wins over similarly named add-ons, editions and unrelated body matches.
      const name = anchor.title.replace(/^\[[^\]]+\]\s*/, '').replace(/\s+\([^一-鿿]*\)\s*$/, '')
      if (!Number.isFinite(mcmodNameRank(name, key))) continue
      found.push({ id, title: name, url: `https://www.mcmod.cn/class/${id}.html` })
    }
  }
  const unique = [...new Map(found.map(item => [item.id, item])).values()]
  const exact = unique.filter(item => mcmodNameRank(item.title, key) < 2)
  return (exact.length ? exact : unique).sort((a, b) => mcmodNameRank(a.title, key) - mcmodNameRank(b.title, key))
}
export function parseMcmodProjects(html: string): McmodProjectLink[] {
  // Project links are in the entry's related-link list, before version/author
  // and description sections. Links in the prose may refer to dependencies.
  const links = html.match(/<ul\b[^>]*class=["'][^"']*\bcommon-link-icon-frame\b[^"']*["'][^>]*>([\s\S]*?)<\/ul>/i)?.[1]
  if (!links) return []
  const result: McmodProjectLink[] = []
  for (const anchor of anchors(links)) {
    let url: URL
    try {
      url = new URL(anchor.href, 'https://www.mcmod.cn')
      if (url.protocol !== 'https:' || url.username || url.password) continue
      if (url.hostname === 'link.mcmod.cn' && url.pathname.startsWith('/target/')) {
        const encoded = url.pathname.slice('/target/'.length)
        if (encoded.length > 2048 || !/^[A-Za-z0-9+/_=-]+$/.test(encoded)) continue
        url = new URL(Buffer.from(encoded, 'base64').toString('utf8'))
      }
      if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) continue
    } catch { continue }
    const source = url.hostname === 'modrinth.com' || url.hostname === 'www.modrinth.com' ? 'modrinth'
      : url.hostname === 'curseforge.com' || url.hostname === 'www.curseforge.com' ? 'curseforge' : undefined
    const slug = source === 'modrinth' ? url.pathname.match(/^\/mod\/([a-zA-Z0-9_-]+)\/?$/)?.[1]
      : source === 'curseforge' ? url.pathname.match(/^\/minecraft\/(?:mc-mods|mods)\/([a-zA-Z0-9_-]+)\/?$/)?.[1] : undefined
    if (source && slug) result.push({ source, slug: slug.toLowerCase() })
  }
  return [...new Map(result.map(link => [`${link.source}:${link.slug}`, link])).values()].slice(0, 8)
}
async function readHtml(url: string, fetcher: typeof fetch, signal: AbortSignal): Promise<string> {
  const release = await requestSlot(signal)
  try { return await readHtmlWithSlot(url, fetcher, signal) } finally { release() }
}
async function readHtmlWithSlot(url: string, fetcher: typeof fetch, signal: AbortSignal): Promise<string> {
  const response = await fetcher(url, { signal, redirect: 'error', headers: { 'User-Agent': 'MC-Launcher (+https://github.com/baikune258/MC-Launcher)', Accept: 'text/html' } })
  if (!response.ok) throw new Error(`MC百科 HTTP ${response.status}`)
  if (!(response.headers.get('content-type') ?? '').includes('text/html')) throw new Error('MC百科未返回可识别的搜索页面')
  if (Number(response.headers.get('content-length')) > MAX_BYTES) { await response.body?.cancel(); throw new Error('MC百科页面超出读取限制') }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('MC百科返回了空页面')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > MAX_BYTES) throw new Error('MC百科页面超出读取限制')
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  return Buffer.concat(chunks).toString('utf8')
}
/** One search + at most one additional result page and five entry pages, two
 * requests at a time, a shared 10-second deadline, 64 successful cache entries. */
export async function lookupMcmod(keyword: string, fetcher: typeof fetch = desktopHtmlFetch): Promise<McmodSearchResult> {
  const key = normalizeChineseModKeyword(keyword)
  if (!/[一-鿿]/.test(key) || key.length < 1 || key.length > 80) return { entries: [], warnings: [] }
  if (fetcher === desktopHtmlFetch) {
    const stored = cache.get(key)
    if (stored && Date.now() - stored.at < 6 * 60 * 60_000) return structuredClone(stored.result)
    if (pending.has(key)) return structuredClone(await pending.get(key)!)
    if (pending.size >= 16) return { entries: [], warnings: ['MC百科查询较多，已保留原中文关键词和内置别名；请稍后重试。'] }
  }
  const run = async (): Promise<McmodSearchResult> => {
    // 百科条目名和社区叫法常不一样（「鸢尾光影」在百科里写作「鸢尾花」，
    // 「机械动力」的附属又都带同一前缀），所以按「完整名 → 去掉词尾 → 取前两字」
    // 依次检索，避免一次完全匹配失败就判定为没有结果。
    const base = keyword.trim().replace(/\s*(?:模组|模組|mod)$/i, '')
    const stripped = base.replace(/(?:光影|光影模组|模组|模組|整合包|插件|前置|附属|扩展)$/u, '').trim()
    const head = base.length >= 3 ? base.slice(0, 2) : ''
    const variants = [base, stripped, head].filter((v, i, all) => !!v && all.indexOf(v) === i)
    const signal = AbortSignal.timeout(10_000)
    try {
      let candidates: Candidate[] = [], usedKeyword = base, limited = false, firstPage = ''
      for (const variant of variants) {
        const params = new URLSearchParams({ key: variant, filter: '1' })
        const html = await readHtml(`https://search.mcmod.cn/s?${params}`, fetcher, signal)
        if (!firstPage) firstPage = html
        candidates = parseMcmodSearch(html, variant)
        if (!candidates.length) continue
        usedKeyword = variant
        // A short-name search can return parents and add-ons; only accept names
        // that actually contain what the user typed.
        const baseKey = normalizeChineseModKeyword(base)
        candidates = candidates.filter(item => normalizeChineseModKeyword(item.title).includes(baseKey) || mcmodNameRank(item.title, variant) < 2 || normalizeChineseModKeyword(item.title).startsWith(normalizeChineseModKeyword(variant)))
        const exact = () => candidates.some(item => mcmodNameRank(item.title, variant) < 2)
        if (!exact() && /data-page=["']2["']/.test(html)) {
          params.set('page', '2')
          const next = await readHtml(`https://search.mcmod.cn/s?${params}`, fetcher, signal)
          candidates = [...new Map([...candidates, ...parseMcmodSearch(next, variant)].map(item => [item.id, item])).values()]
          limited = /data-page=["']3["']/.test(next)
        }
        if (candidates.length) break
      }
      if (!candidates.length) return { entries: [], warnings: [] }
      const rankKey = normalizeChineseModKeyword(usedKeyword)
      const matched = candidates.filter(item => mcmodNameRank(item.title, usedKeyword) < 2)
      if (matched.length) candidates = matched
      limited ||= candidates.length > MAX_ENTRIES
      candidates = candidates.slice(0, MAX_ENTRIES)
      const entries: McmodEntry[] = [], warnings: string[] = []
      // Raising this signal after the search phase kept entry pages from being
      // cut off by the search deadline; a slow entry only loses its own link.
      const detailSignal = AbortSignal.timeout(10_000)
      let cursor = 0
      await Promise.all(Array.from({ length: Math.min(2, candidates.length) }, async () => {
        while (cursor < candidates.length) {
          const index = cursor++, candidate = candidates[index]
          try {
            const page = await readHtml(candidate.url, fetcher, detailSignal), title = parseMcmodEntryTitle(page)
            // A changed entry title must still match the requested name. Never
            // link a stale search result to an unrelated, renamed entry page.
            if (title && !Number.isFinite(mcmodNameRank(title, usedKeyword)) && !normalizeChineseModKeyword(title).includes(normalizeChineseModKeyword(usedKeyword))) {
              warnings.push(`MC百科“${candidate.title}”的条目名称已变化，未关联其他同名项目；请核对完整名称。`)
              continue
            }
            entries[index] = { ...candidate, ...(title ? { title } : {}), projects: parseMcmodProjects(page) }
          }
          catch { warnings.push(`MC百科“${candidate.title}”的来源链接读取失败，未自动关联项目；可重试。`) }
        }
      }))
      if (limited) warnings.push('MC百科中文检索仅关联前两页中的最多 5 个条目；请使用完整中文名缩小范围。')
      const result = { entries: entries.filter(Boolean), warnings }
      // Empty results and failed lookups are not negative-cache hits. They can
      // be retried immediately when the network or site recovers.
      if (fetcher === desktopHtmlFetch && result.entries.length && !warnings.length) {
        if (cache.size >= 64) cache.delete(cache.keys().next().value!)
        cache.set(key, { at: Date.now(), result: structuredClone(result) })
      }
      return result
    } catch (error) {
      // One transient block must not turn into a scary 「百科不可用」 warning that
      // survives the whole session; retry once before reporting.
      await new Promise(resolve => setTimeout(resolve, 1_000)).catch(() => {})
      const result: McmodSearchResult = { entries: [], warnings: [] }
      try {
        const params = new URLSearchParams({ key: base, filter: '1' })
        const html = await readHtml(`https://search.mcmod.cn/s?${params}`, fetcher, AbortSignal.timeout(10_000))
        const entries: McmodEntry[] = []
        for (const candidate of parseMcmodSearch(html, base).slice(0, MAX_ENTRIES)) {
          try {
            const page = await readHtml(candidate.url, fetcher, AbortSignal.timeout(10_000))
            entries.push({ ...candidate, projects: parseMcmodProjects(page) })
          } catch { entries.push({ ...candidate, projects: [] }) }
        }
        if (entries.length) return { entries, warnings: result.warnings }
        if (html && /没有找到与/.test(html)) return result
      } catch {}
      return { entries: [], warnings: ['MC百科中文检索暂不可用，已保留原中文关键词和内置别名检索；可稍后重试。'] }
    }
  }
  const promise = run()
  if (fetcher === desktopHtmlFetch) pending.set(key, promise)
  try { return await promise } finally { if (fetcher === desktopHtmlFetch) pending.delete(key) }
}

// ---------------- 英文名 → 百科中文名 ----------------
// 百科搜索结果标题形如「钠 ( Sodium )」，括号内是英文名。只把括号内英文与
// 输入英文完全对应（归一化后相等）的条目当作同名，避免把「钠·扩展」当成「Sodium」。
export interface ModZhNameHit { zh: string; en: string; id: string; url: string }
const zhNameCache = new Map<string, { at: number; hit: ModZhNameHit | null }>()
const zhNamePending = new Map<string, Promise<ModZhNameHit | null>>()
let zhLookupPace: Promise<void> = Promise.resolve()
const englishKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')

export function parseEnglishAliasTitles(html: string): ModZhNameHit[] {
  const list = html.match(/<div\b[^>]*class=["'][^"']*\bsearch-result-list\b[^"']*["'][^>]*>([\s\S]*?)(?=<div\b[^>]*class=["'][^"']*search-result-pages|<footer\b|$)/i)?.[1]
  if (list == null) return []
  const found: ModZhNameHit[] = []
  for (const item of list.split(/<div\b[^>]*class=["']result-item["'][^>]*>/i).slice(1)) {
    const head = item.split(/<div\b[^>]*class=["']body["']/i)[0]
    for (const anchor of anchors(head)) {
      const id = (() => { try { return new URL(anchor.href, 'https://www.mcmod.cn').pathname.match(/^\/class\/(\d+)\.html$/)?.[1] } catch { return undefined } })()
      if (!id) continue
      // 「中文名 ( English Name )」→ 中文名 + 英文名
      const match = /\s*([^()]{1,60}?)\s*\(\s*([A-Za-z0-9][A-Za-z0-9 ._\-:'&!?]*)\s*\)\s*/.exec(anchor.title)
      if (!match) continue
      const zh = match[1].replace(/^\[[^\]]+\]\s*/, '').trim()
      const en = match[2].trim()
      if (!/[一-鿿]/.test(zh)) continue
      found.push({ zh, en, id, url: `https://www.mcmod.cn/class/${id}.html` })
    }
  }
  return found
}

export async function lookupChineseNameByEnglish(english: string, fetcher: typeof fetch = desktopHtmlFetch): Promise<ModZhNameHit | null> {
  const key = englishKey(english)
  if (key.length < 2 || key.length > 60) return null
  const stored = zhNameCache.get(key)
  if (stored && Date.now() - stored.at < (stored.hit ? 7 * 24 * 60 * 60_000 : 15 * 60_000)) return stored.hit
  if (fetcher === desktopHtmlFetch) {
    const pendingHit = zhNamePending.get(key)
    if (pendingHit) return pendingHit
    if (zhNamePending.size >= 12) return null
  }
  const run = async (): Promise<ModZhNameHit | null> => {
    const signal = AbortSignal.timeout(12_000)
    try {
      const params = new URLSearchParams({ key: english.trim() })
      let html: string | null = null
      // 真实联网时限制请求节奏（约 700ms 一次），避免连续查询触发百科 503/连接重置
      if (fetcher === desktopHtmlFetch) {
        const pause = zhLookupPace.then(() => new Promise<void>(resolve => setTimeout(resolve, 700)))
        zhLookupPace = pause.catch(() => undefined)
        await pause
      }
      // 百科偶发 503/连接重置：等待片刻后重试一次
      for (let attempt = 0; attempt < 2 && html == null; attempt++) {
        try { html = await readHtml(`https://search.mcmod.cn/s?${params}`, fetcher, signal) }
        catch {
          if (attempt === 1) return null
          if (fetcher === desktopHtmlFetch) await new Promise(resolve => setTimeout(resolve, 1200))
        }
      }
      const candidates = parseEnglishAliasTitles(html ?? '')
      // 只接受可靠对应：括号内英文与输入同名（忽略大小写/空格/连字符，
      // 允许 Shaders/Mod/Fabric/Forge/Reforged/API 等通用词），或输入是英文全名
      // 的首字母缩写（JEI = Just Enough Items）。形近名（IrisFixes / Jade Feet /
      // Iris & Oculus Flywheel Compat）一律不认，宁可暂时没中文名也不能张冠李戴。
      const generic = new Set(['mod', 'mods', 'fabric', 'forge', 'neoforge', 'quilt', 'shader', 'shaders', 'edition', 'reforged', 'unofficial', 'continued', 'port', 'ported', 'api'])
      const wordsOf = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)
      const coreOf = (value: string) => { const w = wordsOf(value).filter(x => !generic.has(x)); return (w.length ? w : wordsOf(value)).join('') }
      const initialsOf = (value: string) => wordsOf(value).filter(x => !generic.has(x)).map(w => w[0]).join('')
      const inputCore = coreOf(english)
      const parts = (value: string) => value.split(/\s*[/|]\s*/).map(part => part.trim()).filter(Boolean)
      const matchPart = (part: string): number => {
        const ck = englishKey(part)
        if (!ck) return 0
        if (ck === key) return 3
        if (coreOf(part) === inputCore && inputCore) return 3
        if (key.length >= 3 && initialsOf(part) === key) return 2
        return 0
      }
      let best: ModZhNameHit | null = null, bestScore = 0
      for (const candidate of candidates) {
        for (const part of parts(candidate.en)) {
          const score = matchPart(part)
          if (score > bestScore) { best = candidate; bestScore = score }
        }
      }
      if (!best) best = null
      if (fetcher === desktopHtmlFetch) {
        if (zhNameCache.size >= 4000) zhNameCache.delete(zhNameCache.keys().next().value!)
        zhNameCache.set(key, { at: Date.now(), hit: best })
      }
      return best
    } catch {
      return null
    }
  }
  if (fetcher !== desktopHtmlFetch) return run()
  const promise = run().finally(() => zhNamePending.delete(key))
  zhNamePending.set(key, promise)
  return promise
}
