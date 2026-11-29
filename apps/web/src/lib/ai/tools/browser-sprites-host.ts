/**
 * The real Sprites platform behind the browser substrate's narrow
 * `SpritesHost`/`SpriteShell` seams — I/O only, no decisions. A service's
 * log stream is closed as soon as the service is created: the substrate
 * watches the worker through its health endpoint, and an open stream per
 * session would hold a connection in this process for the session's life.
 */
import type { SpritesClient } from '@fly/sprites';
import type { SpriteHandle, SpritesHost, SpriteShell } from '@pagespace/browser-worker/sprites-substrate-adapter';

type Sprite = Awaited<ReturnType<SpritesClient['getSprite']>>;

const handleOf = (sprite: Sprite): SpriteHandle => ({
  name: sprite.name,
  url: (sprite as { url?: string }).url,
  updateNetworkPolicy: (policy) => sprite.updateNetworkPolicy(policy),
  createService: async (serviceName, config) => {
    const logs = await sprite.createService(serviceName, config);
    logs.close();
  },
  deleteService: (serviceName) => sprite.deleteService(serviceName),
});

export function createSpritesHost(client: SpritesClient): SpritesHost {
  return {
    createSprite: async (name, config) => handleOf(await client.createSprite(name, config)),
    getSprite: async (name) => handleOf(await client.getSprite(name)),
    listSprites: async (prefix) => {
      const found: { name: string; status: string }[] = [];
      let continuationToken: string | undefined;
      do {
        const page = await client.listSprites({ prefix, continuationToken });
        found.push(...page.sprites.map((sprite) => ({ name: sprite.name, status: sprite.status })));
        continuationToken = page.hasMore ? page.nextContinuationToken : undefined;
      } while (continuationToken !== undefined);
      return found;
    },
    deleteSprite: (name) => client.deleteSprite(name),
  };
}

export function createSpriteShell(client: SpritesClient): SpriteShell {
  return {
    run: async (spriteName, script) => {
      const sprite = await client.getSprite(spriteName);
      // `exec` does not run a shell string; bash does. A non-zero exit rejects with the result attached.
      return sprite.execFile('bash', ['-lc', script]).then(
        (result) => ({ exitCode: result.exitCode ?? 0, stdout: String(result.stdout ?? '') }),
        (error: { exitCode?: number; stdout?: unknown }) => ({ exitCode: typeof error.exitCode === 'number' ? error.exitCode : -1, stdout: String(error.stdout ?? '') }),
      );
    },
    writeFile: async (spriteName, path, content) => {
      const sprite = await client.getSprite(spriteName);
      await sprite.filesystem().writeFile(path, Buffer.from(content));
    },
  };
}
