import { exec as cpExec, execFile as cpExecFile, type ExecFileException } from 'child_process'

export type ExecResult = {
  stdout: string
  stderr: string
  exitCode: number
}

export type ExecOptions = {
  cwd?: string
  timeout?: number
  env?: Record<string, string>
}

export type HistoryEntry = {
  command: string
  args?: string[]
  exitCode: number
  options?: ExecOptions
}

export interface ShellExecutor {
  exec(command: string, options?: ExecOptions): Promise<ExecResult>
  execFile(program: string, args: string[], options?: ExecOptions): Promise<ExecResult>
  history: HistoryEntry[]
}

// Node kills the command at its limit, 1 MiB by default, which a long migration could pass
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024

/**
 * Node's own reason for ending or never starting a command. The command had no chance to print one,
 * so callers, who report `stderr`, would otherwise have nothing to report.
 */
function describeFailure(error: ExecFileException | null, timeout?: number): string {
  if (!error) return ''
  // A number is the command's own exit code. A string is Node's: it could not start (ENOENT, EACCES)
  // or printed too much. Only the message's first line is Node's; it never holds the arguments then.
  if (typeof error.code === 'string') return `did not complete: ${error.message.split('\n')[0]}`
  if (error.killed && error.code == null) return `timed out after ${timeout} ms`
  return ''
}

function toResult(error: ExecFileException | null, stdout: string, stderr: string, timeout?: number): ExecResult {
  return {
    stdout,
    stderr: [stderr, describeFailure(error, timeout)].filter(Boolean).join('\n'),
    exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
  }
}

export function createShellExecutor(): ShellExecutor {
  const history: HistoryEntry[] = []

  return {
    history,
    async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
      return new Promise((resolve) => {
        cpExec(command, {
          cwd: options.cwd,
          timeout: options.timeout,
          maxBuffer: MAX_OUTPUT_BYTES,
          env: options.env ? { ...process.env, ...options.env } : undefined,
        }, (error, stdout, stderr) => {
          const result = toResult(error, stdout, stderr, options.timeout)
          const entry: HistoryEntry = { command, exitCode: result.exitCode }
          if (Object.keys(options).length > 0) entry.options = options
          history.push(entry)
          resolve(result)
        })
      })
    },
    async execFile(program: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
      return new Promise((resolve) => {
        cpExecFile(program, args, {
          cwd: options.cwd,
          timeout: options.timeout,
          maxBuffer: MAX_OUTPUT_BYTES,
          env: options.env ? { ...process.env, ...options.env } : undefined,
        }, (error, stdout, stderr) => {
          const result = toResult(error, stdout, stderr, options.timeout)
          const entry: HistoryEntry = { command: program, args, exitCode: result.exitCode }
          if (Object.keys(options).length > 0) entry.options = options
          history.push(entry)
          resolve(result)
        })
      })
    },
  }
}

type MockResponse = ExecResult & { delay?: number }

export function createMockExecutor(responses: MockResponse[]): ShellExecutor {
  const history: HistoryEntry[] = []
  let callIndex = 0

  return {
    history,
    async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
      const response = responses[callIndex] ?? { stdout: '', stderr: '', exitCode: -1 }
      callIndex++

      if (response.delay && options.timeout && response.delay > options.timeout) {
        const result = { stdout: '', stderr: 'command timed out', exitCode: -1 }
        const entry: HistoryEntry = { command, exitCode: result.exitCode }
        if (Object.keys(options).length > 0) entry.options = options
        history.push(entry)
        return result
      }

      if (response.delay) {
        await new Promise((resolve) => setTimeout(resolve, response.delay))
      }

      const entry: HistoryEntry = { command, exitCode: response.exitCode }
      if (Object.keys(options).length > 0) entry.options = options
      history.push(entry)
      return { stdout: response.stdout, stderr: response.stderr, exitCode: response.exitCode }
    },
    async execFile(program: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
      const response = responses[callIndex] ?? { stdout: '', stderr: '', exitCode: -1 }
      callIndex++

      if (response.delay && options.timeout && response.delay > options.timeout) {
        const result = { stdout: '', stderr: 'command timed out', exitCode: -1 }
        const entry: HistoryEntry = { command: program, args, exitCode: result.exitCode }
        if (Object.keys(options).length > 0) entry.options = options
        history.push(entry)
        return result
      }

      if (response.delay) {
        await new Promise((resolve) => setTimeout(resolve, response.delay))
      }

      const entry: HistoryEntry = { command: program, args, exitCode: response.exitCode }
      if (Object.keys(options).length > 0) entry.options = options
      history.push(entry)
      return { stdout: response.stdout, stderr: response.stderr, exitCode: response.exitCode }
    },
  }
}
