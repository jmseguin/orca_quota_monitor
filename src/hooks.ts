import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AdvisoryNotice,
  BurnTier,
  EnforcementMode,
  GroupQuota,
  PausedGroup,
  PolicyState,
  QuotaSnapshot,
} from './protocol'
import { classifyModelGroup, defaultTierForModel, selectModel, shouldStepDownGroup, stepDownTier } from './tiers'

export function readProjectPolicy(workspacePath: string | null | undefined, fallback: PolicyState): PolicyState {
  if (!workspacePath) return fallback
  const file = join(workspacePath, '.agents', 'quota-policy.json')
  if (!existsSync(file)) return fallback
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<PolicyState>
    const mode: EnforcementMode =
      raw.enforcementMode === 'auto' || raw.enforcementMode === 'advise' || raw.enforcementMode === 'off'
        ? raw.enforcementMode
        : fallback.enforcementMode
    return {
      enforcementMode: mode,
      warningThresholdPct:
        typeof raw.warningThresholdPct === 'number' ? raw.warningThresholdPct : fallback.warningThresholdPct,
      dangerThresholdPct:
        typeof raw.dangerThresholdPct === 'number' ? raw.dangerThresholdPct : fallback.dangerThresholdPct,
    }
  } catch {
    return fallback
  }
}

export interface LaunchEventInput {
  agent: string
  command: string
}

export interface PromptEventInput {
  agent: string | null
  prompt: string
  inputKind: 'driving' | 'orchestration' | 'launch'
}

export type LaunchDecision =
  | { kind: 'pass' }
  | { kind: 'advise'; advisory: AdvisoryNotice }
  | { kind: 'rewrite'; command: string; advisory: AdvisoryNotice }
  | { kind: 'deny'; reason: string; pausedGroup: PausedGroup; advisory: AdvisoryNotice }

export type PromptDecision =
  | { kind: 'pass' }
  | { kind: 'rewrite'; prompt: string }
  | { kind: 'deny'; reason: string; advisory: AdvisoryNotice }

export function isAntigravityAgent(agent: string | null | undefined, command = ''): boolean {
  const a = (agent ?? '').toLowerCase()
  if (a.includes('antigravity') || a === 'agy') return true
  return /(?:^|\s|\/)agy(?:\s|$)/.test(command)
}

export function extractModelFromCommand(command: string): string | null {
  const eqMatch = command.match(/--model=(?:"([^"]+)"|'([^']+)'|(\S+))/)
  if (eqMatch) return eqMatch[1] ?? eqMatch[2] ?? eqMatch[3] ?? null
  const spMatch = command.match(/--model\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)
  if (spMatch) return spMatch[1] ?? spMatch[2] ?? spMatch[3] ?? null
  return null
}

