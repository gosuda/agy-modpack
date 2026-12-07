import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { parse as parseConfig } from '../src/core/config'
import { check, render, type DiagramHost } from '../src/core/diagram'
import { nodeClock, nodeFs, nodeProcess, parseLoopbackHttpOrigin, type ProcessHost } from '../src/core/host'
import type { EnvSource } from '../src/core/key-variable'
import { Receipts } from '../src/core/receipts'
import { loadRules, MAX_BYTES, MAX_FILES, ruleFolder, rulesFor, type RuleHost } from '../src/core/rules'
import { applies, parseRule, serializeRule } from '../src/core/rules.lib'
import {
  canonicalToolAliases,
  computeAfterEdit,
  extractEditChange,
  extractPlanText,
  extractTargetPath,
  extractToolPaths,
  extractToolText,
  isBookkeepingPath,
  stripToolLabel,
} from '../src/core/tools'
import { lastAssistantMessage, parseTranscriptLine, readTranscript, renderTranscript, unwrapUserRequest } from '../src/core/transcript'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-modpack-test-'))
  tempDirs.push(dir)
  return dir
}

function envFrom(record: Readonly<Record<string, string | undefined>>): EnvSource {
  return { get: (name: string) => record[name] }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

describe('rules.lib.ts & rules.ts', () => {
  test('parses valid YAML subset frontmatter, globs, scopes, and round-trips serializeRule', () => {
    const raw = [
      '---',
      'description: "No eval\\nallowed"',
      'condition:',
      '  - \'eval\\s*\\(\'',
      '  - "Function\\\\s*\\\\("',
      'scope: [text, "tool:edit(src/**/*.{ts,tsx})", "tool:write(!*.test.ts)"]',
      'globs: ["src/**/[!_]*.ts"]',
      'agents: [reviewer, "code-*"]',
      'interrupt-mode: tool-only',
      'repeatMode: after-gap',
      '---',
      '',
      'Avoid dynamic code execution.',
    ].join('\n')

    const parsed = parseRule('/repo/.agents/rules/no-eval.md', raw)
    expect(parsed.kind).toBe('rule')
    if (parsed.kind !== 'rule') return
    expect(parsed.note).toBeNull()
    expect(parsed.rule.kind).toBe('pattern')
    expect(parsed.rule.name).toBe('no-eval')
    expect(parsed.rule.description).toBe('No eval\nallowed')
    expect(parsed.rule.interruptMode).toBe('tool-only')
    expect(parsed.rule.repeatMode).toBe('after-gap')

    expect(applies(parsed.rule, { source: 'text', agent: 'reviewer' })).toBe(false) // pathGlobs excludes text
    expect(
      applies(parsed.rule, {
        source: 'tool',
        tool: ['edit_file', 'edit'],
        paths: ['src/core/app.ts'],
        agent: 'reviewer',
      }),
    ).toBe(true)
    expect(
      applies(parsed.rule, {
        source: 'tool',
        tool: ['edit_file', 'edit'],
        paths: ['src/core/_internal.ts'],
        agent: 'reviewer',
      }),
    ).toBe(false)
    expect(
      applies(parsed.rule, {
        source: 'tool',
        tool: ['edit_file', 'edit'],
        paths: ['src/core/app.ts'],
        agent: 'other-agent',
      }),
    ).toBe(false)

    const serialized = serializeRule(parsed.rule)
    const reparsed = parseRule('/repo/.agents/rules/no-eval.md', serialized)
    expect(reparsed.kind).toBe('rule')
  })

  test('handles disabled, inert, astCondition, file-glob conditions, and invalid frontmatter rejections', () => {
    expect(parseRule('a.md', 'no frontmatter at all').kind).toBe('inert')
    expect(parseRule('a.md', '---\ndescription: only desc\n---\nbody').kind).toBe('inert')
    expect(parseRule('a.md', '---\nenabled: false\ncondition: foo\n---\nbody').kind).toBe('disabled')

    const globRule = parseRule('g.md', '---\ncondition: "*.ts"\n---\nCheck TypeScript files.')
    expect(globRule.kind).toBe('rule')
    if (globRule.kind === 'rule') {
      expect(globRule.rule.scope).toEqual(['tool:edit(*.ts)', 'tool:write(*.ts)'])
      expect(applies(globRule.rule, { source: 'tool', tool: ['write_file', 'write'], paths: ['a.ts'], agent: '' })).toBe(true)
    }

    const astOnly = parseRule('ast.md', '---\nastCondition: call(foo)\n---\nbody')
    expect(astOnly.kind).toBe('skipped')

    const astWithCond = parseRule('ast2.md', '---\nastCondition: call(foo)\ncondition: foo\n---\nbody')
    expect(astWithCond.kind).toBe('rule')
    if (astWithCond.kind === 'rule') {
      expect(astWithCond.note).toContain('astCondition is unsupported')
    }

    const badSamples = [
      '---\ncondition: [[nested]]\n---\nbody',
      '---\ncondition: |\n  block\n---\nbody',
      '---\ncondition: &anchor val\n---\nbody',
      '---\ncondition: "(?=lookahead)"\n---\nbody',
      '---\ncondition: foo\n---\n   ',
      '---\ncondition: foo\ncondition: bar\n---\nbody',
      '---\ncondition: foo\n  indented: bad\n---\nbody',
      '---\ncondition: foo\n', // unclosed
    ]
    for (const sample of badSamples) {
      expect(parseRule('bad.md', sample).kind).toBe('skipped')
    }
  })

  test('RuleBook deduplicates by rule name, follows valid symlinks, and enforces size/file caps', async () => {
    const root = await makeTempDir()
    const projRules = path.join(root, 'proj-rules')
    const homeDir = path.join(root, 'home')
    const homeRules = path.join(homeDir, '.agents', 'rules')
    const externalDir = path.join(root, 'external')
    await fs.mkdir(projRules, { recursive: true })
    await fs.mkdir(homeRules, { recursive: true })
    await fs.mkdir(externalDir, { recursive: true })

    await fs.writeFile(path.join(projRules, 'dup.md'), '---\ncondition: first\n---\nFrom project', { encoding: 'utf8' })
    await fs.writeFile(path.join(homeRules, 'dup.md'), '---\ncondition: second\n---\nFrom home', { encoding: 'utf8' })
    await fs.writeFile(path.join(homeRules, 'home-only.md'), '---\ncondition: h\n---\nHome rule', { encoding: 'utf8' })
    await fs.writeFile(path.join(projRules, 'inert.md'), 'Just prose', { encoding: 'utf8' })
    await fs.writeFile(path.join(projRules, 'disabled.md'), '---\nenabled: false\ncondition: x\n---\nDisabled', { encoding: 'utf8' })
    await fs.writeFile(path.join(projRules, 'oversized.md'), '---\ncondition: x\n---\n' + 'a'.repeat(MAX_BYTES + 10), { encoding: 'utf8' })
    await fs.writeFile(path.join(externalDir, 'linked.md'), '---\ncondition: linked\n---\nLinked rule', { encoding: 'utf8' })
    await fs.symlink(path.join(externalDir, 'linked.md'), path.join(projRules, 'linked.md'))
    await fs.symlink(path.join(externalDir, 'missing.md'), path.join(projRules, 'broken.md'))

    const parsed = parseConfig({ stream_rules: true, rules_dirs: `${projRules}, ~/.agents/rules` })
    const receipts = new Receipts()
    const book = rulesFor(parsed.config, receipts)
    expect(book).not.toBeNull()
    if (book === null) return

    const host: RuleHost = { fs: nodeFs, env: envFrom({ HOME: homeDir }), root }
    const set1 = await loadRules(host, book)
    const set2 = await loadRules(host, book)
    expect(set1).toBe(set2) // cached promise

    expect(set1.rules.map((r) => r.name)).toEqual(['dup', 'linked', 'home-only'])
    expect(set1.rules.find((r) => r.name === 'dup')?.body).toBe('From project')
    expect(set1.inert).toBe(1)
    expect(set1.skipped.some((s) => s.file.endsWith('oversized.md'))).toBe(true)
    expect(set1.skipped.some((s) => s.file.endsWith('broken.md'))).toBe(true)

    expect(ruleFolder('/ws', envFrom({}), { root: 'home', path: '.agents/rules' })).toBeNull()

    // MAX_FILES cap with synthetic FsHost
    const manyEntries = Array.from({ length: MAX_FILES + 2 }, (_, i) => ({
      name: `r${String(i).padStart(3, '0')}.md`,
      kind: 'file' as const,
      isLink: false,
      size: 64,
    }))
    const capBook = rulesFor(parseConfig({ stream_rules: true, rules_dirs: 'rules' }).config, new Receipts())
    expect(capBook).not.toBeNull()
    if (capBook !== null) {
      const capSet = await loadRules(
        {
          fs: {
            list: async () => manyEntries,
            read: async () => '---\ncondition: x\n---\nbody',
            stat: async () => ({ kind: 'file', size: 64 }),
          },
          env: envFrom({}),
          root: '/ws',
        },
        capBook,
      )
      expect(capSet.rules).toHaveLength(MAX_FILES)
      expect(capSet.skipped.some((s) => s.reason.includes(`first ${MAX_FILES} were read`))).toBe(true)
    }
  })
})

describe('tools.ts', () => {
  test('canonicalToolAliases, path/text extractors, stripToolLabel, and isBookkeepingPath', () => {
    expect(canonicalToolAliases('edit_file')).toEqual(['edit_file', 'edit'])
    expect(canonicalToolAliases('replace_file_content')).toEqual(['replace_file_content', 'edit'])
    expect(canonicalToolAliases('multi_replace_file_content')).toEqual(['multi_replace_file_content', 'edit'])
    expect(canonicalToolAliases('write_file')).toEqual(['write_file', 'write'])
    expect(canonicalToolAliases('write_to_file')).toEqual(['write_to_file', 'write'])
    expect(canonicalToolAliases('run_command')).toEqual(['run_command', 'bash'])
    expect(canonicalToolAliases('read_file')).toEqual(['read_file', 'read'])
    expect(canonicalToolAliases('view_file')).toEqual(['view_file', 'read'])
    expect(canonicalToolAliases('grep_search')).toEqual(['grep_search', 'grep'])
    expect(canonicalToolAliases('find_by_name')).toEqual(['find_by_name', 'glob'])
    expect(canonicalToolAliases('list_dir')).toEqual(['list_dir', 'glob'])

    expect(extractTargetPath({ TargetFile: 'src/a.ts' })).toBe('src/a.ts')
    expect(extractToolPaths({ Path: 'a.ts', TargetPaths: ['b.ts', 'c.ts'] })).toEqual(['a.ts', 'b.ts', 'c.ts'])
    expect(extractToolText({ name: 'run_command', args: { CommandLine: 'ls -la' } })).toBe('ls -la')
    expect(extractPlanText({ name: 'exit_plan_mode', args: { Plan: 'Step 1' } })).toBe('Step 1')

    expect(
      stripToolLabel('run_command', { CommandLine: 'echo hi', toolSummary: 'Say hi', description: 'desc' }),
    ).toEqual({ CommandLine: 'echo hi' })
    expect(stripToolLabel('invoke_subagent', { Role: 'Tester', Prompt: 'do x' })).toEqual({ Prompt: 'do x' })
    expect(stripToolLabel('schedule', { Prompt: 'wake', DurationSeconds: 5 })).toEqual({ DurationSeconds: 5 })

    expect(isBookkeepingPath('/ws/.system_generated/foo.md', '')).toBe(true)
    expect(isBookkeepingPath('/artifacts/plan.md', '/artifacts/')).toBe(true)
    expect(isBookkeepingPath('/ws/src/app.ts', '/artifacts')).toBe(false)
  })

  test('extractEditChange and computeAfterEdit across all edit tools', () => {
    const writeAppend = { name: 'write_file', args: { Path: 'a.txt', Content: 'line2\n', Append: true } }
    expect(extractEditChange(writeAppend)).toEqual({ file: 'a.txt', text: 'line2\n', isWhole: true })
    expect(computeAfterEdit('line1\n', writeAppend)).toEqual({ kind: 'known', content: 'line1\nline2\n' })

    const writeTo = { name: 'write_to_file', args: { TargetFile: 'b.ts', CodeContent: 'export const x = 1\n' } }
    expect(computeAfterEdit(null, writeTo)).toEqual({ kind: 'known', content: 'export const x = 1\n' })

    const editSingle = { name: 'edit_file', args: { Path: 'a.ts', Target: 'foo', Replacement: 'bar' } }
    expect(computeAfterEdit('foo + foo', editSingle)).toEqual({ kind: 'known', content: 'bar + bar' })

    const editMulti = {
      name: 'edit_file',
      args: {
        Path: 'a.ts',
        Edits: [
          { Target: 'a', Replacement: 'b' },
          { Target: 'c', Replacement: 'd' },
        ],
      },
    }
    expect(extractEditChange(editMulti)?.text).toContain('--- old ---')
    expect(computeAfterEdit('a + c', editMulti)).toEqual({ kind: 'known', content: 'b + d' })

    const replaceOnce = {
      name: 'replace_file_content',
      args: { TargetFile: 'a.ts', TargetContent: 'x', ReplacementContent: 'y', AllowMultiple: false },
    }
    expect(computeAfterEdit('x + x', replaceOnce).kind).toBe('unknown')
    expect(
      computeAfterEdit('x + x', {
        name: 'replace_file_content',
        args: { TargetFile: 'a.ts', TargetContent: 'x', ReplacementContent: 'y', AllowMultiple: true },
      }),
    ).toEqual({ kind: 'known', content: 'y + y' })

    const multiReplace = {
      name: 'multi_replace_file_content',
      args: {
        TargetFile: 'a.ts',
        ReplacementChunks: [
          { TargetContent: 'one', ReplacementContent: '1', AllowMultiple: false },
          { TargetContent: 'two', ReplacementContent: '2', AllowMultiple: true },
        ],
      },
    }
    expect(computeAfterEdit('one two two', multiReplace)).toEqual({ kind: 'known', content: '1 2 2' })
  })
})

describe('transcript.ts', () => {
  test('unwraps USER_REQUEST, tolerates malformed lines, resolves truncated_fields from transcript_full.jsonl', async () => {
    expect(unwrapUserRequest('prefix <USER_REQUEST>\n  hello world \n</USER_REQUEST> suffix')).toBe('hello world')
    expect(parseTranscriptLine('not json {', 0)).toBeNull()

    const dir = await makeTempDir()
    const mainPath = path.join(dir, 'transcript.jsonl')
    const fullPath = path.join(dir, 'transcript_full.jsonl')

    await fs.writeFile(
      mainPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nBuild x\n</USER_REQUEST>' }),
        'corrupt line here',
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          response: 'truncated...',
          thinking: 'hmm',
          model: 'claude-opus-5',
          truncated_fields: ['response'],
          tool_calls: [{ name: 'read_file', args: { Path: 'a.ts' } }],
        }),
      ].join('\n'),
      { encoding: 'utf8' },
    )

    await fs.writeFile(
      fullPath,
      [
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', response: 'Full detailed reply', model: 'claude-opus-5' }),
      ].join('\n'),
      { encoding: 'utf8' },
    )

    const entries = await readTranscript(mainPath)
    expect(entries).toHaveLength(2)
    expect(entries[0]?.text).toBe('Build x')
    expect(entries[1]?.text).toBe('Full detailed reply')
    expect(lastAssistantMessage(entries)).toBe('Full detailed reply')
    expect(renderTranscript(entries)).toBe('[user] Build x\n\n[assistant] Full detailed reply')
    expect(await readTranscript(path.join(dir, 'missing.jsonl'))).toEqual([])
  })
})

