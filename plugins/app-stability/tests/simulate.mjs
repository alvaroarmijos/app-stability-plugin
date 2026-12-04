// Runs workflows/monitor.js against stub agents, so its control flow can be checked
// without Firebase, GitHub or a model. Run: node plugins/app-stability/tests/simulate.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs
  .readFileSync(path.join(here, '..', 'workflows', 'monitor.js'), 'utf8')
  .replace(/^export const meta/m, 'const meta')

// Fixture: i1 new, i2 has an open PR, i3 fixed by a merged PR, i4 regressed after a merged PR,
// i5 already reported in an open GitHub issue, i6 an old issue trending on one version.
// i1 is reported twice (fresh query + duplicate).
const STATUS = { i1: 'no_existing_work', i2: 'pr_open', i3: 'pr_merged', i4: 'pr_merged', i5: 'issue_open', i6: 'no_existing_work' }
const SIGNALS = { i4: ['SIGNAL_REGRESSED'], i6: ['TRENDING'] }
const TREND = '5.12.3 (5496): 15 events in the last 24h vs 0 in the previous 7 days'
const HIGH = new Set(['i1', 'i5'])

// extra: issues added to the fixture, keyed by id: { versions, trace, errorType, confidence, handled: { commit, version } }
async function run(argv, { stack = 'flutter', mcpUnavailable = false, firebaseAuth = 'not_logged_in', extra = {} } = {}) {
  const calls = []
  const prompts = {}
  const agent = async (prompt, opts = {}) => {
    const label = opts.label || opts.phase
    calls.push(label)
    prompts[label] = prompt
    const id = label.split(':')[1]
    if (opts.phase === 'Discover') {
      if (mcpUnavailable) return { mcp_unavailable: true, firebase_auth: firebaseAuth, stack: '', apps: [], issues: [], message: 'cli error' }
      return {
        mcp_unavailable: false,
        stack,
        stack_vars: { flutter_cmd: 'fvm flutter', package_name: 'my_app' },
        base_ref: 'origin/develop',
        current_version: '5.21.8',
        apps: [{ package_id: 'com.example', app_id: '1:1:android:x', platform: 'android' }],
        issues: ['i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i1', ...Object.keys(extra)].map(issueId => ({
          issue_id: issueId,
          app_id: '1:1:android:x',
          title: `title ${issueId}`,
          url: `https://console/${issueId}`,
          signals: SIGNALS[issueId] || ['SIGNAL_FRESH'],
          error_type: (extra[issueId] && extra[issueId].errorType) || 'FATAL',
          ...(issueId === 'i6' ? { trend_detail: TREND } : {}),
        })),
      }
    }
    if (label.startsWith('check-existing')) {
      return {
        issue_id: id,
        status: STATUS[id] || 'no_existing_work',
        existing_pr_url: `https://github/pr/${id}`,
        existing_issue_url: STATUS[id] === 'issue_open' ? 'https://github/issues/77' : '',
      }
    }
    if (label.startsWith('extract')) {
      const e = extra[id] || {}
      return {
        issue_id: id,
        issue_title: `T ${id}`,
        stack_trace: e.trace || `#0 lib/${id}.dart:1`,
        affected_versions: e.versions || '5.21.7 (5530)',
        affected_release_date: e.versions ? '2023-07-12' : '',
        data_unavailable: false,
      }
    }
    if (label.startsWith('classify')) {
      const e = extra[id] || {}
      return {
        issue_id: id,
        crash_type: 'null_safety',
        confidence: e.confidence || (HIGH.has(id) ? 'high' : 'low'),
        already_handled: Boolean(e.handled),
        handled_by_commit: e.handled ? e.handled.commit : '',
        handled_in_version: e.handled ? e.handled.version : '',
        call_sites: 'lib/a.dart:1',
        affected_file: 'lib/a.dart',
        fix_description: 'guard null',
        scope: 'app',
        title_summary: 'guard null in a',
      }
    }
    // Triage agents return a wrong issue_id on purpose: the workflow must keep its own.
    if (label.startsWith('fix')) return { issue_id: 'WRONG', action_taken: 'pr_opened', pr_url: `https://github/pr/new-${id}` }
    if (label.startsWith('issue')) return { issue_id: 'WRONG', action_taken: 'github_issue_filed', github_issue_url: `https://github/issues/new-${id}` }
    if (label.startsWith('comment')) return { issue_id: 'WRONG', action_taken: 'comment_added', github_issue_url: 'https://github/issues/77' }
    if (opts.phase === 'Annotate') return { noted: [], failed: [] }
    throw new Error(`unexpected agent ${label}`)
  }
  const parallel = thunks => Promise.all(thunks.map(t => t().catch(() => null)))
  const pipeline = (items, ...stages) =>
    Promise.all(items.map(async (item, i) => {
      let r = item
      for (const stage of stages) r = await stage(r, item, i)
      return r
    }))
  const body = new Function('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', `return (async () => {${source}})()`)
  const result = await body(agent, parallel, pipeline, () => {}, () => {}, argv)
  return { result, calls, prompts }
}

