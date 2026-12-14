export const meta = {
  name: 'github-board-to-pr',
  description: 'Build every "Needs Building" card: Opus assesses and manages, Sonnet builders build, a fresh Opus reviews',
  whenToUse: 'Run by the github-board-to-pr skill only. It passes the project config and the queued cards as args.',
  phases: [
    { title: 'Assess', detail: 'Opus reads every queued card against the docs and code', model: 'opus' },
    { title: 'Plan', detail: 'Opus manager per card: worktree + sliced plan', model: 'opus' },
    { title: 'Build', detail: 'Sonnet builders, one slice each; Opus integrates', model: 'sonnet' },
    { title: 'Review', detail: 'Fresh Opus reviewer; Sonnet fixers; re-review', model: 'opus' },
    { title: 'Package', detail: 'Stage the diff, write the PR text' },
  ],
}

// args: { project: <entry from projects.json>, cards: [{itemId, title, body, area, kind, priority, size}], runDate }
const A = args || {}
const P = A.project || {}
const CARDS = A.cards || []
const REPO = P.repoRoot
const BUILDS = P.buildsRoot
const BASE = `origin/${P.baseBranch || 'main'}`
const CHECKS = (P.checks || []).join(' && ')
const DOCS = (P.authorityDocs || ['CLAUDE.md']).map(d => `${REPO}/${d}`).join(', ')
const MAX_BUILD_ROUNDS = 3
const MAX_REVIEW_ROUNDS = 2

if (!REPO || !BUILDS) return { results: [], note: 'No project config was passed in.' }
if (!CARDS.length) return { results: [], note: 'No cards were passed in.' }

const GROUND_RULES = `
Ground rules for everyone in this pipeline (project: ${P.name}, repo ${P.repo}):
- The authority for this work is the TARGET repo's own docs: ${DOCS}. Read ${REPO}/CLAUDE.md yourself.
  If a CLAUDE.md from a different project was injected into your context, it does NOT apply here; the target repo's does.
- Project rules: ${P.projectRules || '(none beyond CLAUDE.md)'}
- NEVER run git commit, push, fetch, pull, merge, rebase, reset, stash, restore, clean, rm, switch, checkout, git branch <name>,
  or anything that rewrites history or talks to the remote. The owner's own session commits and pushes after a human looks.
  Read-only git (status, diff, log, show) is fine, and so is git add where your brief says so.
- NEVER touch the owner's main checkout at ${REPO} (it may hold unrelated uncommitted work). Work ONLY inside the worktree you are given.
- NEVER read .env files or print secrets. Never run migrations or write to any database.
- Never invent a business rule. If the docs do not settle it, stop and say so.`

// ---------------------------------------------------------------- schemas
const TRIAGE = {
  type: 'object',
  properties: {
    cards: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          itemId: { type: 'string' },
          decision: { type: 'string', enum: ['build', 'blocked'] },
          blockedReason: { type: 'string', description: 'Empty when decision=build. Otherwise the exact question the owner must answer, or the dependency that blocks it.' },
          slug: { type: 'string', description: 'kebab-case, <=40 chars, unique in this run' },
          summary: { type: 'string', description: 'What "done" means for this card, in plain words' },
          acceptance: { type: 'array', items: { type: 'string' } },
          approach: { type: 'string', description: 'Where in the code this lands and the shape of the change' },
          overlapsWith: { type: 'array', items: { type: 'string' }, description: 'slugs of other cards in this run that touch the same files' },
        },
        required: ['itemId', 'decision', 'blockedReason', 'slug', 'summary', 'acceptance', 'approach', 'overlapsWith'],
      },
    },
  },
  required: ['cards'],
}

const SLICE = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    goal: { type: 'string' },
    files: { type: 'array', items: { type: 'string' }, description: 'Files this slice may create or edit. Disjoint from every other slice in the same wave.' },
    brief: { type: 'string', description: 'Complete, self-contained instructions for a builder who has seen nothing else' },
  },
  required: ['id', 'goal', 'files', 'brief'],
}

const PLAN = {
  type: 'object',
  properties: {
    worktree: { type: 'string' },
    branch: { type: 'string' },
    waves: { type: 'array', items: { type: 'object', properties: { slices: { type: 'array', items: SLICE } }, required: ['slices'] } },
    abort: { type: 'string', description: 'Non-empty only if, after reading the code, this card cannot be built. Say why.' },
  },
  required: ['worktree', 'branch', 'waves', 'abort'],
}

const BUILDER_REPORT = {
  type: 'object',
  properties: {
    sliceId: { type: 'string' },
    status: { type: 'string', enum: ['done', 'partial', 'stuck'] },
    filesChanged: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string', description: 'What you did, anything you were unsure of, anything left undone' },
  },
  required: ['sliceId', 'status', 'filesChanged', 'notes'],
}

