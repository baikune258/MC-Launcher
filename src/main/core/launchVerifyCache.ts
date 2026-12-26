import fs from 'node:fs'
import path from 'node:path'

/**
 * 启动完整性校验的磁盘缓存：记录「路径 + 大小 + 修改时间 + 期望 sha1 → 已通过」。
 * 只在文件大小、mtime 和期望 sha1 完全一致时复用结论；任一变化都会退回完整哈希。
 * 作用：第二次及以后的启动不再重复哈希几百 MB 的依赖库和客户端 jar。
 */
interface Entry { size: number; mtimeMs: number; sha1: string }
const MAX_ENTRIES = 20000
const entries = new Map<string, Entry>()
let loaded = false
let dirty = false
let flushTimer: NodeJS.Timeout | null = null

function load(): void {
  if (loaded) return
  loaded = true
  if (!cacheFilePath) return
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFilePath, 'utf8'))
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!value || typeof value !== 'object') continue
        const entry = value as Partial<Entry>
        if (!Number.isFinite(entry.size) || !Number.isFinite(entry.mtimeMs) || typeof entry.sha1 !== 'string') continue
        entries.set(key, { size: entry.size as number, mtimeMs: entry.mtimeMs as number, sha1: entry.sha1 })
      }
    }
  } catch {
    /* 无缓存或缓存损坏：下次启动重新校验并重建 */
  }
}

function flush(): void {
  flushTimer = null
  if (!dirty) return
  dirty = false
  const file = cacheFilePath
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temporary = file + '.tmp'
    fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(entries)), 'utf8')
    fs.renameSync(temporary, file)
  } catch {
    /* 缓存写失败不影响启动，只是下次会重新校验 */
  }
}

function schedule(): void {
  dirty = true
  if (flushTimer) return
  flushTimer = setTimeout(flush, 800)
  flushTimer.unref?.()
}

let cacheFilePath: string | null = null

/** 主进程启动时指定磁盘缓存路径；未配置时仅保存在内存中（纯 Node 环境下也可用）。 */
export function configureVerifyCache(file: string | null): void {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
  cacheFilePath = file ? path.resolve(file) : null
  entries.clear()
  loaded = false
  dirty = false
}

export function isVerifiedArtifact(dest: string, sha1: string | undefined, size: number, mtimeMs: number): boolean {
  load()
  const entry = entries.get(path.resolve(dest))
  return !!entry && entry.size === size && entry.mtimeMs === mtimeMs && entry.sha1 === (sha1 ?? '')
}

export function rememberVerifiedArtifact(dest: string, sha1: string | undefined, size: number, mtimeMs: number): void {
  load()
  const key = path.resolve(dest)
  if (entries.size >= MAX_ENTRIES && !entries.has(key)) {
    const oldest = entries.keys().next().value
    if (oldest !== undefined) entries.delete(oldest)
  }
  const next: Entry = { size, mtimeMs, sha1: sha1 ?? '' }
  const current = entries.get(key)
  if (current && current.size === next.size && current.mtimeMs === next.mtimeMs && current.sha1 === next.sha1) return
  entries.set(key, next)
  schedule()
}

/** 校验结论作废（修复/重新下载后由调用方显式清除） */
export function forgetVerifiedArtifact(dest: string): void {
  load()
  if (entries.delete(path.resolve(dest))) schedule()
}

/** 校验通过后立即记录文件当前的 stat（大小/修改时间），供下次启动免去哈希。 */
export function noteVerifiedFile(dest: string, sha1: string | undefined): void {
  if (!sha1) return
  try {
    const stat = fs.statSync(dest)
    if (stat.isFile()) rememberVerifiedArtifact(dest, sha1, stat.size, stat.mtimeMs)
  } catch { /* 文件不存在则忽略 */ }
}

/** 进程退出前确保落盘 */
export function flushVerifyCache(): void {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
  flush()
}
