import { expect, test } from "bun:test"
import { object, string } from "valibot"
import { aws, issuer } from "../src/issuer.js"
import { createSubjects } from "../src/subject.js"
import { MemoryStorage } from "../src/storage/memory.js"

const handler = aws(
  issuer({
    storage: MemoryStorage(),
    subjects: createSubjects({ user: object({ userID: string() }) }),
    allow: async () => true,
    providers: {
      dummy: {
        type: "dummy",
        init(route, ctx) {
          route.get("/authorize", (c) =>
            ctx.success(c, { email: "foo@bar.com" }),
          )
        },
      },
    },
    success: async (ctx) => ctx.subject("user", { userID: "123" }),
  }),
)

// A request as a Lambda function URL sends it
const get = (rawPath: string, rawQueryString = "", cookies: string[] = []) =>
  handler({
    version: "2.0",
    routeKey: "$default",
    rawPath,
    rawQueryString,
    cookies,
    headers: { host: "auth.example.com" },
    isBase64Encoded: false,
    body: null,
    requestContext: {
      accountId: "123456789012",
      apiId: "abc",
      domainName: "auth.example.com",
      http: { method: "GET", path: rawPath, protocol: "HTTP/1.1" },
      requestId: "1",
      routeKey: "$default",
      stage: "$default",
    },
  } as never) as Promise<{
    statusCode: number
    headers: Record<string, string>
    cookies: string[]
  }>

test("signs in through a Lambda function URL", async () => {
  const start = await get(
    "/authorize",
    "client_id=web&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback&response_type=code&state=abc",
  )
  expect(start.statusCode).toBe(302)
  expect(start.headers.location).toBe("/dummy/authorize")
  const cookies = start.cookies.map((cookie) => cookie.split(";")[0]!)
  expect(cookies).toEqual([expect.stringMatching(/^authorization=.+/)])

  const done = await get("/dummy/authorize", "", cookies)
  expect(done.statusCode).toBe(302)
  const back = new URL(done.headers.location!)
  expect(back.origin + back.pathname).toBe("https://app.example.com/callback")
  expect(back.searchParams.get("state")).toBe("abc")
  expect(back.searchParams.get("code")).toMatch(/.+/)
})
