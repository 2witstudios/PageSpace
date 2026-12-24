import { describe, test, expect } from 'vitest'
import { hasExistingStack } from '../existing-stack'
import { createMockExecutor } from '../shell-executor'

const answer = (stdout: string, exitCode = 0) => createMockExecutor([{ stdout, stderr: 'daemon down', exitCode }])

describe('hasExistingStack', () => {
  test('given Docker holds something of the project, should say so', async () => {
    expect(await hasExistingStack(answer('abc123\n'), 'acme')).toBe(true)
    expect(await hasExistingStack(answer('\n'), 'acme')).toBe(false)
  })

  test('given Docker cannot be asked, should throw instead of answering no', async () => {
    await expect(hasExistingStack(answer('', 1), 'acme')).rejects.toThrow('daemon down')
  })

  test('given a new control plane without a tenants folder, should not depend on that folder', async () => {
    const executor = answer('')

    await hasExistingStack(executor, 'acme')

    // A folder that does not exist makes the real command fail before it starts
    expect(executor.history[0].options?.cwd).toBeUndefined()
    expect(executor.history[0].options?.timeout).toBeGreaterThan(0)
  })
})