const tests = {
  async 'dry run plans actions and writes nothing'() {
    const { result, calls } = await run(['--dry-run', '--hours', '168', 'com.example'])
    assert.equal(result.dry_run, true)
    assert.equal(result.window_hours, 168)
    const actions = Object.fromEntries(result.planned.map(p => [p.issue_id, p.action]))
    assert.deepEqual(actions, { i1: 'fix_pr', i4: 'file_github_issue', i5: 'fix_pr_closing_existing_issue', i6: 'file_github_issue' })
    assert.deepEqual(result.trending, [{ issue_id: 'i6', title: 'title i6', trend_detail: TREND }])
    assert.equal(result.planned.find(p => p.issue_id === 'i4').regressed_after_pr, 'https://github/pr/i4')
    assert.deepEqual(result.already_fixed.map(r => r.issue_id), ['i3'])
    assert.deepEqual(result.skipped_pr_open.map(r => r.issue_id), ['i2'])
    assert.ok(!calls.some(c => /^(fix|issue|comment):/.test(c) || c === 'Annotate'))
  },

  async 'duplicate issues are checked once'() {
    const { calls } = await run(['--dry-run'])
    assert.equal(calls.filter(c => c === 'check-existing:i1').length, 1)
  },

  async 'full run triages, keeps issue ids and annotates'() {
    const { result, prompts } = await run(['--base', 'develop', '--label', 'crash'])
    assert.deepEqual(result.prs_opened.map(r => r.issue_id).sort(), ['i1', 'i5'])
    assert.deepEqual(result.github_issues_filed.map(r => r.issue_id).sort(), ['i4', 'i6'])
    assert.deepEqual(result.regressed.map(r => r.issue_id), ['i4'])
    assert.deepEqual(result.trending.map(r => r.issue_id), ['i6'])
    assert.match(prompts['issue:i6'], /Trending: 5\.12\.3 \(5496\): 15 events/)
    assert.match(prompts['fix:i1'], /--base develop/)
    assert.match(prompts['fix:i1'], /fvm flutter analyze/)
    assert.match(prompts['fix:i5'], /Closes #77/)
    assert.match(prompts['issue:i4'], /--label "crash"/)
    assert.match(prompts.Annotate, /issueId=i1 /)
    assert.match(prompts.Annotate, /issueId=i4 /)
    assert.doesNotMatch(prompts.Annotate, /WRONG/)
  },

  async 'unsupported stack never auto-fixes'() {
    const { result, calls, prompts } = await run([], { stack: 'cobol' })
    assert.equal(result.stack, '')
    assert.equal(result.prs_opened.length, 0)
    assert.ok(!calls.some(c => c.startsWith('fix:')))
    assert.match(prompts['classify:i1'], /always "low"/)
    // i1 and i4 get new issues; i5 already has one, so it gets a comment.
    assert.deepEqual(result.github_issues_filed.map(r => r.issue_id).sort(), ['i1', 'i4', 'i6'])
    assert.deepEqual(result.comments_added.map(r => r.issue_id), ['i5'])
  },

  async 'asks Discover for trending issues per version by default'() {
    const { prompts } = await run(['--dry-run', '--hours', '48'])
    assert.match(prompts.Discover, /Step 3b: Find trending issues per app/)
    assert.match(prompts.Discover, /crashlytics_get_top_versions/)
    assert.match(prompts.Discover, /window events >= 10/)
    assert.match(prompts.Discover, /window events \/ 48 >= 3 ×/)
    assert.match(prompts.Discover, /-v-216H/)
  },

  async 'trend flags reach the Discover prompt'() {
    const { prompts } = await run(['--dry-run', '--trend-factor', '2.5', '--trend-min-events', '5'])
    assert.match(prompts.Discover, /window events >= 5/)
    assert.match(prompts.Discover, />= 2\.5 ×/)
  },

  async '--no-trending skips the trending step'() {
    const { prompts } = await run(['--dry-run', '--no-trending'])
    assert.doesNotMatch(prompts.Discover, /Step 3b/)
    assert.doesNotMatch(prompts.Discover, /baseline_start/)
  },

  async 'stops when the Firebase MCP is unavailable'() {
    const { result, calls } = await run([], { mcpUnavailable: true })
    assert.equal(result.error, 'mcp_unavailable')
    assert.deepEqual(calls, ['Discover'])
  },

  async 'tells the user to reauth when the Firebase login expired'() {
    const { result } = await run([], { mcpUnavailable: true, firebaseAuth: 'reauth_required' })
    assert.equal(result.firebase_auth, 'reauth_required')
    assert.match(result.message, /firebase login --reauth/)
    assert.match(result.message, /Firebase CLI said: cli error/)
  },

  async 'falls back to a generic fix for an unknown auth state'() {
    const { result } = await run([], { mcpUnavailable: true, firebaseAuth: 'bogus' })
    assert.equal(result.firebase_auth, 'unknown')
    assert.match(result.message, /--reauth/)
  },

  async 'skips an issue seen only on old versions, without classifying it'() {
    const { result, calls, prompts } = await run([], { extra: { old: { versions: '5.11.0 (5488)' } } })
    assert.deepEqual(result.stale_version.map(r => r.issue_id), ['old'])
    assert.match(result.stale_version[0].reason, /only seen on 5\.11\.0 \(5488\), released 2023-07-12; the current version on origin\/develop is 5\.21\.8/)
    assert.ok(!calls.includes('classify:old'))
    assert.ok(!result.github_issues_filed.some(r => r.issue_id === 'old'))
    assert.match(prompts.Annotate, /issueId=old action=stale_version detail=only seen on 5\.11\.0/)
  },

  async 'a version one minor behind is not stale by default'() {
    const { result } = await run(['--dry-run'], { extra: { recent: { versions: '5.20.4 (5520)' } } })
    assert.deepEqual(result.stale_version, [])
    assert.ok(result.planned.some(p => p.issue_id === 'recent'))
  },

  async '--stale-minors tunes and turns off the stale check'() {
    const one = await run(['--dry-run', '--stale-minors', '1'], { extra: { recent: { versions: '5.20.4 (5520)' } } })
    assert.deepEqual(one.result.stale_version.map(r => r.issue_id), ['recent'])
    const off = await run(['--dry-run', '--stale-minors', '0'], { extra: { old: { versions: '5.11.0 (5488)' } } })
    assert.deepEqual(off.result.stale_version, [])
    assert.ok(off.result.planned.some(p => p.issue_id === 'old'))
  },

  async 'a version list it cannot parse is never stale'() {
    const { result } = await run(['--dry-run'], { extra: { odd: { versions: '5.11.0 (5488), nightly' } } })
    assert.deepEqual(result.stale_version, [])
  },

  async 'skips an issue whose error the code already handles'() {
    const { result, prompts } = await run([], {
      extra: { handled: { versions: '5.20.1 (5510)', handled: { commit: '4446182 (add onError)', version: '5.21.0' } } },
    })
    assert.deepEqual(result.already_handled.map(r => r.issue_id), ['handled'])
    assert.match(result.already_handled[0].reason, /since 4446182 \(add onError\) \(shipped in 5\.21\.0\)/)
    assert.ok(!result.github_issues_filed.some(r => r.issue_id === 'handled'))
    assert.match(prompts['classify:handled'], /EVERY call to it/)
    assert.match(prompts['classify:handled'], /thrown image failed to precache/)
    assert.match(prompts['classify:handled'], /git show origin\/develop:<path>/)
    assert.match(prompts.Annotate, /issueId=handled action=already_handled/)
  },

  async 'handling that shipped but did not stop the crash is filed, never auto-fixed'() {
    const { result, prompts } = await run([], {
      extra: { leaky: { versions: '5.21.3 (5525)', confidence: 'high', handled: { commit: 'abc1234 (guard)', version: '5.21.0' } } },
    })
    assert.deepEqual(result.already_handled, [])
    assert.ok(result.github_issues_filed.some(r => r.issue_id === 'leaky'))
    assert.ok(!result.prs_opened.some(r => r.issue_id === 'leaky'))
    assert.match(prompts['issue:leaky'], /that handling does not stop it/)
  },

  async 'handling with an unknown ship version holds only for versions older than the base branch'() {
    const older = await run(['--dry-run'], { extra: { h: { versions: '5.20.1 (5510)', handled: { commit: 'abc', version: '' } } } })
    assert.deepEqual(older.result.already_handled.map(r => r.issue_id), ['h'])
    const current = await run(['--dry-run'], { extra: { h: { versions: '5.21.8 (5533)', handled: { commit: 'abc', version: '' } } } })
    assert.deepEqual(current.result.already_handled, [])
    assert.match(current.result.planned.find(p => p.issue_id === 'h').handling_failed, /does not stop it/)
  },

  async 'groups FATAL and NON_FATAL issues with the same stack trace into one GitHub issue'() {
    const trace = 'Exception: Invalid image data\nat NetworkImage._loadAsync (package:flutter/x.dart:153)'
    const { result, calls, prompts } = await run([], {
      extra: { fatal: { trace, errorType: 'FATAL' }, nonfatal: { trace: `${trace}\n`, errorType: 'NON_FATAL' } },
    })
    const filed = calls.filter(c => c === 'issue:fatal' || c === 'issue:nonfatal')
    assert.equal(filed.length, 1)
    const [primary] = filed
    const other = primary === 'issue:fatal' ? 'nonfatal' : 'fatal'
    assert.match(prompts[primary], /Issue ID: (fatal, nonfatal|nonfatal, fatal)/)
    assert.match(prompts[primary], /Same crash also reported as: \w+ \((FATAL|NON_FATAL)/)
    assert.deepEqual(result.grouped, [{ issue_id: other, grouped_with: primary.split(':')[1] }])
    assert.ok(result.github_issues_filed.some(r => r.issue_id === other))
    assert.match(prompts.Annotate, new RegExp(`issueId=${other} action=github_issue_filed`))
  },

  async 'a group is auto-fixed only when every issue in it is high confidence'() {
    const trace = '#0 lib/shared.dart:9'
    const { result } = await run([], { extra: { a: { trace, confidence: 'high' }, b: { trace, confidence: 'low' } } })
    assert.ok(!result.prs_opened.some(r => r.issue_id === 'a' || r.issue_id === 'b'))
    assert.ok(result.github_issues_filed.some(r => r.issue_id === 'a'))
  },

  async 'a grouped fix PR carries a footer per issue'() {
    const trace = '#0 lib/shared.dart:9'
    const { prompts, calls } = await run([], { extra: { a: { trace, confidence: 'high' }, b: { trace, confidence: 'high' } } })
    const fix = calls.find(c => c === 'fix:a' || c === 'fix:b')
    assert.match(prompts[fix], /"Crashlytics: crashlytics\/a", "Crashlytics: crashlytics\/b"|"Crashlytics: crashlytics\/b", "Crashlytics: crashlytics\/a"/)
  },

  async 'Discover reads the base branch version'() {
    const { prompts } = await run(['--dry-run', '--base', 'develop'])
    assert.match(prompts.Discover, /base_ref = "origin\/develop"/)
    assert.match(prompts.Discover, /git show <base_ref>:pubspec\.yaml/)
  },

  async 'prompts never hard-code an MCP tool prefix'() {
    assert.doesNotMatch(source, /mcp__/)
  },
}

let failed = 0
for (const [name, fn] of Object.entries(tests)) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error.message.split('\n').join('\n     ')}`)
  }
}
console.log(failed ? `\n${failed} failed` : `\nall ${Object.keys(tests).length} passed`)
process.exit(failed ? 1 : 0)
