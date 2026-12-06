export type StatusLevel = 'Normal' | 'Warning' | 'Danger'
export type EnforcementMode = 'off' | 'advise' | 'auto'
export type BurnTier = 'low' | 'medium' | 'high'

export interface BucketQuota {
  id: string
  name: string
  window: 'weekly' | '5h' | 'other'
  remainingPct: number
  resetTime: string | null
  resetInSeconds: number | null
  disabled: boolean
  burnRatePctPerHour: number | null
  estEmptyInSeconds: number | null
}

export interface GroupQuota {
  id: string
  name: string
  status: StatusLevel
  effectivePct: number
  weekly: BucketQuota | null
  fiveHour: BucketQuota | null
  models: string[]
}

export interface ModelBurnStat {
  model: string
  avgPctPerHour: number
  samples: number
  totalMinutes: number
}

export interface ModelTierEntry {
  modelId: string
  displayName: string
  group: 'gemini' | 'other'
  tier: BurnTier
  source: 'observed' | 'default'
  avgPctPerHour: number | null
  samples: number
}

export interface PolicyState {
  enforcementMode: EnforcementMode
  warningThresholdPct: number
  dangerThresholdPct: number
}

export interface AdvisoryNotice {
  ts: string
  hook: 'agent.launch.before' | 'agent.prompt.before'
  action: 'advised' | 'downgraded' | 'paused'
  message: string
}

export interface PausedGroup {
  groupId: string
  name: string
  resetTime: string | null
}

export interface SelectModelInput {
  role?: string
  tier?: BurnTier
  preferredGroup?: 'gemini' | 'other'
  allowDowngrade?: boolean
}

export interface SelectModelResult {
  selectedModel: string | null
  displayName: string | null
  group: 'gemini' | 'other' | null
  requestedTier: BurnTier
  effectiveTier: BurnTier | null
  downgradedReason: string | null
  exhausted: boolean
}

export interface QuotaSnapshot {
  updatedAt: string
  groups: GroupQuota[]
  modelBurnStats: ModelBurnStat[]
  modelTiers: ModelTierEntry[]
  activeModel: string | null
  policy: PolicyState
  policyScope?: 'global' | 'project'
  focusedWorkspaceName?: string | null
  advisories: AdvisoryNotice[]
  pausedGroups: PausedGroup[]
  resetNotices: string[]
  error: string | null
}

export {}

declare module 'orca' {
  interface PluginRequests {
    'quota.get': { output: QuotaSnapshot }
    'quota.refresh': { output: QuotaSnapshot }
    'quota.setPolicy': {
      input: Partial<Omit<PolicyState, 'enforcementMode'>> & { enforcementMode?: EnforcementMode | 'default' }
      output: QuotaSnapshot
    }
    'quota.selectModel': { input: SelectModelInput; output: SelectModelResult }
  }
  interface PluginPanelEvents {
    'quota.updated': QuotaSnapshot
    'quota.resetDetected': { groupId: string; name: string }
  }
}
