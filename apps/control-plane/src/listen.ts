import { createApp } from './app.js';
import { getPort } from './config.js';

/** Starts AICC on loopback and returns its address, or null when it could not start. */
export async function listen(): Promise<string | null> {
  const app = createApp();
  const host = '127.0.0.1';
  const port = getPort();

  try {
    const address = await app.listen({ host, port });
    process.stdout.write(`AI Command Center: ${address}\n`);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        app.close().catch((error: unknown) => {
          console.error(error);
          process.exitCode = 1;
        });
      });
    }
    return address;
  } catch (error) {
    console.error(error);
    await app.close();
    process.exitCode = 1;
    return null;
  }
}