const INTEGRATE = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'more', 'give-up'] },
    checks: { type: 'string', enum: ['pass', 'fail'] },
    fixSlices: { type: 'array', items: SLICE, description: 'Only when status=more. Disjoint files.' },
    notes: { type: 'string' },
  },
  required: ['status', 'checks', 'fixSlices', 'notes'],
}

const REVIEW = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['approve', 'changes'] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocking', 'should-fix', 'nit'] },
          file: { type: 'string' },
          line: { type: 'number' },
          problem: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['severity', 'file', 'line', 'problem', 'fix'],
      },
    },
  },
  required: ['verdict', 'summary', 'findings'],
}

const PACKAGE = {
  type: 'object',
  properties: {
    prTitle: { type: 'string' },
    prBody: { type: 'string' },
    commitMessage: { type: 'string' },
    diffStat: { type: 'string' },
  },
  required: ['prTitle', 'prBody', 'commitMessage', 'diffStat'],
}

// ---------------------------------------------------------------- helpers
const cardText = c => `Card ${c.itemId}: "${c.title}"
Area: ${c.area || '-'} | Kind: ${c.kind || '-'} | Priority: ${c.priority || '-'} | Size: ${c.size || '-'}
Body:
${c.body || '(no body)'}`

const runBuilders = (slices, ctx, round) =>
  parallel(slices.map(s => () =>
    agent(`You are a SONNET BUILDER. Build exactly one slice, then stop.

Worktree (work ONLY here, use absolute paths, cd into it before any command): ${ctx.worktree}
Card: "${ctx.card.title}"
What the whole card is for: ${ctx.triage.summary}

YOUR SLICE (${s.id}): ${s.goal}
Files you may create/edit: ${s.files.join(', ')}
Other builders are editing other files in this same worktree right now. Do not touch files outside your list.
If you discover you must touch another file, do not; say so in notes.

Brief:
${s.brief}
${GROUND_RULES}
- Do not run the full project checks (${CHECKS}); the manager runs them once for everyone.
- Match the style and patterns of the surrounding code.
Return your report.`,
      { label: `build:${ctx.triage.slug}:${s.id}${round ? ` r${round}` : ''}`, phase: 'Build', model: 'sonnet', schema: BUILDER_REPORT })))

const integrate = (ctx, reports, round) =>
  agent(`You are the OPUS MANAGER for card "${ctx.card.title}" (slug ${ctx.triage.slug}). Round ${round}.
Worktree: ${ctx.worktree}  (cd into it; work only there)

Done means: ${ctx.triage.summary}
Acceptance:
${ctx.triage.acceptance.map(a => '- ' + a).join('\n')}

Builder reports this round:
${JSON.stringify(reports, null, 2)}

Do this:
1. Read the whole diff: git -C "${ctx.worktree}" status and git -C "${ctx.worktree}" diff (plus untracked files).
2. Run the project checks inside the worktree: ${CHECKS}
3. Small fixes (a wrong import, a type error, glue between slices, under ~30 lines): make them yourself.
   Anything bigger: write fixSlices for Sonnet builders (disjoint files, self-contained briefs) and return status=more.
4. status=done only when every check passes and every acceptance point is met.
   status=give-up only if it truly cannot be finished without an owner decision; explain in notes.
${GROUND_RULES}`,
    { label: `manage:${ctx.triage.slug} r${round}`, phase: 'Build', model: 'opus', schema: INTEGRATE })

const review = (ctx, round) =>
  agent(`You are a FRESH OPUS REVIEWER. You did not write this code and you have no stake in it. Be adversarial.
Worktree: ${ctx.worktree}  Branch: ${ctx.branch}  Base: ${BASE}
Card: "${ctx.card.title}"
Card text:
${ctx.card.body || '(no body)'}
Done means: ${ctx.triage.summary}
Acceptance:
${ctx.triage.acceptance.map(a => '- ' + a).join('\n')}

Review the full change: git -C "${ctx.worktree}" diff ${BASE} plus untracked files (git -C "${ctx.worktree}" status).
Check, in this order:
1. Does it do what the card asks, completely? Any acceptance point missed?
2. Correctness bugs with a concrete failing scenario.
3. Every rule in the target repo's CLAUDE.md and the project rules below (security, permissions, data rules, design system).
4. Business rules match the authority docs; nothing invented where the docs are silent or say unresolved.
5. Run the checks yourself in the worktree: ${CHECKS}
Only report findings you have actually verified in the code. verdict=approve only if there are no blocking or should-fix findings.
Do not edit any file. This is review round ${round}.
${GROUND_RULES}`,
    { label: `review:${ctx.triage.slug} r${round}`, phase: 'Review', model: 'opus', schema: REVIEW })

