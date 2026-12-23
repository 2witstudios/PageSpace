import type { ShellExecutor } from './shell-executor'

const DOCKER_ANSWER_TIMEOUT_MS = 30_000

/** Whether Docker holds any container or volume of the tenant's Compose project, running or not. */
export async function hasExistingStack(executor: ShellExecutor, slug: string): Promise<boolean> {
  const project = `label=com.docker.compose.project=ps-${slug}`
  const result = await executor.exec(
    `docker ps -aq --filter ${project} && docker volume ls -q --filter ${project}`,
    // No cwd: the tenants folder does not exist until the first tenant is created
    { timeout: DOCKER_ANSWER_TIMEOUT_MS }
  )
  if (result.exitCode !== 0) {
    throw new Error(`Could not check Docker for ps-${slug}: ${result.stderr}`)
  }
  return result.stdout.trim() !== ''
}
