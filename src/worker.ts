import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { evaluateLaunchHook, evaluatePromptHook, readProjectPolicy } from './hooks'
import type {
  AdvisoryNotice,
  BucketQuota,
  EnforcementMode,
  GroupQuota,
  ModelBurnStat,
  PausedGroup,
  PolicyState,
  QuotaSnapshot,
  StatusLevel,
} from './protocol'
import { calibrateModelTiers, classifyModelGroup, selectModel, type ParsedModelItem } from './tiers'

const execFileAsync = promisify(execFile)

const HISTORY_KEY = 'quota_history_v1'
const MODEL_BURN_KEY = 'model_burn_stats_v1'
const PAUSED_GROUPS_KEY = 'paused_groups_v1'
const LAST_SNAPSHOT_KEY = 'last_snapshot_v1'
const MAX_HISTORY_POINTS = 500
const MAX_ADVISORIES = 10
const POLL_INTERVAL_MS = 60_000
const MODELS_CACHE_MS = 10 * 60_000
const DEFAULT_BURN_MIRROR_PATH = join(homedir(), '.cache', 'antigravity-quota-monitor', 'burn-stats.json')

export interface HistoryPoint {
  ts: number
  buckets: Record<string, number>
}

interface StoredModelBurn {
  totalPctDropped: number
  totalHours: number
  samples: number
}

export function statusForPct(pct: number, warningPct = 20, dangerPct = 5): StatusLevel {
  if (pct > warningPct) return 'Normal'
  if (pct > dangerPct) return 'Warning'
  return 'Danger'
}

export function parseResetSeconds(resetTime: string | null | undefined, nowMs: number): number | null {
  if (!resetTime) return null
  const parsed = Date.parse(resetTime)
  if (Number.isNaN(parsed)) return null
  return Math.max(0, Math.round((parsed - nowMs) / 1000))
}

export function parseAgyModelItems(stdout: string): ParsedModelItem[] {
  const items: ParsedModelItem[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/^[\r\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]+/, '').trim()
    if (!line || line.startsWith('Fetching available models')) continue
    const match = line.match(/^([a-z0-9][a-z0-9._-]+)(?:\t|\s{2,})(.+)$/i)
    const id = match ? match[1].trim() : line
    const displayName = match ? match[2].trim() : line
    if (displayName && !seen.has(displayName)) {
      seen.add(displayName)
      items.push({ id, displayName })
    }
  }
  return items
}

export function parseAgyModels(stdout: string): string[] {
  return parseAgyModelItems(stdout).map((m) => m.displayName)
}

