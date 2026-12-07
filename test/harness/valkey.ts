import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

// The image compose's scale profile runs, so tests and the stack talk to the same server.
export const VALKEY_IMAGE =
  'valkey/valkey:9.0.8-alpine@sha256:872ac731782f040b1ce95c35b67e48bdcaaee7f229a314378e3124877940803a';

export interface Valkey {
  readonly url: string;
  readonly container: StartedTestContainer;
  stop(): Promise<void>;
}

/** On a random host port, or the one given, so a client opened earlier finds it there. */
export async function startValkey(hostPort?: number): Promise<Valkey> {
  const container = await new GenericContainer(VALKEY_IMAGE)
    .withExposedPorts(hostPort === undefined ? 6379 : { container: 6379, host: hostPort })
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .start();
  return {
    url: `redis://${container.getHost()}:${String(container.getMappedPort(6379))}`,
    container,
    stop: async () => {
      await container.stop();
    },
  };
}
