// Copied from BrandonMJohnson/codex-client
// https://github.com/BrandonMJohnson/codex-client/blob/9bbdd711d03d24ae54e1bd1b4833e0c029edec37/src/transport/listenerSet.ts
// Copyright (c) 2026 BrandonMJohnson. MIT License, see ./LICENSE. Unmodified unless noted below.

export class ListenerSet<TListener extends (...args: never[]) => void> {
  readonly #listeners = new Set<TListener>();

  public add(listener: TListener): () => void {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  }

  public notify(...args: Parameters<TListener>): void {
    for (const listener of this.#listeners) {
      listener(...args);
    }
  }

  public clear(): void {
    this.#listeners.clear();
  }
}