function parseDescriptionModels(description: string | undefined): ParsedModelItem[] {
  if (!description) return []
  const idx = description.indexOf(':')
  if (idx === -1) return []
  return description
    .slice(idx + 1)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((name) => ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), displayName: name }))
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
  allModels: Array<string | ParsedModelItem>
  history: HistoryPoint[]
  modelBurnMap: Record<string, StoredModelBurn>
  activeModel: string | null
  policy?: PolicyState
  policyScope?: 'global' | 'project'
  focusedWorkspaceName?: string | null
  advisories?: AdvisoryNotice[]
  pausedGroups?: PausedGroup[]
  resetNotices?: string[]
  nowMs?: number
}): QuotaSnapshot {
  const nowMs = params.nowMs ?? Date.now()
  const policy: PolicyState = params.policy ?? {
    enforcementMode: 'off',
    warningThresholdPct: 20,
    dangerThresholdPct: 5,
  }
  const rawGroups = params.usage.command?.data?.groups ?? []
  const normalizedModels: ParsedModelItem[] = params.allModels.map((m) =>
    typeof m === 'string' ? { id: m, displayName: m } : m,
  )

  const geminiModels = normalizedModels.filter((m) => classifyModelGroup(`${m.id} ${m.displayName}`) === 'gemini')
  const otherModels = normalizedModels.filter((m) => classifyModelGroup(`${m.id} ${m.displayName}`) === 'other')

  const fallbackDescItems: ParsedModelItem[] = []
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

    const descItems = parseDescriptionModels(g.description)
    const groupItems = isGemini
      ? geminiModels.length > 0
        ? geminiModels
        : descItems
      : otherModels.length > 0
        ? otherModels
        : descItems
    if (normalizedModels.length === 0) fallbackDescItems.push(...groupItems)

    return {
      id: isGemini ? 'gemini' : `group-${idx}`,
      name: g.name,
      status: statusForPct(effectivePct, policy.warningThresholdPct, policy.dangerThresholdPct),
      effectivePct,
      weekly,
      fiveHour,
      models: groupItems.map((m) => m.displayName),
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

  const tierInput = normalizedModels.length > 0 ? normalizedModels : fallbackDescItems
  const modelTiers = calibrateModelTiers(tierInput, modelBurnStats)

  return {
    updatedAt: new Date(nowMs).toISOString(),
    groups,
    modelBurnStats,
    modelTiers,
    activeModel: params.activeModel,
    policy,
    policyScope: params.policyScope ?? 'global',
    focusedWorkspaceName: params.focusedWorkspaceName ?? null,
    advisories: params.advisories ?? [],
    pausedGroups: params.pausedGroups ?? [],
    resetNotices: params.resetNotices ?? [],
    error: null,
  }
}

async function mirrorBurnStatsToDisk(stats: ModelBurnStat[], tiers: QuotaSnapshot['modelTiers']): Promise<void> {
  const target = process.env.AGY_BURN_MIRROR_PATH || DEFAULT_BURN_MIRROR_PATH
  try {
    await mkdir(dirname(target), { recursive: true })
    const tmp = `${target}.${process.pid}.tmp`
    await writeFile(
      tmp,
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), modelBurnStats: stats, modelTiers: tiers }, null, 2),
      'utf8',
    )
    await rename(tmp, target)
  } catch {
    // Non-fatal mirror error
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
  let cachedModels: ParsedModelItem[] = []
  let modelsFetchedAt = 0
  let activeModel: string | null = null
  let lastSnapshot: QuotaSnapshot | null = null
  let refreshInFlight: Promise<QuotaSnapshot> | null = null
  const advisories: AdvisoryNotice[] = []
  let pausedGroups: PausedGroup[] = []
  const resetNotices: string[] = []
  const workspacePaths = new Map<string, string>()
  const terminalWorkspace = new Map<string, string>()
  let focusedWorkspaceId: string | null = null
  let focusedWorkspaceName: string | null = null

  function resolveWorkspacePath(wsId: string | null | undefined): string | undefined {
    if (!wsId) return undefined
    const cached = workspacePaths.get(wsId)
    if (cached) return cached
    const sepIdx = wsId.indexOf('::/')
    if (sepIdx !== -1) {
      const extracted = wsId.slice(sepIdx + 2)
      if (existsSync(extracted)) {
        workspacePaths.set(wsId, extracted)
        return extracted
      }
    }
    return undefined
  }

  async function syncWorkspaces(): Promise<void> {
    if (orca.host.has('workspace.list')) {
      try {
        const res = (await orca.host.call('workspace.list')) as {
          workspaces?: Array<{ id: string; path: string; projectId?: string | null }>
        }
        for (const ws of res?.workspaces ?? []) {
          if (ws.id && ws.path) workspacePaths.set(ws.id, ws.path)
          if (ws.projectId && ws.path) workspacePaths.set(`${ws.projectId}::${ws.path}`, ws.path)
        }
      } catch {
        // Non-fatal
      }
    }
    if (!focusedWorkspaceId && orca.host.has('workspace.readContext')) {
      try {
        const ctx = (await orca.host.call('workspace.readContext')) as {
          workspaceId?: string
          displayName?: string
        } | null
        if (ctx?.workspaceId) {
          focusedWorkspaceId = ctx.workspaceId
          focusedWorkspaceName = ctx.displayName ?? null
        }
      } catch {
        // Non-fatal
      }
    }
  }
  void syncWorkspaces()

  async function resolveFocusedPolicy(): Promise<{
    globalPolicy: PolicyState
    effectivePolicy: PolicyState
    policyScope: 'global' | 'project'
    wsPath: string | undefined
  }> {
    const globalPolicy = await readPolicy()
    const wsPath = resolveWorkspacePath(focusedWorkspaceId)
    const hasProjectFile = Boolean(wsPath && existsSync(join(wsPath, '.agents', 'quota-policy.json')))
    const effectivePolicy = readProjectPolicy(wsPath, globalPolicy)
    return {
      globalPolicy,
      effectivePolicy,
      policyScope: hasProjectFile ? 'project' : 'global',
      wsPath,
    }
  }

  async function pushFocusedPolicyUpdate(): Promise<void> {
    if (!lastSnapshot) return
    const { effectivePolicy, policyScope } = await resolveFocusedPolicy()
    const updatedGroups = lastSnapshot.groups.map((g) => ({
      ...g,
      status: statusForPct(g.effectivePct, effectivePolicy.warningThresholdPct, effectivePolicy.dangerThresholdPct),
    }))
    lastSnapshot = {
      ...lastSnapshot,
      groups: updatedGroups,
      policy: effectivePolicy,
      policyScope,
      focusedWorkspaceName,
    }
    orca.panels.post('quota.updated', lastSnapshot)
  }

  function recordAdvisory(notice: AdvisoryNotice): void {
    advisories.unshift(notice)
    if (advisories.length > MAX_ADVISORIES) advisories.length = MAX_ADVISORIES
    if (lastSnapshot) {
      lastSnapshot = { ...lastSnapshot, advisories: [...advisories], pausedGroups: [...pausedGroups] }
      orca.panels.post('quota.updated', lastSnapshot)
    }
  }

  async function readPolicy(): Promise<PolicyState> {
    try {
      const modeRaw = await orca.settings.get('enforcementMode')
      const warnRaw = await orca.settings.get('warningThresholdPct')
      const dangerRaw = await orca.settings.get('dangerThresholdPct')
      const mode: EnforcementMode =
        modeRaw === 'auto' || modeRaw === 'advise' || modeRaw === 'off' ? modeRaw : 'off'
      return {
        enforcementMode: mode,
        warningThresholdPct: typeof warnRaw === 'number' ? warnRaw : 20,
        dangerThresholdPct: typeof dangerRaw === 'number' ? dangerRaw : 5,
      }
    } catch {
      return { enforcementMode: 'off', warningThresholdPct: 20, dangerThresholdPct: 5 }
    }
  }

  async function getModels(): Promise<ParsedModelItem[]> {
    if (cachedModels.length > 0 && Date.now() - modelsFetchedAt < MODELS_CACHE_MS) {
      return cachedModels
    }
    try {
      const stdout = await runAgyCommand(['models'])
      const parsed = parseAgyModelItems(stdout)
      if (parsed.length > 0) {
        cachedModels = parsed
        modelsFetchedAt = Date.now()
      }
    } catch {
      // Fall back to group descriptions
    }
    return cachedModels
  }

  async function refresh(): Promise<QuotaSnapshot> {
    if (refreshInFlight) return refreshInFlight
    refreshInFlight = (async () => {
      const nowMs = Date.now()
      const { effectivePolicy: policy, policyScope } = await resolveFocusedPolicy()
      try {
        const [usageRaw, allModels] = await Promise.all([
          runAgyCommand(['usage', '--json']),
          getModels(),
        ])
        const usage = JSON.parse(usageRaw) as RawAgyUsage

        const rawHistory = (await orca.storage.get(HISTORY_KEY)) as HistoryPoint[] | undefined
        const history: HistoryPoint[] = Array.isArray(rawHistory) ? rawHistory.slice(-MAX_HISTORY_POINTS) : []

        const rawBurnMap = (await orca.storage.get(MODEL_BURN_KEY)) as Record<string, StoredModelBurn> | undefined
        const modelBurnMap: Record<string, StoredModelBurn> =
          rawBurnMap && typeof rawBurnMap === 'object' ? { ...rawBurnMap } : {}

        const rawPaused = (await orca.storage.get(PAUSED_GROUPS_KEY)) as PausedGroup[] | undefined
        if (Array.isArray(rawPaused)) pausedGroups = rawPaused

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
            const targetBucket = classifyModelGroup(activeModel) === 'gemini' ? 'gemini-5h' : '3p-5h'
            const prevVal = prev.buckets[targetBucket]
            const currVal = currentBuckets[targetBucket]
            if (typeof prevVal === 'number' && typeof currVal === 'number' && prevVal > currVal) {
              const entry = modelBurnMap[activeModel] ?? { totalPctDropped: 0, totalHours: 0, samples: 0 }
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
          policy,
          policyScope,
          focusedWorkspaceName,
          advisories: [...advisories],
          pausedGroups: [...pausedGroups],
          resetNotices: [...resetNotices],
          nowMs,
        })

        // Detect quota resets for previously paused groups
        const stillPaused: PausedGroup[] = []
        for (const pg of pausedGroups) {
          const match = snapshot.groups.find((g) => g.id === pg.groupId)
          if (match && match.effectivePct > policy.dangerThresholdPct) {
            const msg = `${match.name} quota refreshed (${match.effectivePct.toFixed(2)}%); ready to resume.`
            resetNotices.unshift(msg)
            if (resetNotices.length > 5) resetNotices.length = 5
            orca.log(msg)
            orca.panels.post('quota.resetDetected', { groupId: match.id, name: match.name })
          } else {
            stillPaused.push(pg)
          }
        }
        if (stillPaused.length !== pausedGroups.length) {
          pausedGroups = stillPaused
          snapshot.pausedGroups = [...pausedGroups]
          snapshot.resetNotices = [...resetNotices]
          await orca.storage.set(PAUSED_GROUPS_KEY, pausedGroups)
        }

        void mirrorBurnStatsToDisk(snapshot.modelBurnStats, snapshot.modelTiers)
        lastSnapshot = snapshot
        await orca.storage.set(LAST_SNAPSHOT_KEY, snapshot)
        orca.panels.post('quota.updated', snapshot)
        return snapshot
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        const errorSnapshot: QuotaSnapshot = lastSnapshot
          ? { ...lastSnapshot, policy, error: message }
          : {
              updatedAt: new Date(nowMs).toISOString(),
              groups: [],
              modelBurnStats: [],
              modelTiers: [],
              activeModel,
              policy,
              advisories: [...advisories],
              pausedGroups: [...pausedGroups],
              resetNotices: [...resetNotices],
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

  orca.events.on('workspace.changed', (payload) => {
    const wsId = payload?.context?.workspaceId ?? null
    focusedWorkspaceId = wsId
    focusedWorkspaceName = payload?.context?.displayName ?? null
    if (wsId && !workspacePaths.has(wsId)) {
      void syncWorkspaces().then(() => pushFocusedPolicyUpdate())
    } else {
      void pushFocusedPolicyUpdate()
    }
  })

  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (event.terminalId && event.workspaceId) {
      terminalWorkspace.set(event.terminalId, event.workspaceId)
    }
    if (event.workspaceId && !resolveWorkspacePath(event.workspaceId)) {
      await syncWorkspaces()
    }
    const wsPath = resolveWorkspacePath(event.workspaceId)
    const effectivePolicy = lastSnapshot ? readProjectPolicy(wsPath, lastSnapshot.policy) : undefined
    const decision = evaluateLaunchHook(lastSnapshot, event, undefined, effectivePolicy)
    if (decision.kind === 'pass') return next(event)
    if (decision.kind === 'advise') {
      orca.log(`[launch advise] ${decision.advisory.message}`)
      recordAdvisory(decision.advisory)
      return next(event)
    }
    if (decision.kind === 'rewrite') {
      orca.log(`[launch auto-downgrade] ${decision.advisory.message}`)
      recordAdvisory(decision.advisory)
      return next({ ...event, command: decision.command })
    }
    orca.log(`[launch paused] ${decision.reason}`)
    if (!pausedGroups.some((p) => p.groupId === decision.pausedGroup.groupId)) {
      pausedGroups = [...pausedGroups, decision.pausedGroup]
      await orca.storage.set(PAUSED_GROUPS_KEY, pausedGroups)
    }
    recordAdvisory(decision.advisory)
    return { deny: decision.reason }
  })

  orca.hooks.on('agent.prompt.before', (event, next) => {
    const wsId = terminalWorkspace.get(event.terminalId) ?? focusedWorkspaceId
    const wsPath = resolveWorkspacePath(wsId)
    const effectivePolicy = lastSnapshot ? readProjectPolicy(wsPath, lastSnapshot.policy) : undefined
    const decision = evaluatePromptHook(lastSnapshot, event, undefined, effectivePolicy)
    if (decision.kind === 'pass') return next(event)
    if (decision.kind === 'rewrite') {
      return next({ ...event, prompt: decision.prompt })
    }
    orca.log(`[prompt paused] ${decision.reason}`)
    recordAdvisory(decision.advisory)
    return { deny: decision.reason }
  })

  orca.panels.handle('quota.get', async () => {
    if (lastSnapshot && Date.now() - Date.parse(lastSnapshot.updatedAt) < 15_000) {
      return lastSnapshot
    }
    if (!lastSnapshot) {
      const cached = (await orca.storage.get(LAST_SNAPSHOT_KEY)) as QuotaSnapshot | undefined
      if (cached && Array.isArray(cached.groups) && cached.groups.length > 0) {
        lastSnapshot = cached
        void refresh()
        return cached
      }
    }
    return refresh()
  })

  orca.panels.handle('quota.refresh', async () => refresh())

  orca.panels.handle('quota.setPolicy', async (input) => {
    const { globalPolicy, effectivePolicy, policyScope, wsPath } = await resolveFocusedPolicy()
    if (input.enforcementMode === 'default') {
      if (wsPath) {
        await rm(join(wsPath, '.agents', 'quota-policy.json'), { force: true })
      }
    } else {
      const base = policyScope === 'project' ? effectivePolicy : globalPolicy
      const nextMode: EnforcementMode =
        input.enforcementMode === 'auto' || input.enforcementMode === 'advise' || input.enforcementMode === 'off'
          ? input.enforcementMode
          : base.enforcementMode
      const nextPolicy: PolicyState = {
        enforcementMode: nextMode,
        warningThresholdPct:
          typeof input.warningThresholdPct === 'number' ? input.warningThresholdPct : base.warningThresholdPct,
        dangerThresholdPct:
          typeof input.dangerThresholdPct === 'number' ? input.dangerThresholdPct : base.dangerThresholdPct,
      }
      if (wsPath) {
        const dir = join(wsPath, '.agents')
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'quota-policy.json'), JSON.stringify(nextPolicy, null, 2) + '\n', 'utf8')
      } else {
        await orca.settings.set('enforcementMode', nextPolicy.enforcementMode)
        await orca.settings.set('warningThresholdPct', nextPolicy.warningThresholdPct)
        await orca.settings.set('dangerThresholdPct', nextPolicy.dangerThresholdPct)
      }
    }
    if (lastSnapshot) {
      await pushFocusedPolicyUpdate()
      return lastSnapshot
    }
    return refresh()
  })

  orca.panels.handle('quota.selectModel', async (input) => {
    const snap = lastSnapshot ?? (await refresh())
    return selectModel({
      groups: snap.groups,
      modelTiers: snap.modelTiers,
      input,
    })
  })

  orca.commands.register('quota.togglePolicy', async () => {
    const current = await readPolicy()
    const nextMode: EnforcementMode =
      current.enforcementMode === 'off' ? 'advise' : current.enforcementMode === 'advise' ? 'auto' : 'off'
    await orca.settings.set('enforcementMode', nextMode)
    if (lastSnapshot) {
      lastSnapshot = { ...lastSnapshot, policy: { ...current, enforcementMode: nextMode } }
      orca.panels.post('quota.updated', lastSnapshot)
    }
    return `Antigravity Quota Monitor policy: ${nextMode}`
  })

  const timer = setInterval(() => {
    void refresh()
  }, POLL_INTERVAL_MS)
  timer.unref?.()
}
