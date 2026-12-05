export type StatusLevel = 'Normal' | 'Warning' | 'Danger'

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

export interface QuotaSnapshot {
  updatedAt: string
  groups: GroupQuota[]
  modelBurnStats: ModelBurnStat[]
  activeModel: string | null
  error: string | null
}

export {}

declare module 'orca' {
  interface PluginRequests {
    'quota.get': { output: QuotaSnapshot }
    'quota.refresh': { output: QuotaSnapshot }
  }
  interface PluginPanelEvents {
    'quota.updated': QuotaSnapshot
  }
}
