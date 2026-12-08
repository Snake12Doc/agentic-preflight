import { StdioClientTransport, type StdioServerParameters } from "@modelcontextprotocol/client/stdio";

const CLOSE_CONFIRMATION_MS = 1_000;

export class ManagedStdioTransport extends StdioClientTransport {
  #spawned = false;
  #closed = false;
  #closing: Promise<void> | undefined;
  #closedEvent: Promise<void>;

  constructor(params: StdioServerParameters) {
    super(params);
    this.#closedEvent = new Promise<void>((resolve) => {
      this.onclose = () => {
        this.#closed = true;
        resolve();
      };
    });
  }

  get terminated(): boolean {
    return !this.#spawned || this.#closed;
  }

  override async start(): Promise<void> {
    const starting = super.start();
    // SDK 2.0.0 spawns synchronously, but clears pid as soon as close() begins.
    this.#spawned = this.pid !== null;
    await starting;
  }

  override close(): Promise<void> {
    return this.#closing ??= this.#closeOnce();
  }

  async #closeOnce(): Promise<void> {
    // The SDK also calls close() without awaiting it on initialize failures.
    await super.close().catch(() => {});
    if (this.terminated) return;

    // The SDK may finish close() after sending SIGKILL, before the close event.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#closedEvent,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_CONFIRMATION_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
