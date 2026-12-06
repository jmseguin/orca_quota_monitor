import type {
  BurnTier,
  GroupQuota,
  ModelBurnStat,
  ModelTierEntry,
  SelectModelInput,
  SelectModelResult,
} from './protocol'

export interface ParsedModelItem {
  id: string
  displayName: string
}

const TIER_ORDER: Record<BurnTier, number> = { low: 0, medium: 1, high: 2 }

export function classifyModelGroup(nameOrId: string): 'gemini' | 'other' {
  const lower = nameOrId.toLowerCase()
  if (lower.includes('gemini') || lower.includes('orchestrator')) return 'gemini'
  return 'other'
}

export function defaultTierForModel(nameOrId: string): BurnTier {
  const lower = nameOrId.toLowerCase()
  if (
    lower.includes('hydrogen') ||
    lower.includes('flash') ||
    lower.includes('lite') ||
    lower.includes('argon')
  ) {
    return 'low'
  }
  if (lower.includes('neon') || lower.includes('opus') || lower.includes('orchestrator')) {
    return 'high'
  }
  if (lower.includes('carbon') || lower.includes('sonnet')) {
    return 'medium'
  }
  return 'medium'
}

export function roleToTier(role?: string, explicitTier?: BurnTier): BurnTier {
  if (explicitTier === 'low' || explicitTier === 'medium' || explicitTier === 'high') {
    return explicitTier
  }
  const r = (role ?? '').toLowerCase().trim()
  if (/(research|doc|search|explore|read|summary|triage)/.test(r)) return 'low'
  if (/(architect|design|plan|review|strategy)/.test(r)) return 'high'
  return 'medium'
}

export function stepDownTier(tier: BurnTier): BurnTier {
  if (tier === 'high') return 'medium'
  return 'low'
}

export function calibrateModelTiers(
  models: ParsedModelItem[],
  burnStats: ModelBurnStat[],
): ModelTierEntry[] {
  const statByName = new Map<string, ModelBurnStat>()
  for (const s of burnStats) {
    statByName.set(s.model.toLowerCase(), s)
  }

  return models.map((m) => {
    const stat = statByName.get(m.displayName.toLowerCase()) ?? statByName.get(m.id.toLowerCase())
    const hasReliableObservation = Boolean(stat && stat.samples >= 3 && stat.totalMinutes >= 5)

    let tier: BurnTier
    if (hasReliableObservation && stat) {
      if (stat.avgPctPerHour < 8) tier = 'low'
      else if (stat.avgPctPerHour <= 25) tier = 'medium'
      else tier = 'high'
    } else {
      tier = defaultTierForModel(`${m.id} ${m.displayName}`)
    }

    return {
      modelId: m.id,
      displayName: m.displayName,
      group: classifyModelGroup(`${m.id} ${m.displayName}`),
      tier,
      source: hasReliableObservation ? 'observed' : 'default',
      avgPctPerHour: stat ? stat.avgPctPerHour : null,
      samples: stat ? stat.samples : 0,
    }
  })
}

export function shouldStepDownGroup(group: GroupQuota | undefined): boolean {
  if (!group) return false
  if (group.status === 'Warning') return true
  for (const b of [group.weekly, group.fiveHour]) {
    if (
      b &&
      !b.disabled &&
      b.estEmptyInSeconds !== null &&
      b.resetInSeconds !== null &&
      b.estEmptyInSeconds < b.resetInSeconds
    ) {
      return true
    }
  }
  return false
}

function effortScore(entry: ModelTierEntry, targetTier: BurnTier): number {
  const lower = `${entry.modelId} ${entry.displayName}`.toLowerCase()
  if (targetTier === 'low') {
    if (lower.includes('(low)') || lower.endsWith('-low')) return 0
    if (lower.includes('(medium)') || lower.endsWith('-medium')) return 1
    return 2
  }
  if (lower.includes('(medium)') || lower.endsWith('-medium')) return 0
  if (lower.includes('(high)') || lower.endsWith('-high')) return 1
  if (lower.includes('(low)') || lower.endsWith('-low')) return 2
  return 3
}

