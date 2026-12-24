import { describe, test, expect, vi } from 'vitest'
import { createTenantAccess } from '../tenant-access'
import type { ExecResult, ShellExecutor } from '../shell-executor'

const OK: ExecResult = { stdout: '', stderr: '', exitCode: 0 }
const FAIL: ExecResult = { stdout: '', stderr: 'no such service', exitCode: 1 }
const COMPOSE = ['compose', '-p', 'ps-acme', '-f', '/opt/compose.yml', '--env-file', '/data/acme/.env', 'exec', '-T']

function setup(execFile: ShellExecutor['execFile']) {
  const run = vi.fn(execFile)
  const access = createTenantAccess({
    executor: { exec: vi.fn(), execFile: run, history: [] },
    composePath: '/opt/compose.yml', basePath: '/data', maxAttempts: 3, delayMs: 0,
  })
  return { access, run }
}

describe('tenant access', () => {
  test('given a tenant, should check health inside its own web container', async () => {
    const { access, run } = setup(async () => OK)

    await expect(access.pollHealth('acme')).resolves.toEqual({ healthy: true })

    const [program, args, options] = run.mock.calls[0]
    expect(options).toEqual({ cwd: '/data', timeout: 15_000 })
    expect(program).toBe('docker')
    expect(args.slice(0, 12)).toEqual([...COMPOSE, 'web', 'node', '-e'])
    expect(args[12]).toContain('http://127.0.0.1:3000/api/health')
  })

  test('given web is not ready at first, should ask again', async () => {
    const answers = [FAIL, FAIL, OK]
    const { access, run } = setup(async () => answers.shift()!)

    await expect(access.pollHealth('acme')).resolves.toEqual({ healthy: true })
    expect(run).toHaveBeenCalledTimes(3)
  })

  test('given web never gets ready, should give up and say why', async () => {
    const { access, run } = setup(async () => FAIL)

    await expect(access.pollHealth('acme')).resolves.toEqual({ healthy: false, reason: 'no such service' })
    expect(run).toHaveBeenCalledTimes(3)
  })

  test('given SQL with values, should pass each value as its own argument and never inside the SQL', async () => {
    const { access, run } = setup(async () => ({ ...OK, stdout: '1\n' }))
    const hostile = `o'brien"; $(id)@acme.com`

    await expect(access.runSql('acme', `SELECT :'email'`, { email: hostile })).resolves.toBe('1')

    const [, args, options] = run.mock.calls[0]
    expect(options?.timeout).toBe(60_000)
    expect(args[12]).toContain('-v ON_ERROR_STOP=1 -v VERBOSITY=terse')
    expect(args.slice(0, 10)).toEqual([...COMPOSE, 'postgres'])
    expect(args.slice(-4)).toEqual(['sh', `SELECT :'email'`, '-v', `email=${hostile}`])
  })

  test('given failing SQL, should throw', async () => {
    const { access } = setup(async () => FAIL)

    await expect(access.runSql('acme', 'SELECT 1', {})).rejects.toThrow('no such service')
  })
})