// ---------------------------------------------------------------- 1. assess
phase('Assess')
log(`${P.name}: ${CARDS.length} card(s) in Needs Building`)
const triage = await agent(`You are the OPUS MANAGER of an autonomous build run for ${P.name} (repo at ${REPO}; read it, do not edit it).
These cards are in the "Needs Building" column of the project board:

${CARDS.map(cardText).join('\n\n---\n\n')}

For EACH card, decide build or blocked:
- Read the authority docs (${DOCS}) where relevant and the code each card would touch.
- blocked when: the business rule is ambiguous or marked unresolved, it belongs to a later phase, it depends on something not built yet,
  it needs credentials/infrastructure/data an agent cannot get, or the card is too vague to define "done". Write the exact question for the owner.
- build: give a slug, a plain-words definition of done, concrete acceptance points, the approach (files/areas), and which other cards it overlaps.
Be strict. A wrong guess at a business rule costs more than a blocked card.
${GROUND_RULES}`,
  { label: 'assess:queue', phase: 'Assess', model: 'opus', effort: 'high', schema: TRIAGE })

if (!triage) return { results: [], note: 'The assessment agent failed; nothing was built.' }

const byId = Object.fromEntries(CARDS.map(c => [c.itemId, c]))
const toBuild = triage.cards.filter(t => t.decision === 'build' && byId[t.itemId])
const blocked = triage.cards.filter(t => t.decision === 'blocked' && byId[t.itemId]).map(t => ({
  itemId: t.itemId, title: byId[t.itemId].title, outcome: 'blocked', reason: t.blockedReason,
}))
CARDS.filter(c => !triage.cards.some(t => t.itemId === c.itemId))
  .forEach(c => blocked.push({ itemId: c.itemId, title: c.title, outcome: 'blocked', reason: 'The assessment returned nothing for this card.' }))
log(`${toBuild.length} to build, ${blocked.length} blocked`)

