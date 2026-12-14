/**
 * Real-composition test harness for dsh-media-tools: mounts the published
 * 0.3.0-rc.2 host services (file system, attachment store, local subprocess
 * runtime, tool runtime, LLM route registry) and the plugin under test, then
 * drives the real tool execution pipeline.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'

/** Routed-model catalogue with one vision route, one text-only route, and one legacy route. */
export const FIXTURE_MODELS = [
  { provider: 'visual', id: 'vision-model', name: 'Vision', inputModalities: ['text', 'image'] },
  { provider: 'visual', id: 'text-model', name: 'Text', inputModalities: ['text'] },
  { provider: 'visual', id: 'legacy-model', name: 'Legacy' },
]

/** Exact-route fake adapter; `stream` is unreachable in these tests. */
export class FixtureAdapter extends LlmAdapter {
  constructor(models = FIXTURE_MODELS) {
    super()
    this.models = models
  }

  listModels() {
    return Promise.resolve(this.models)
  }

  resolveModel(provider, model) {
    const resolved = this.models.find(candidate => candidate.id === model)
    return Promise.resolve({
      provider,
      id: model,
      name: resolved?.name ?? model,
      ...(resolved?.inputModalities === undefined ? {} : { inputModalities: [...resolved.inputModalities] }),
    })
  }

  stream() {
    throw new Error('media tool tests never stream')
  }
}

/** Create one temporary working directory and attachment home. */
export async function makeDirs(prefix) {
  const dir = await mkdtemp(join(tmpdir(), `${prefix}-`))
  const home = await mkdtemp(join(tmpdir(), `${prefix}-home-`))
  return { dir, home, dispose: () => Promise.all([rm(dir, { recursive: true, force: true }), rm(home, { recursive: true, force: true })]).then(() => undefined) }
}

/** Mount the real host composition and the plugin under test. */
export async function mountHost(dir, home, plugin, pluginConfig = {}) {
  const ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['visual'], new FixtureAdapter())
  await ctx.plugin(plugin, pluginConfig)
  return ctx
}

/** Poll until `name` is visible in the tool registry (nested inject callbacks run asynchronously). */
export async function waitForTool(ctx, name, timeoutMs = 3000) {
  const start = Date.now()
  while (ctx.tools.get(name) === undefined) {
    if (Date.now() - start > timeoutMs) throw new Error(`tool ${name} was not registered within ${timeoutMs}ms`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return ctx.tools.get(name)
}

/** A fake calling agent pinned to one routed provider/model and working directory. */
export function agentOn(model, cwd, provider = 'visual') {
  return {
    options: {},
    session: {
      header: { cwd },
      requestHeader: () => (model === undefined ? undefined : { config: { provider, model } }),
      deriveMessages: () => [],
      append: () => undefined,
    },
  }
}

let callCounter = 0

/** Call one tool through the real execution pipeline. */
export function callTool(ctx, name, args, agent) {
  return executeToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: `media-call-${++callCounter}`,
    name,
    arguments: args,
    ...(agent === undefined ? {} : { agent }),
  })
}

/** Join the text blocks of one tool result. */
export function resultText(result) {
  return result.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
}
