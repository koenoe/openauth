export interface StorageAdapter {
  get(key: string[]): Promise<Record<string, any> | undefined>
  /**
   * Deletes an item. Where the adapter can tell, it returns whether this call is the one that
   * deleted it, so two requests racing for a single-use code can't both have it.
   */
  remove(key: string[]): Promise<boolean | void>
  set(key: string[], value: any, expiry?: Date): Promise<void>
  scan(prefix: string[]): AsyncIterable<[string[], any]>
  /**
   * Adds one to the counter on an existing item while it's below `max`. Returns the new count, or
   * undefined (nothing written) when the item is missing or at the limit. Atomic.
   */
  incr?(key: string[], max: number): Promise<number | undefined>
  /**
   * Adds `step` to a counter while it's below `max`, creating it with its expiry when it's missing.
   * Returns the new count, or undefined (nothing written) at the limit. Atomic. An item made here
   * only holds the count: keep it out of anything `get` or `scan` reads. The `id` is for `uncount`.
   */
  count?(
    key: string[],
    max: number,
    expiry: Date,
    step?: number,
    id?: string,
  ): Promise<number | undefined>
  /**
   * Takes back the one that was counted with this `id`, as long as nothing was counted after it.
   * Otherwise nothing changes, so asking again never takes off another. Atomic.
   */
  uncount?(key: string[], id: string): Promise<void>
}

const SEPERATOR = String.fromCharCode(0x1f)

const NO_COUNTERS =
  "This storage adapter has no counters. Use DynamoStorage or MemoryStorage."

export function joinKey(key: string[]) {
  return key.join(SEPERATOR)
}

export function splitKey(key: string) {
  return key.split(SEPERATOR)
}

export namespace Storage {
  function encode(key: string[]) {
    return key.map((k) => k.replaceAll(SEPERATOR, ""))
  }
  export function get<T>(adapter: StorageAdapter, key: string[]) {
    return adapter.get(encode(key)) as Promise<T | null>
  }

  export function set(
    adapter: StorageAdapter,
    key: string[],
    value: any,
    ttl?: number,
  ) {
    const expiry = ttl ? new Date(Date.now() + ttl * 1000) : undefined
    return adapter.set(encode(key), value, expiry)
  }

  export function remove(adapter: StorageAdapter, key: string[]) {
    return adapter.remove(encode(key))
  }

  export function scan<T>(
    adapter: StorageAdapter,
    key: string[],
  ): AsyncIterable<[string[], T]> {
    return adapter.scan(encode(key))
  }

  /** See `StorageAdapter.incr`. */
  export function incr(adapter: StorageAdapter, key: string[], max: number) {
    if (!adapter.incr) throw new Error(NO_COUNTERS)
    return adapter.incr(encode(key), max)
  }

  /** See `StorageAdapter.count`. The `ttl` is in seconds, like in `set`. */
  export function count(
    adapter: StorageAdapter,
    key: string[],
    max: number,
    ttl: number,
    step?: number,
    id?: string,
  ) {
    if (!adapter.count) throw new Error(NO_COUNTERS)
    return adapter.count(
      encode(key),
      max,
      new Date(Date.now() + ttl * 1000),
      step,
      id,
    )
  }

  /** See `StorageAdapter.uncount`. */
  export function uncount(adapter: StorageAdapter, key: string[], id: string) {
    if (!adapter.uncount) throw new Error(NO_COUNTERS)
    return adapter.uncount(encode(key), id)
  }
}