// ---------------------------------------------------------------- 2-5. per card
const built = await pipeline(
  toBuild,

  // Plan: worktree + slices
  async t => {
    const card = byId[t.itemId]
    const worktree = `${BUILDS}/${t.slug}`
    const branch = `build/${t.slug}`
    const plan = await agent(`You are the OPUS MANAGER for one card. You plan; Sonnet builders build.
Card:
${cardText(card)}

Assessment: ${t.summary}
Acceptance:
${t.acceptance.map(a => '- ' + a).join('\n')}
Approach: ${t.approach}
Overlaps with other cards in this run: ${t.overlapsWith.join(', ') || 'none'}

Step 1, set up an isolated worktree (the owner's session already fetched ${BASE}; do NOT fetch):
  git -C "${REPO}" worktree add -b ${branch} "${worktree}" ${BASE}
  cmd //c mklink /J "${worktree.replace(/\//g, '\\')}\\node_modules" "${REPO.replace(/\//g, '\\')}\\node_modules"
If the worktree or branch already exists from an earlier run, set abort to say so and stop. Do not delete or reuse it.

Step 2, read the code in the worktree and split the work into waves of slices for Sonnet builders.
- One slice = one focused change a builder can finish without seeing anything else (aim for 1-4 files).
- Slices in the same wave run at the same time in the same worktree: their file lists MUST NOT overlap.
- Later waves can depend on earlier ones. Prefer few waves.
- Each brief must be self-contained: exact files, functions, the rule from the docs it implements, patterns to copy (with paths),
  and the relevant project rules restated.
Do not write the feature code yourself. Return worktree="${worktree}" and branch="${branch}".
${GROUND_RULES}`,
      { label: `plan:${t.slug}`, phase: 'Plan', model: 'opus', schema: PLAN })
    if (!plan) throw new Error('plan agent failed')
    return { card, triage: t, worktree, branch, plan }
  },

  // Build: waves -> integrate -> fix rounds
  async ctx => {
    if (ctx.plan.abort) return { ...ctx, buildStatus: 'aborted', buildNotes: ctx.plan.abort }
    let reports = []
    for (const wave of ctx.plan.waves) {
      reports = reports.concat((await runBuilders(wave.slices, ctx, 0)).filter(Boolean))
    }
    let result = null
    for (let round = 1; round <= MAX_BUILD_ROUNDS; round++) {
      result = await integrate(ctx, reports, round)
      if (!result || result.status !== 'more' || !result.fixSlices.length) break
      reports = (await runBuilders(result.fixSlices, ctx, round)).filter(Boolean)
    }
    const ok = result && result.status === 'done'
    return { ...ctx, buildStatus: ok ? 'built' : 'incomplete', buildNotes: result ? result.notes : 'manager agent failed' }
  },

  // Review: fresh Opus, Sonnet fixers, re-review
  async ctx => {
    if (ctx.buildStatus === 'aborted') return ctx
    let rv = await review(ctx, 1)
    for (let round = 1; rv && rv.verdict === 'changes' && round <= MAX_REVIEW_ROUNDS; round++) {
      const actionable = rv.findings.filter(f => f.severity !== 'nit')
      if (!actionable.length) break
      const byFile = {}
      actionable.forEach(f => { (byFile[f.file] = byFile[f.file] || []).push(f) })
      const fixSlices = Object.entries(byFile).map(([file, fs], i) => ({
        id: `fix${round}-${i + 1}`,
        goal: `Fix review findings in ${file}`,
        files: [file],
        brief: `A reviewer found these problems. Fix each one properly (not by hiding the symptom):\n${fs.map(f => `- line ${f.line} [${f.severity}]: ${f.problem}\n  Suggested fix: ${f.fix}`).join('\n')}\nIf a correct fix needs another file, do not touch it; explain in notes.`,
      }))
      const reports = (await runBuilders(fixSlices, ctx, `fix${round}`)).filter(Boolean)
      const check = await integrate(ctx, reports, `review-fix ${round}`)
      if (check && check.status === 'more' && check.fixSlices.length) await runBuilders(check.fixSlices, ctx, `fix${round}b`)
      rv = await review(ctx, round + 1)
    }
    return { ...ctx, review: rv }
  },

  // Package: stage everything, write PR text (no commit)
  async ctx => {
    if (ctx.buildStatus === 'aborted') return ctx
    const approved = ctx.review && ctx.review.verdict === 'approve' && ctx.buildStatus === 'built'
    const pkg = await agent(`Prepare one card's work for the owner to commit and open as a PR. Do NOT commit or push.
Worktree: ${ctx.worktree}
1. git -C "${ctx.worktree}" add -A -- . ":(exclude)node_modules"
   Then confirm with git -C "${ctx.worktree}" diff --cached --name-only that nothing under node_modules is staged
   (if it is, say so at the top of prBody; do not try to unstage it).
2. diffStat = output of git -C "${ctx.worktree}" diff --cached --stat
3. Write the PR:
   - prTitle: conventional style, under 70 chars, e.g. "feat(area): ..."
   - prBody (markdown): ## What this card asked for; ## What changed (by area, plain words); ## How to check it (concrete clicks/screens for a human);
     ## Agent review (verdict ${ctx.review ? ctx.review.verdict : 'not run'}: ${ctx.review ? ctx.review.summary.replace(/`/g, "'") : ''});
     ## Open items (any remaining findings or incomplete acceptance points, or "None"). Write "Closes #ISSUE" on the last line literally; the owner's session substitutes the number.
     ${approved ? '' : 'Start the body with a bold line saying the agents did NOT fully finish or approve this, and why.'}
   - commitMessage: conventional commit subject + short body.
Project rules that affect the PR text: ${P.projectRules || 'none'}
Card: "${ctx.card.title}"  Done means: ${ctx.triage.summary}
Build notes: ${ctx.buildNotes}
Remaining review findings: ${JSON.stringify(ctx.review ? ctx.review.findings : [])}`,
      { label: `package:${ctx.triage.slug}`, phase: 'Package', model: 'sonnet', effort: 'low', schema: PACKAGE })
    return { ...ctx, approved, pkg }
  },
)

const results = built.map((r, i) => {
  const t = toBuild[i]
  if (!r) return { itemId: t.itemId, title: byId[t.itemId].title, slug: t.slug, outcome: 'failed', reason: 'A pipeline stage crashed; check /workflows for the agent log.' }
  if (r.buildStatus === 'aborted') return { itemId: t.itemId, title: r.card.title, slug: t.slug, outcome: 'blocked', reason: r.buildNotes }
  return {
    itemId: t.itemId,
    title: r.card.title,
    slug: t.slug,
    outcome: r.approved ? 'ready' : 'needs-attention',
    worktree: r.worktree,
    branch: r.branch,
    buildStatus: r.buildStatus,
    buildNotes: r.buildNotes,
    reviewVerdict: r.review ? r.review.verdict : 'not run',
    openFindings: r.review ? r.review.findings : [],
    overlapsWith: t.overlapsWith,
    pkg: r.pkg,
  }
})

return { results: results.concat(blocked) }