function pickBestCandidate(
  candidates: ModelTierEntry[],
  targetTier: BurnTier,
  preferredGroup: 'gemini' | 'other',
): ModelTierEntry | null {
  if (candidates.length === 0) return null
  const sorted = [...candidates].sort((a, b) => {
    if (a.avgPctPerHour !== null && b.avgPctPerHour !== null && a.avgPctPerHour !== b.avgPctPerHour) {
      return a.avgPctPerHour - b.avgPctPerHour
    }
    if (a.avgPctPerHour !== null && b.avgPctPerHour === null) return -1
    if (a.avgPctPerHour === null && b.avgPctPerHour !== null) return 1
    if (a.group !== b.group) return a.group === preferredGroup ? -1 : 1
    return effortScore(a, targetTier) - effortScore(b, targetTier)
  })
  return sorted[0]
}

export function selectModel(params: {
  groups: GroupQuota[]
  modelTiers: ModelTierEntry[]
  input: SelectModelInput
}): SelectModelResult {
  const requestedTier = roleToTier(params.input.role, params.input.tier)
  const preferredGroup = params.input.preferredGroup ?? 'gemini'
  const allowDowngrade = params.input.allowDowngrade !== false

  const groupMap = new Map<'gemini' | 'other', GroupQuota>()
  for (const g of params.groups) {
    const key: 'gemini' | 'other' = g.name.toLowerCase().includes('gemini') ? 'gemini' : 'other'
    groupMap.set(key, g)
  }

  const primary = groupMap.get(preferredGroup)
  const secondaryKey: 'gemini' | 'other' = preferredGroup === 'gemini' ? 'other' : 'gemini'
  const secondary = groupMap.get(secondaryKey)

  const primaryExhausted = Boolean(primary && primary.status === 'Danger')
  const secondaryExhausted = Boolean(secondary && secondary.status === 'Danger')

  let targetGroup: 'gemini' | 'other' = preferredGroup
  let effectiveTier: BurnTier = requestedTier
  let downgradedReason: string | null = null

  if (!primaryExhausted) {
    if (allowDowngrade && shouldStepDownGroup(primary) && requestedTier !== 'low') {
      effectiveTier = stepDownTier(requestedTier)
      downgradedReason = `${primary?.name ?? 'Primary group'} is in ${primary?.status ?? 'Warning'} or runway < reset; stepped down ${requestedTier} -> ${effectiveTier}.`
    }
    const exact = pickBestCandidate(
      params.modelTiers.filter((m) => m.group === targetGroup && m.tier === effectiveTier),
      effectiveTier,
      preferredGroup,
    )
    if (exact) {
      return {
        selectedModel: exact.modelId,
        displayName: exact.displayName,
        group: exact.group,
        requestedTier,
        effectiveTier,
        downgradedReason,
        exhausted: false,
      }
    }
  }

  // Cross-group fallback only if secondary is healthy and has a model at or below requestedTier
  if (!secondaryExhausted) {
    const fallbackPool = params.modelTiers.filter(
      (m) => m.group === secondaryKey && TIER_ORDER[m.tier] <= TIER_ORDER[requestedTier],
    )
    const fallback = pickBestCandidate(fallbackPool, requestedTier, secondaryKey)
    if (fallback) {
      return {
        selectedModel: fallback.modelId,
        displayName: fallback.displayName,
        group: fallback.group,
        requestedTier,
        effectiveTier: fallback.tier,
        downgradedReason: primaryExhausted
          ? `${primary?.name ?? preferredGroup} is in Danger; routed to healthy ${secondary?.name ?? secondaryKey}.`
          : downgradedReason,
        exhausted: false,
      }
    }
  }

  return {
    selectedModel: null,
    displayName: null,
    group: null,
    requestedTier,
    effectiveTier: null,
    downgradedReason: primaryExhausted
      ? `${primary?.name ?? preferredGroup} is in Danger and no compatible <=${requestedTier} model is available in a healthy group.`
      : 'No matching models available.',
    exhausted: true,
  }
}
