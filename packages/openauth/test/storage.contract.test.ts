import { afterAll, describe, expect, test } from "bun:test"
import { DynamoStorage } from "../src/storage/dynamo.js"
import { MemoryStorage } from "../src/storage/memory.js"
import { Storage, StorageAdapter } from "../src/storage/storage.js"

// What the sign-in server counts on, the same for every adapter with counters. DynamoDB runs against
// a real table (keys `pk` and `sk`) when OPENAUTH_TEST_TABLE names one, with credentials from the
// environment: a stand-in would only prove that it behaves the way we imagine DynamoDB does.
const adapters: [string, () => StorageAdapter][] = [
  ["memory", () => MemoryStorage()],
]
const table = process.env.OPENAUTH_TEST_TABLE
if (table) adapters.push(["dynamo", () => DynamoStorage({ table })])

describe.each(adapters)("%s", (_name, open) => {
  const storage = open()
  const run = crypto.randomUUID()
  const used: string[][] = []
  /** A key of this run only, cleaned up at the end. */
  const key = (...rest: string[]) => {
    const full = [`test-${run}`, ...rest]
    used.push(full)
    return full
  }
  const many = <T>(n: number, fn: () => Promise<T>) =>
    Promise.all(Array.from({ length: n }, fn))
  afterAll(async () => {
    for (const k of used) await Storage.remove(storage, k)
  })

  test("reads what was just written, and nothing once it expired", async () => {
    const live = key("a", "live")
    await Storage.set(storage, live, { code: "123456" }, 60)
    expect(await Storage.get<{}>(storage, live)).toEqual({ code: "123456" })
    const old = key("a", "old")
    await storage.set(old, { code: "1" }, new Date(Date.now() - 5000))
    expect(await Storage.get(storage, old)).toBeFalsy()
  })

  test("a scan finds the live items of one address only", async () => {
    await Storage.set(storage, key("b", "one"), { n: 1 }, 60)
    await Storage.set(storage, key("b", "two"), { n: 2 }, 60)
    await storage.set(key("b", "old"), { n: 3 }, new Date(Date.now() - 5000))
    await Storage.set(storage, key("c", "one"), { n: 4 }, 60)
    const found: unknown[] = []
    for await (const [, value] of Storage.scan(storage, [`test-${run}`, "b"]))
      found.push(value)
    expect(found).toEqual([{ n: 1 }, { n: 2 }])
  })

  test("what a scan finds can be deleted by the key it gives", async () => {
    const prefix = key("scanned")
    await Storage.set(storage, [...prefix, "a"], { n: 1 }, 60)
    const found = await Array.fromAsync(Storage.scan(storage, prefix))
    for (const [k] of found) await Storage.remove(storage, k)
    expect(await Storage.get(storage, [...prefix, "a"])).toBeFalsy()
  })

  test("of ten that delete one item, one is told it did", async () => {
    const k = key("d", "once")
    await Storage.set(storage, k, { code: "1" }, 60)
    const told = await many(10, () => Storage.remove(storage, k))
    expect(told.filter((x) => x === true).length).toBe(1)
    expect(told.filter((x) => x === false).length).toBe(9)
  })

  test("tries on an item stop at the limit, and the item stays readable", async () => {
    const k = key("e", "tries")
    await Storage.set(storage, k, { code: "1" }, 60)
    const counts = await many(12, () => Storage.incr(storage, k, 5))
    expect(counts.filter((x) => x !== undefined).sort()).toEqual([
      1, 2, 3, 4, 5,
    ])
    expect(await Storage.get<{}>(storage, k)).toEqual({ code: "1" })
  })

  test("tries on an item that's gone create nothing", async () => {
    const k = key("e", "gone")
    expect(await Storage.incr(storage, k, 5)).toBeUndefined()
    expect(await Storage.remove(storage, k)).toBe(false)
  })

  test("a counter starts itself and stops at the limit", async () => {
    const k = key("f", "counter")
    const counts = await many(12, () => Storage.count(storage, k, 4, 60))
    expect(counts.filter((x) => x !== undefined).sort()).toEqual([1, 2, 3, 4])
  })

  test("a step of zero reads the counter and says when it's full", async () => {
    const k = key("f", "peek")
    expect(await Storage.count(storage, k, 2, 60, 0)).toBe(0)
    expect(await Storage.remove(storage, k)).toBe(false)
    await Storage.count(storage, k, 2, 60)
    expect(await Storage.count(storage, k, 2, 60, 0)).toBe(1)
    await Storage.count(storage, k, 2, 60)
    expect(await Storage.count(storage, k, 2, 60, 0)).toBeUndefined()
  })

  test("one that was counted can be taken back once, and never another", async () => {
    const k = key("f", "back")
    const now = () => Storage.count(storage, k, 9, 60, 0)
    await Storage.count(storage, k, 9, 60)
    await Storage.count(storage, k, 9, 60, 1, "a")
    expect(await now()).toBe(2)
    await many(5, () => Storage.uncount(storage, k, "a"))
    expect(await now()).toBe(1)
    // Back at the same number, but now it's of somebody else
    await Storage.count(storage, k, 9, 60, 1, "b")
    await Storage.uncount(storage, k, "a")
    expect(await now()).toBe(2)
    // Something was counted after it
    await Storage.count(storage, k, 9, 60)
    await Storage.uncount(storage, k, "b")
    expect(await now()).toBe(3)
  })

  test("the last one before the limit can be taken back too, and nothing gets below zero", async () => {
    const k = key("f", "full")
    await Storage.count(storage, k, 1, 60, 1, "a")
    expect(await Storage.count(storage, k, 1, 60, 1, "b")).toBeUndefined()
    await Storage.uncount(storage, k, "b")
    await many(2, () => Storage.uncount(storage, k, "a"))
    expect(await Storage.count(storage, k, 1, 60, 0)).toBe(0)
    const never = key("f", "never")
    await Storage.uncount(storage, never, "a")
    expect(await Storage.count(storage, never, 1, 60, 0)).toBe(0)
  })
})
