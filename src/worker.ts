import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  BucketQuota,
  GroupQuota,
  ModelBurnStat,
  QuotaSnapshot,
  StatusLevel,
} from './protocol'

const execFileAsync = promisify(execFile)

const HISTORY_KEY = 'quota_history_v1'
const MODEL_BURN_KEY = 'model_burn_stats_v1'
const MAX_HISTORY_POINTS = 500
const POLL_INTERVAL_MS = 60_000
const MODELS_CACHE_MS = 10 * 60_000

export interface HistoryPoint {
  ts: number
  buckets: Record<string, number>
}

interface StoredModelBurn {
  totalPctDropped: number
  totalHours: number
  samples: number
}

export function statusForPct(pct: number): StatusLevel {
  if (pct > 20) return 'Normal'
  if (pct > 5) return 'Warning'
  return 'Danger'
}

export function parseResetSeconds(resetTime: string | null | undefined, nowMs: number): number | null {
  if (!resetTime) return null
  const parsed = Date.parse(resetTime)
  if (Number.isNaN(parsed)) return null
  return Math.max(0, Math.round((parsed - nowMs) / 1000))
}

export function parseAgyModels(stdout: string): string[] {
  const models: string[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    // Strip ANSI / spinner prefixes
    const line = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/^[\r\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]+/, '').trim()
    if (!line || line.startsWith('Fetching available models')) continue
    const match = line.match(/^([a-z0-9][a-z0-9._-]+)(?:\t|\s{2,})(.+)$/i)
    const displayName = match ? match[2].trim() : line
    if (displayName && !seen.has(displayName)) {
      seen.add(displayName)
      models.push(displayName)
    }
  }
  return models
}

function classifyModelGroup(modelName: string): 'gemini' | 'other' {
  const lower = modelName.toLowerCase()
  if (lower.includes('gemini') || lower.includes('orchestrator')) return 'gemini'
  return 'other'
}

