/**
 * Per-call file access for the media tools: the local `ctx.fs` backend resolved
 * against the Session's current working directory, plus the shared regular-file
 * check. The media subprocesses run on the Session's machine, so only local
 * files are read.
 * @module dsh-media-tools/src/media-files
 */

import type { Context } from '@deepseek-ai/cordis'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FileSystem, FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'

/** Filesystem operations the media read tools consume. */
export type MediaFileOperations = Pick<FileSystem, 'resolve' | 'processPath' | 'stat'>

/** Files of one media-tool call. */
export interface MediaFiles {
  readonly fs: MediaFileOperations
  /** Options for `fs.resolve()`: the working directory and the call's cancellation. */
  readonly resolveOptions: { readonly cwd?: string; readonly signal?: AbortSignal }
}

/**
 * Selects the local files of each media-tool call in the Session's current
 * directory. Non-Agent calls leave directory defaults to the filesystem provider.
 */
export class MediaFileSelection {
  /**
   * @param ctx - the plugin context supplying `ctx.fs` and `ctx.workingDirectory`.
   */
  constructor(private readonly ctx: Context) {}

  /**
   * The local files of one call with the Session's working directory applied.
   * @param exec - the call; supplies the Agent and cancellation.
   * @returns the local filesystem and its resolution options.
   */
  async files(exec: ToolExecution): Promise<MediaFiles> {
    const cwd = exec.agent === undefined
      ? undefined
      : await this.ctx.workingDirectory.ensure(exec.agent, exec.signal)
    return {
      fs: this.ctx.fs,
      resolveOptions: { ...cwd !== undefined ? { cwd } : {}, signal: exec.signal },
    }
  }
}

/**
 * Observe absence and require that `info` describes a regular file.
 * @param ctx - the plugin context that emits observation events.
 * @param target - the resolved target.
 * @param info - the target's stat result, or undefined when absent.
 * @param exec - the current tool execution, including the owning Agent and cancellation.
 * @returns the regular-file stat result.
 */
export function requireRegularReadTarget(
  ctx: Context,
  target: FsTarget,
  info: FsInfo | undefined,
  exec: ToolExecution,
): FsInfo {
  if (info === undefined) {
    ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
    throw new FsError(`cannot read "${target.displayPath}": not found`, 'FS_NOT_FOUND')
  }
  if (info.type !== 'file') {
    throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
  }
  return info
}

/**
 * Resolve a model-supplied path, observe absence, and require a regular file.
 * @param ctx - the plugin context that emits observation events.
 * @param files - the files of the call.
 * @param exec - the current tool execution, including the owning Agent and cancellation.
 * @param requestedPath - the raw path supplied to the tool.
 * @returns the resolved target and its single stat result.
 */
export async function resolveRegularReadTarget(
  ctx: Context,
  files: MediaFiles,
  exec: ToolExecution,
  requestedPath: string,
): Promise<{ target: FsTarget; info: FsInfo }> {
  const target = await files.fs.resolve(requestedPath, files.resolveOptions)
  const info = requireRegularReadTarget(ctx, target, await files.fs.stat(target, exec.signal), exec)
  return { target, info }
}