describe('host.ts', () => {
  test('parseLoopbackHttpOrigin, nodeProcess, nodeFs, and nodeClock', async () => {
    expect(parseLoopbackHttpOrigin('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080')
    expect(parseLoopbackHttpOrigin('http://localhost:3000')).toBe('http://localhost:3000')
    expect(parseLoopbackHttpOrigin('http://[::1]:9000')).toBe('http://[::1]:9000')
    expect(parseLoopbackHttpOrigin('https://127.0.0.1:8080')).toBeUndefined()
    expect(parseLoopbackHttpOrigin('http://example.com')).toBeUndefined()
    expect(parseLoopbackHttpOrigin('not a url')).toBeUndefined()

    await expect(nodeProcess.run([])).rejects.toThrow('empty command')

    const okRun = await nodeProcess.run([process.execPath, '-e', 'process.stdin.on("data", d => process.stdout.write(d.toString().toUpperCase()))'], {
      stdin: 'abc',
    })
    expect(okRun.exitCode).toBe(0)
    expect(okRun.stdout).toBe('ABC')
    expect(okRun.isStdoutTruncated).toBe(false)

    const truncRun = await nodeProcess.run([process.execPath, '-e', 'process.stdout.write("x".repeat(4 * 1024 * 1024 + 64))'])
    expect(truncRun.exitCode).toBe(0)
    expect(truncRun.isStdoutTruncated).toBe(true)
    expect(truncRun.stdout.length).toBe(4 * 1024 * 1024)

    const nonZero = await nodeProcess.run([process.execPath, '-e', 'process.stderr.write("oops"); process.exit(7)'])
    expect(nonZero.exitCode).toBe(7)
    expect(nonZero.stderr).toBe('oops')

    await expect(nodeProcess.run([process.execPath, '-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 40 })).rejects.toThrow('timed out')

    const dir = await makeTempDir()
    const target = path.join(dir, 'file.txt')
    const link = path.join(dir, 'link.txt')
    await fs.writeFile(target, 'hello', { encoding: 'utf8' })
    await fs.symlink(target, link)

    const entries = await nodeFs.list(dir)
    const linkEntry = entries.find((e) => e.name === 'link.txt')
    expect(linkEntry?.isLink).toBe(true)
    expect(await nodeFs.read(link)).toBe('hello')
    const resolvedStat = await nodeFs.stat(link, { resolve: true })
    expect(resolvedStat.kind).toBe('file')
    expect(resolvedStat.size).toBe(5)
    expect(resolvedStat.realPath).toBe(await fs.realpath(target))

    const ac = new AbortController()
    ac.abort()
    await expect(nodeClock.sleep(50, { signal: ac.signal })).rejects.toThrow('aborted')
  })
})

describe('diagram.ts', () => {
  test('real vendored nomnoml checks, renders SVG, catches ParseError, and enforces limits', async () => {
    const host: DiagramHost = { process: nodeProcess, cwd: os.tmpdir() }

    const valid = await check(host, 'nomnoml', '[Client] -> [Server]')
    expect(valid.kind).toBe('checked')
    if (valid.kind === 'checked') {
      expect(valid.errors).toEqual([])
      expect(valid.counts).toEqual({ shapes: 2, edges: 1 })
    }

    const svg = await render(host, 'nomnoml', '[Client] -> [Server]', 'svg')
    expect(svg.kind).toBe('svg')
    if (svg.kind === 'svg') expect(svg.svg).toContain('<svg')

    const textRender = await render(host, 'nomnoml', '[Client] -> [Server]', 'text')
    expect(textRender).toEqual({ kind: 'unavailable', reason: 'nomnoml has no text drawing' })

    const bad = await check(host, 'nomnoml', '[Unclosed\n')
    expect(bad.kind).toBe('checked')
    if (bad.kind === 'checked') {
      expect(bad.errors.length).toBeGreaterThan(0)
      expect(bad.errors[0]?.line).toBeGreaterThanOrEqual(1)
    }

    const hugeNomnoml = Array.from({ length: 201 }, (_, i) => `[Node${i}]`).join('\n')
    const overLimit = await render(host, 'nomnoml', hugeNomnoml, 'svg')
    expect(overLimit.kind).toBe('unavailable')
    if (overLimit.kind === 'unavailable') expect(overLimit.reason).toContain('200')
  })

  test('d2 via mock ProcessHost and real ENOENT handling', async () => {
    // Real missing-binary handling on host where d2 is not installed
    const realHost: DiagramHost = { process: nodeProcess, cwd: os.tmpdir() }
    const realCheck = await check(realHost, 'd2', 'a -> b')
    expect(realCheck.kind).toBe('unavailable')
    if (realCheck.kind === 'unavailable') {
      expect(realCheck.reason.includes('d2 is not on PATH') || realCheck.reason.includes('Executable not found')).toBe(true)
    }

    // Explicit ENOENT error message mapping
    const enoentHost: DiagramHost = {
      process: {
        async run() {
          throw new Error('spawn d2 ENOENT')
        },
      },
      cwd: '/ws',
    }
    expect(await check(enoentHost, 'd2', 'a -> b')).toEqual({
      kind: 'unavailable',
      reason: 'd2 is not on PATH: install D2 to check and draw D2 diagrams',
    })

    // Oversized source guard
    const overSize = await check(realHost, 'd2', 'x'.repeat(65_537))
    expect(overSize).toEqual({ kind: 'unavailable', reason: 'the source is over 65,536 characters' })

    // Mock ProcessHost for validate + svg + txt + invalid
    const mockProc: ProcessHost = {
      async run(command) {
        if (command.includes('validate')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              diagnostics: [{ severity: 'warning', line: 2, column: 1, message: 'style overridden' }],
            }),
            stderr: '',
            isStdoutTruncated: false,
          }
        }
        if (command.includes('txt')) {
          return { exitCode: 0, stdout: '+---+   +---+\n| a |-->| b |\n+---+   +---+', stderr: '', isStdoutTruncated: false }
        }
        return {
          exitCode: 0,
          stdout: '<svg><g class="shape"></g><g class="shape"></g><path class="connection stroke-1"/></svg>',
          stderr: '',
          isStdoutTruncated: false,
        }
      },
    }
    const mockHost: DiagramHost = { process: mockProc, cwd: '/ws' }
    const checked = await check(mockHost, 'd2', 'a -> b')
    expect(checked).toEqual({
      kind: 'checked',
      errors: [],
      warnings: [{ line: 2, column: 1, message: 'style overridden' }],
      counts: { shapes: 2, edges: 1 },
    })
    const svgOut = await render(mockHost, 'd2', 'a -> b', 'svg', { layout: 'elk', theme: 3 })
    expect(svgOut.kind).toBe('svg')
    const txtOut = await render(mockHost, 'd2', 'a -> b', 'text')
    expect(txtOut.kind).toBe('text')

    const errHost: DiagramHost = {
      process: {
        async run() {
          return { exitCode: 1, stdout: '', stderr: 'err: -:3:5: unexpected token', isStdoutTruncated: false }
        },
      },
      cwd: '/ws',
    }
    const invalidRender = await render(errHost, 'd2', 'a ->', 'svg')
    expect(invalidRender).toEqual({
      kind: 'invalid',
      errors: [{ line: 3, column: 5, message: 'unexpected token' }],
    })
  })
})