function parseDescriptionModels(description: string | undefined): string[] {
  if (!description) return []
  const idx = description.indexOf(':')
  if (idx === -1) return []
  return description
    .slice(idx + 1)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

export function computeBurnRate(
  history: HistoryPoint[],
  bucketId: string,
  nowMs: number,
): number | null {
  const windowStart = nowMs - 60 * 60_000
  const recent = history.filter((p) => p.ts >= windowStart && typeof p.buckets[bucketId] === 'number')
  if (recent.length < 2) return null

  let dropped = 0
  let elapsedHours = 0
  for (let i = 1; i < recent.length; i++) {
    const prev = recent[i - 1]
    const curr = recent[i]
    const dtHours = (curr.ts - prev.ts) / 3_600_000
    if (dtHours <= 0) continue
    const delta = prev.buckets[bucketId] - curr.buckets[bucketId]
    // Ignore quota resets where remaining percentage jumps up
    if (delta >= 0) {
      dropped += delta
      elapsedHours += dtHours
    }
  }
  if (elapsedHours < 1 / 60 || dropped <= 0.01) return null
  return Number((dropped / elapsedHours).toFixed(2))
}

export interface RawAgyUsage {
  command?: {
    data?: {
      groups?: Array<{
        name: string
        description?: string
        buckets?: Array<{
          id: string
          name: string
          window?: string
          remaining_fraction?: number
          reset_time?: string
          disabled?: boolean
        }>
      }>
    }
  }
}

export function buildQuotaSnapshot(params: {
  usage: RawAgyUsage
  allModels: string[]
  history: HistoryPoint[]
  modelBurnMap: Record<string, StoredModelBurn>
  activeModel: string | null
  nowMs?: number
}): QuotaSnapshot {
  const nowMs = params.nowMs ?? Date.now()
  const rawGroups = params.usage.command?.data?.groups ?? []

  const geminiModels = params.allModels.filter((m) => classifyModelGroup(m) === 'gemini')
  const otherModels = params.allModels.filter((m) => classifyModelGroup(m) === 'other')

  const groups: GroupQuota[] = rawGroups.map((g, idx) => {
    const isGemini = g.name.toLowerCase().includes('gemini')
    const buckets: BucketQuota[] = (g.buckets ?? []).map((b) => {
      const disabled = Boolean(b.disabled)
      const pct = disabled ? 0 : Math.max(0, Math.min(100, Number(((b.remaining_fraction ?? 0) * 100).toFixed(2))))
      const win: BucketQuota['window'] =
        b.window === 'weekly' ? 'weekly' : b.window === '5h' ? '5h' : 'other'
      const burn = disabled ? null : computeBurnRate(params.history, b.id, nowMs)
      const estEmpty =
        burn !== null && burn > 0.05 && pct > 0 ? Math.round((pct / burn) * 3600) : null

      return {
        id: b.id,
        name: b.name,
        window: win,
        remainingPct: pct,
        resetTime: b.reset_time ?? null,
        resetInSeconds: parseResetSeconds(b.reset_time, nowMs),
        disabled,
        burnRatePctPerHour: burn,
        estEmptyInSeconds: estEmpty,
      }
    })

    const weekly = buckets.find((b) => b.window === 'weekly') ?? null
    const fiveHour = buckets.find((b) => b.window === '5h') ?? null

    const activePcts = buckets.filter((b) => !b.disabled).map((b) => b.remainingPct)
    const effectivePct =
      activePcts.length > 0 ? Math.min(...activePcts) : weekly?.remainingPct ?? fiveHour?.remainingPct ?? 0

    const groupModels = isGemini
      ? geminiModels.length > 0
        ? geminiModels
        : parseDescriptionModels(g.description)
      : otherModels.length > 0
        ? otherModels
        : parseDescriptionModels(g.description)

    return {
      id: isGemini ? 'gemini' : `group-${idx}`,
      name: g.name,
      status: statusForPct(effectivePct),
      effectivePct,
      weekly,
      fiveHour,
      models: groupModels,
    }
  })

  const modelBurnStats: ModelBurnStat[] = Object.entries(params.modelBurnMap)
    .filter(([, v]) => v.totalHours > 0 && v.samples > 0)
    .map(([model, v]) => ({
      model,
      avgPctPerHour: Number((v.totalPctDropped / v.totalHours).toFixed(2)),
      samples: v.samples,
      totalMinutes: Math.round(v.totalHours * 60),
    }))
    .sort((a, b) => b.avgPctPerHour - a.avgPctPerHour)

  return {
    updatedAt: new Date(nowMs).toISOString(),
    groups,
    modelBurnStats,
    activeModel: params.activeModel,
    error: null,
  }
}

async function runAgyCommand(args: string[]): Promise<string> {
  const candidates = ['agy', `${process.env.HOME ?? ''}/.local/bin/agy`, '/usr/local/bin/agy', '/opt/homebrew/bin/agy']
  let lastErr: unknown
  for (const bin of candidates) {
    if (!bin) continue
    try {
      const { stdout } = await execFileAsync(bin, args, { timeout: 15_000 })
      return stdout
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        lastErr = err
        continue
      }
      throw err
    }
  }
  throw lastErr ?? new Error('agy CLI not found on PATH')
}

