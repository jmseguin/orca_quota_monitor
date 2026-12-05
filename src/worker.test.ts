import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('parses agy models output and strips ANSI spinners', () => {
  const raw = [
    '\x1b[2K\r⠋ Fetching available models...',
    'gemini-4-hydrogen-medium       Gemini 4 Hydrogen (Medium)',
    'gemini-4-carbon-high           Gemini 4 Carbon (High)',
    'claude-opus-5-5-low            Claude Opus 5.5 (Low)',
  ].join('\n')

  assert.deepEqual(main.parseAgyModels(raw), [
    'Gemini 4 Hydrogen (Medium)',
    'Gemini 4 Carbon (High)',
    'Claude Opus 5.5 (Low)',
  ])
})

test('builds dual-bucket group snapshot with status thresholds and burn rate', () => {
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
    allModels: ['Gemini 4 Hydrogen (Medium)', 'Claude Opus 5.5 (Low)'],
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
  assert.deepEqual(gem.models, ['Gemini 4 Hydrogen (Medium)'])

  const other = snapshot.groups[1]
  assert.equal(other.status, 'Danger')
  assert.equal(other.effectivePct, 0)
  assert.equal(other.fiveHour?.disabled, true)
  assert.deepEqual(other.models, ['Claude Opus 5.5 (Low)'])
})

test('worker activates and handles agent.status.changed without throwing', async () => {
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(main, { host })
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})