export function rewriteModelInCommand(command: string, newModel: string): string {
  const quoted = /\s/.test(newModel) ? `"${newModel}"` : newModel
  if (/--model=(?:"[^"]+"|'[^']+'|\S+)/.test(command)) {
    return command.replace(/--model=(?:"[^"]+"|'[^']+'|\S+)/, `--model=${quoted}`)
  }
  if (/--model\s+(?:"[^"]+"|'[^']+'|\S+)/.test(command)) {
    return command.replace(/--model\s+(?:"[^"]+"|'[^']+'|\S+)/, `--model ${quoted}`)
  }
  return `${command.trimEnd()} --model ${quoted}`
}

function findGroup(groups: GroupQuota[], key: 'gemini' | 'other'): GroupQuota | undefined {
  return groups.find((g) => (key === 'gemini' ? g.name.toLowerCase().includes('gemini') : !g.name.toLowerCase().includes('gemini')))
}

function formatResetHint(group: GroupQuota): string {
  const secs = group.weekly?.resetInSeconds ?? group.fiveHour?.resetInSeconds
  if (secs === null || secs === undefined) return 'next reset'
  const h = Math.floor(secs / 3600)
  const m = Math.floor((secs % 3600) / 60)
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

export function evaluateLaunchHook(
  snapshot: QuotaSnapshot | null,
  event: LaunchEventInput,
  nowIso: string = new Date().toISOString(),
  policyOverride?: PolicyState | null,
): LaunchDecision {
  if (!snapshot || snapshot.groups.length === 0) return { kind: 'pass' }
  const mode = (policyOverride ?? snapshot.policy).enforcementMode
  if (mode === 'off') return { kind: 'pass' }
  if (!isAntigravityAgent(event.agent, event.command)) return { kind: 'pass' }

  const explicitModel = extractModelFromCommand(event.command)
  const targetGroupKey = explicitModel ? classifyModelGroup(explicitModel) : 'gemini'
  const group = findGroup(snapshot.groups, targetGroupKey) ?? snapshot.groups[0]
  if (!group) return { kind: 'pass' }

  if (group.status === 'Danger') {
    const resetHint = formatResetHint(group)
    const msg = `Quota Danger (${group.effectivePct.toFixed(2)}%) for ${group.name}. Resets in ${resetHint}.`
    if (mode === 'auto') {
      return {
        kind: 'deny',
        reason: `${msg} Automated launch paused to preserve reserve buffer.`,
        pausedGroup: {
          groupId: group.id,
          name: group.name,
          resetTime: group.weekly?.resetTime ?? group.fiveHour?.resetTime ?? null,
        },
        advisory: { ts: nowIso, hook: 'agent.launch.before', action: 'paused', message: msg },
      }
    }
    return {
      kind: 'advise',
      advisory: { ts: nowIso, hook: 'agent.launch.before', action: 'advised', message: `${msg} Consider pausing or switching to Advise/Auto.` },
    }
  }

  if (shouldStepDownGroup(group)) {
    const baseTier: BurnTier = explicitModel ? defaultTierForModel(explicitModel) : 'medium'
    const steppedTier = stepDownTier(baseTier)
    const pick = selectModel({
      groups: snapshot.groups,
      modelTiers: snapshot.modelTiers,
      input: { tier: steppedTier, preferredGroup: targetGroupKey, allowDowngrade: false },
    })

    if (mode === 'auto' && pick.selectedModel && pick.selectedModel !== explicitModel) {
      const nextCmd = rewriteModelInCommand(event.command, pick.selectedModel)
      const msg = `${group.name} in ${group.status} (${group.effectivePct.toFixed(2)}%); stepped down to ${pick.displayName ?? pick.selectedModel}.`
      return {
        kind: 'rewrite',
        command: nextCmd,
        advisory: { ts: nowIso, hook: 'agent.launch.before', action: 'downgraded', message: msg },
      }
    }

    const msg = `${group.name} in ${group.status} (${group.effectivePct.toFixed(2)}%) or runway < reset; recommend ${pick.displayName ?? 'low-burn model'}.`
    return {
      kind: 'advise',
      advisory: { ts: nowIso, hook: 'agent.launch.before', action: 'advised', message: msg },
    }
  }

  return { kind: 'pass' }
}

export function evaluatePromptHook(
  snapshot: QuotaSnapshot | null,
  event: PromptEventInput,
  nowIso: string = new Date().toISOString(),
  policyOverride?: PolicyState | null,
): PromptDecision {
  if (!snapshot || snapshot.groups.length === 0) return { kind: 'pass' }
  const mode = (policyOverride ?? snapshot.policy).enforcementMode
  if (mode === 'off') return { kind: 'pass' }
  if (!isAntigravityAgent(event.agent)) return { kind: 'pass' }
  if (event.inputKind === 'driving') return { kind: 'pass' }

  const gemGroup = findGroup(snapshot.groups, 'gemini')
  if (mode === 'auto' && gemGroup?.status === 'Danger') {
    const resetHint = formatResetHint(gemGroup)
    const msg = `Quota Danger (${gemGroup.effectivePct.toFixed(2)}%) for ${gemGroup.name}; resets in ${resetHint}.`
    return {
      kind: 'deny',
      reason: `${msg} Automated prompt paused to preserve reserve buffer.`,
      advisory: { ts: nowIso, hook: 'agent.prompt.before', action: 'paused', message: msg },
    }
  }

  const lowPick = selectModel({ groups: snapshot.groups, modelTiers: snapshot.modelTiers, input: { tier: 'low' } })
  const medPick = selectModel({ groups: snapshot.groups, modelTiers: snapshot.modelTiers, input: { tier: 'medium' } })
  const highPick = selectModel({ groups: snapshot.groups, modelTiers: snapshot.modelTiers, input: { tier: 'high' } })

  const statusSummary = snapshot.groups
    .map((g) => `${g.name}: ${g.status} (${g.effectivePct.toFixed(2)}%)`)
    .join(' | ')
  const tierLine = `Recommended models (primary & subagents) -> low: ${lowPick.selectedModel ?? 'none'}, medium: ${medPick.selectedModel ?? 'none'}, high: ${highPick.selectedModel ?? 'none'}`
  const footer = `\n\n[Quota Context] ${statusSummary}\n${tierLine}`

  if (event.prompt.includes('[Quota Context]')) return { kind: 'pass' }
  return { kind: 'rewrite', prompt: `${event.prompt}${footer}` }
}