export default function activate(orca: OrcaWorkerApi): void {
  let cachedModels: string[] = []
  let modelsFetchedAt = 0
  let activeModel: string | null = null
  let lastSnapshot: QuotaSnapshot | null = null
  let refreshInFlight: Promise<QuotaSnapshot> | null = null

  async function getModels(): Promise<string[]> {
    if (cachedModels.length > 0 && Date.now() - modelsFetchedAt < MODELS_CACHE_MS) {
      return cachedModels
    }
    try {
      const stdout = await runAgyCommand(['models'])
      const parsed = parseAgyModels(stdout)
      if (parsed.length > 0) {
        cachedModels = parsed
        modelsFetchedAt = Date.now()
      }
    } catch {
      // Fall back to group descriptions if `agy models` fails transiently
    }
    return cachedModels
  }

  async function refresh(): Promise<QuotaSnapshot> {
    if (refreshInFlight) return refreshInFlight
    refreshInFlight = (async () => {
      const nowMs = Date.now()
      try {
        const [usageRaw, allModels] = await Promise.all([
          runAgyCommand(['usage', '--json']),
          getModels(),
        ])
        const usage = JSON.parse(usageRaw) as RawAgyUsage

        const rawHistory = (await orca.storage.get(HISTORY_KEY)) as HistoryPoint[] | undefined
        const history: HistoryPoint[] = Array.isArray(rawHistory) ? rawHistory.slice(-MAX_HISTORY_POINTS) : []

        const rawBurnMap = (await orca.storage.get(MODEL_BURN_KEY)) as
          | Record<string, StoredModelBurn>
          | undefined
        const modelBurnMap: Record<string, StoredModelBurn> =
          rawBurnMap && typeof rawBurnMap === 'object' ? { ...rawBurnMap } : {}

        const currentBuckets: Record<string, number> = {}
        for (const g of usage.command?.data?.groups ?? []) {
          for (const b of g.buckets ?? []) {
            if (!b.disabled && typeof b.remaining_fraction === 'number') {
              currentBuckets[b.id] = Number((b.remaining_fraction * 100).toFixed(4))
            }
          }
        }

        const prev = history[history.length - 1]
        if (prev && activeModel) {
          const dtHours = (nowMs - prev.ts) / 3_600_000
          if (dtHours > 1 / 120 && dtHours < 2) {
            const isGemModel = classifyModelGroup(activeModel) === 'gemini'
            const targetBucket = isGemModel ? 'gemini-5h' : '3p-5h'
            const prevVal = prev.buckets[targetBucket]
            const currVal = currentBuckets[targetBucket]
            if (typeof prevVal === 'number' && typeof currVal === 'number' && prevVal > currVal) {
              const entry = modelBurnMap[activeModel] ?? {
                totalPctDropped: 0,
                totalHours: 0,
                samples: 0,
              }
              entry.totalPctDropped += prevVal - currVal
              entry.totalHours += dtHours
              entry.samples += 1
              modelBurnMap[activeModel] = entry
              await orca.storage.set(MODEL_BURN_KEY, modelBurnMap)
            }
          }
        }

        if (Object.keys(currentBuckets).length > 0) {
          history.push({ ts: nowMs, buckets: currentBuckets })
          await orca.storage.set(HISTORY_KEY, history.slice(-MAX_HISTORY_POINTS))
        }

        const snapshot = buildQuotaSnapshot({
          usage,
          allModels,
          history,
          modelBurnMap,
          activeModel,
          nowMs,
        })
        lastSnapshot = snapshot
        orca.panels.post('quota.updated', snapshot)
        return snapshot
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        const errorSnapshot: QuotaSnapshot = lastSnapshot
          ? { ...lastSnapshot, error: message }
          : {
              updatedAt: new Date(nowMs).toISOString(),
              groups: [],
              modelBurnStats: [],
              activeModel,
              error: message,
            }
        orca.panels.post('quota.updated', errorSnapshot)
        return errorSnapshot
      } finally {
        refreshInFlight = null
      }
    })()
    return refreshInFlight
  }

  orca.events.on('agent.status.changed', (payload: unknown) => {
    const record = payload as { model?: string; agent?: string } | null
    if (record && typeof record.model === 'string' && record.model.trim()) {
      activeModel = record.model.trim()
    }
  })

  orca.panels.handle('quota.get', async () => {
    if (lastSnapshot && Date.now() - Date.parse(lastSnapshot.updatedAt) < 15_000) {
      return lastSnapshot
    }
    return refresh()
  })

  orca.panels.handle('quota.refresh', async () => refresh())

  const timer = setInterval(() => {
    void refresh()
  }, POLL_INTERVAL_MS)
  timer.unref?.()
}
