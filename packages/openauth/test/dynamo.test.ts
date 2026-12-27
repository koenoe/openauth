import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { DynamoStorage } from "../src/storage/dynamo.js"
import { Storage } from "../src/storage/storage.js"

type Recorded = { action: string; body: Record<string, unknown> }

let server: ReturnType<typeof Bun.serve>
let calls: Recorded[] = []
let reply: (call: Recorded) => Response = () => Response.json({})
let prevEnv: Record<string, string | undefined>

beforeAll(() => {
  prevEnv = {
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    AWS_REGION: process.env.AWS_REGION,
  }
  process.env.AWS_ACCESS_KEY_ID = "test"
  process.env.AWS_SECRET_ACCESS_KEY = "test"
  process.env.AWS_REGION = "eu-west-2"

  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const action = (req.headers.get("x-amz-target") ?? "").replace(
        "DynamoDB_20120810.",
        "",
      )
      const body = (await req.json()) as Record<string, unknown>
      const call = { action, body }
      calls.push(call)
      return reply(call)
    },
  })
})

afterAll(() => {
  server.stop(true)
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

beforeEach(() => {
  calls = []
  reply = () => Response.json({})
})

const open = () =>
  DynamoStorage({ table: "counters", endpoint: server.url.origin })

describe("DynamoStorage count with step 0", () => {
  test("uses a strongly consistent GetItem with only n and returns 0 when missing", async () => {
    const storage = open()
    expect(await Storage.count(storage, ["emails", "10"], 100, 60, 0)).toBe(0)
    expect(calls).toEqual([
      {
        action: "GetItem",
        body: {
          TableName: "counters",
          ConsistentRead: true,
          Key: { pk: { S: "emails" }, sk: { S: "10" } },
          ProjectionExpression: "#n",
          ExpressionAttributeNames: { "#n": "n" },
        },
      },
    ])
  })

  test("returns the number below max and undefined at or above max, even when expired in DynamoDB", async () => {
    const storage = open()
    const expired = String(Math.floor(Date.now() / 1000) - 3600)

    reply = () =>
      Response.json({ Item: { n: { N: "4" }, expiry: { N: expired } } })
    expect(await Storage.count(storage, ["emails", "10"], 5, 60, 0)).toBe(4)

    reply = () =>
      Response.json({ Item: { n: { N: "5" }, expiry: { N: expired } } })
    expect(
      await Storage.count(storage, ["emails", "10"], 5, 60, 0),
    ).toBeUndefined()

    reply = () => Response.json({ Item: { n: { N: "7" } } })
    expect(
      await Storage.count(storage, ["emails", "10"], 5, 60, 0),
    ).toBeUndefined()
  })

  test("propagates DynamoDB errors", async () => {
    const storage = open()
    reply = () =>
      new Response(
        JSON.stringify({
          __type: "com.amazonaws.dynamodb.v20120810#AccessDeniedException",
        }),
        {
          status: 400,
          statusText: "Bad Request",
        },
      )
    await expect(
      Storage.count(storage, ["emails", "10"], 5, 60, 0),
    ).rejects.toThrow("DynamoDB request failed: Bad Request")
  })

  test("still uses UpdateItem for non-zero steps and uncount", async () => {
    const storage = open()
    reply = () => Response.json({ Attributes: { n: { N: "1" } } })
    expect(
      await Storage.count(storage, ["emails", "10"], 5, 60, 1, "id-1"),
    ).toBe(1)
    expect(calls[0]).toMatchObject({
      action: "UpdateItem",
      body: { ExpressionAttributeValues: { ":id": { S: "id-1" } } },
    })

    await Storage.uncount(storage, ["emails", "10"], "id-1")
    expect(calls[1]?.action).toBe("UpdateItem")
  })
})
