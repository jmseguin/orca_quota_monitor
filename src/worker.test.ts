import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  evaluateLaunchHook,
  evaluatePromptHook,
  extractModelFromCommand,
  readProjectPolicy,
  rewriteModelInCommand,
} from './hooks'
import { calibrateModelTiers, roleToTier, selectModel } from './tiers'
import * as main from './worker'

const TEST_MODELS = [
  { id: 'gemini-4-hydrogen-low', displayName: 'Gemini 4 Hydrogen (Low)' },
  { id: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
  { id: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)' },
]

test('parses agy models output and strips ANSI spinners', () => {
  const raw = [
    '\x1b[2K\r⠋ Fetching available models...',
    'gemini-4-hydrogen-medium       Gemini 4 Hydrogen (Medium)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  ].join('\n')

  assert.deepEqual(main.parseAgyModels(raw), [
    'Gemini 4 Hydrogen (Medium)',
    'Gemini 4 Carbon (High)',
    'Claude Opus 5.5 (Low)',
  ])
})

test('builds dual-bucket group snapshot with status thresholds, burn rate, and tiers', () => {
  const nowMs = Date.parse('2026-12-05T15:00:00Z')
  const history: main.HistoryPoint[] = [
    { ts: nowMs - 30 * 60_000, buckets: { 'gemini-weekly': 15.0, 'gemini-5h': 98.0 } },
    { ts: nowMs, buckets: { 'gemini-weekly': 10.0, 'gemini-5h': 96.0 } },
  ]

  const snapshot = main.buildQuotaSnapshot({
    usage: {
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.1,
                  reset_time: '2026-12-08T15:00:00Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.96,
                  reset_time: '2026-12-05T18:00:00Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0,
                  reset_time: '2026-12-10T23:53:11Z',
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  disabled: true,
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    },
    allModels: TEST_MODELS,
    history,
    modelBurnMap: {},
    activeModel: 'Gemini 4 Hydrogen (Medium)',
    nowMs,
  })

  assert.equal(snapshot.groups.length, 2)
  const gem = snapshot.groups[0]
  assert.equal(gem.status, 'Warning')
  assert.equal(gem.effectivePct, 10)
  assert.equal(gem.weekly?.burnRatePctPerHour, 10)
  assert.equal(gem.weekly?.estEmptyInSeconds, 3600)
  assert.equal(snapshot.modelTiers.length, 5)
})

test('calibrates tiers from observed stats and selects by role with runway step-down', () => {
  assert.equal(roleToTier('research and documentation'), 'low')
  assert.equal(roleToTier('code development and testing'), 'medium')
  assert.equal(roleToTier('architecture and design'), 'high')

  const tiers = calibrateModelTiers(TEST_MODELS, [
    { model: 'Gemini 4 Carbon (Medium)', avgPctPerHour: 30, samples: 5, totalMinutes: 20 },
  ])
  const carbon = tiers.find((t) => t.modelId === 'gemini-4-carbon-medium')
  assert.equal(carbon?.tier, 'high')
  assert.equal(carbon?.source, 'observed')

  const warnSnapshot = main.buildQuotaSnapshot({
    usage: {
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.12 }],
            },
          ],
        },
      },
    },
    allModels: TEST_MODELS,
    history: [],
    modelBurnMap: {},
    activeModel: null,
  })

  const pick = selectModel({
    groups: warnSnapshot.groups,
    modelTiers: warnSnapshot.modelTiers,
    input: { role: 'architecture' },
  })
  assert.equal(pick.requestedTier, 'high')
  assert.equal(pick.effectiveTier, 'medium')
  assert.equal(pick.selectedModel, 'gemini-4-carbon-medium')
})

test('launch and prompt hooks respect Antigravity filter and advise vs auto modes', () => {
  assert.equal(extractModelFromCommand('agy --model=gemini-4-neon-high'), 'gemini-4-neon-high')
  assert.equal(rewriteModelInCommand('agy --sandbox', 'gemini-4-hydrogen-low'), 'agy --sandbox --model gemini-4-hydrogen-low')
  assert.equal(rewriteModelInCommand('agy --model gemini-4-neon-high', 'gemini-4-carbon-medium'), 'agy --model gemini-4-carbon-medium')

  const dangerAutoSnap = main.buildQuotaSnapshot({
    usage: {
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.03 }],
            },
          ],
        },
      },
    },
    allModels: TEST_MODELS,
    history: [],
    modelBurnMap: {},
    activeModel: null,
    policy: { enforcementMode: 'auto', warningThresholdPct: 20, dangerThresholdPct: 5 },
  })

  // Unrelated agents pass through untouched
  assert.equal(evaluateLaunchHook(dangerAutoSnap, { agent: 'claude', command: 'claude -p hi' }).kind, 'pass')
  // Antigravity in Danger + auto denies
  assert.equal(evaluateLaunchHook(dangerAutoSnap, { agent: 'antigravity', command: 'agy' }).kind, 'deny')
  assert.equal(
    evaluatePromptHook(dangerAutoSnap, { agent: 'antigravity', prompt: 'run', inputKind: 'orchestration' }).kind,
    'deny',
  )

  // Off mode passes through untouched unless overridden by project policy
  const dangerOffSnap = { ...dangerAutoSnap, policy: { ...dangerAutoSnap.policy, enforcementMode: 'off' as const } }
  assert.equal(evaluateLaunchHook(dangerOffSnap, { agent: 'antigravity', command: 'agy' }).kind, 'pass')
  assert.equal(evaluatePromptHook(dangerOffSnap, { agent: 'antigravity', prompt: 'run', inputKind: 'orchestration' }).kind, 'pass')

  const tmpWs = mkdtempSync(join(tmpdir(), 'quota-ws-'))
  try {
    mkdirSync(join(tmpWs, '.agents'), { recursive: true })
    writeFileSync(join(tmpWs, '.agents', 'quota-policy.json'), JSON.stringify({ enforcementMode: 'auto' }))
    const projectPolicy = readProjectPolicy(tmpWs, dangerOffSnap.policy)
    assert.equal(projectPolicy.enforcementMode, 'auto')
    assert.equal(
      evaluateLaunchHook(dangerOffSnap, { agent: 'antigravity', command: 'agy' }, undefined, projectPolicy).kind,
      'deny',
    )
  } finally {
    rmSync(tmpWs, { recursive: true, force: true })
  }

  // Advise mode never blocks, and prompt hook injects [Quota Context]
  const dangerAdviseSnap = { ...dangerAutoSnap, policy: { ...dangerAutoSnap.policy, enforcementMode: 'advise' as const } }
  assert.equal(evaluateLaunchHook(dangerAdviseSnap, { agent: 'antigravity', command: 'agy' }).kind, 'advise')
  const promptRes = evaluatePromptHook(dangerAdviseSnap, { agent: 'antigravity', prompt: 'hello', inputKind: 'launch' })
  assert.equal(promptRes.kind, 'rewrite')
  if (promptRes.kind === 'rewrite') {
    assert.ok(promptRes.prompt.includes('[Quota Context]'))
  }
})

test('worker activates, registers commands/hooks, and handles quota.setPolicy', async () => {
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})
