import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { decodeJwt } from "jose"
import { object, string } from "valibot"
import { createClient } from "../src/client.js"
import { OauthError } from "../src/error.js"
import { issuer } from "../src/issuer.js"
import { Provider } from "../src/provider/provider.js"
import { MemoryStorage } from "../src/storage/memory.js"
import { createSubjects } from "../src/subject.js"

beforeEach(() => setSystemTime(new Date("2024-01-01T12:00:00Z")))
afterEach(() => setSystemTime())

const APP = "https://app.example.com/callback"
const subjects = createSubjects({
  user: object({ id: string(), role: string() }),
})

function setup(options: Partial<Parameters<typeof issuer>[0]> = {}) {
  const auth = issuer({
    subjects,
    storage: MemoryStorage(),
    allow: async ({ clientID, redirectURI }: any) => {
      if (clientID === "broken") throw new Error("no such client")
      return clientID === "web" && redirectURI === APP
    },
    providers: {
      dummy: {
        type: "dummy",
        init(route, ctx) {
          route.get("/authorize", (c) => ctx.success(c, {}))
          route.get("/fail", () => {
            throw new Error("arn:aws:dynamodb:secret-table")
          })
        },
      } satisfies Provider<{}>,
    },
    success: async (ctx: any) => ctx.subject("user", { id: "1", role: "old" }),
    ...options,
  } as any)
  const get = (path: string, cookie = "") =>
    auth.request(`https://auth.example.com${path}`, { headers: { cookie } })
  const post = (path: string, form: Record<string, string>) =>
    auth.request(`https://auth.example.com${path}`, {
      method: "POST",
      body: new URLSearchParams(form),
    })
  const start = (extra = "") =>
    get(
      `/authorize?client_id=web&redirect_uri=${APP}&response_type=code${extra}`,
    )
  async function code() {
    const first = await start()
    const second = await get(
      new URL(first.headers.get("location")!, "https://auth.example.com")
        .pathname,
      first.headers.get("set-cookie")!,
    )
    return new URL(second.headers.get("location")!).searchParams.get("code")!
  }
  const exchange = (value: string) =>
    post("/token", {
      grant_type: "authorization_code",
      code: value,
      client_id: "web",
      redirect_uri: APP,
    })
  const refresh = (token: string) =>
    post("/token", { grant_type: "refresh_token", refresh_token: token })
  const signIn = async () =>
    (await (await exchange(await code())).json()) as {
      access_token: string
      refresh_token: string
    }
  return { auth, get, post, start, code, exchange, refresh, signIn }
}

test("two exchanges of one code at the same moment give one set of tokens", async () => {
  const { code, exchange } = setup()
  const value = await code()
  const both = await Promise.all([exchange(value), exchange(value)])
  expect(both.map((r) => r.status).sort()).toEqual([200, 400])
})

test("a client that isn't allowed is never sent anywhere", async () => {
  const { get } = setup()
  for (const query of [
    `client_id=web&redirect_uri=https://evil.example/&response_type=code`,
    `client_id=other&redirect_uri=${APP}&response_type=code`,
    `client_id=broken&redirect_uri=${APP}&response_type=code`,
    `redirect_uri=https://evil.example/&response_type=code`,
    `client_id=web&redirect_uri=https://evil.example/`,
  ]) {
    const response = await get(`/authorize?${query}`)
    expect([response.status, response.headers.get("location")]).toEqual([
      400,
      null,
    ])
  }
})

test("a provider we don't have is not a way to another site", async () => {
  const { start } = setup()
  for (const provider of ["/evil.example", "constructor", "nope"])
    expect((await start(`&provider=${provider}`)).status).toBe(400)
  expect((await start("&provider=dummy")).headers.get("location")).toBe(
    "/dummy/authorize",
  )
})

test("a message from inside never ends up in the address", async () => {
  const { get, start } = setup()
  const response = await get(
    "/dummy/fail",
    (await start()).headers.get("set-cookie")!,
  )
  const location = response.headers.get("location")!
  expect(location).toStartWith(APP)
  expect(location).toContain("error=server_error")
  expect(location).not.toContain("secret-table")
})

test("a refused sign-in goes back with the state it came with", async () => {
  const { start, get } = setup({
    success: async () => {
      throw new OauthError("access_denied", "Not invited")
    },
  } as any)
  const first = await start("&state=from-the-app")
  const answer = await get("/dummy/authorize", first.headers.get("set-cookie")!)
  const back = new URL(answer.headers.get("location")!)
  expect(back.origin + back.pathname).toBe(APP)
  expect(Object.fromEntries(back.searchParams)).toEqual({
    error: "access_denied",
    error_description: "Not invited",
    state: "from-the-app",
  })
})

test("a changed role is in the next access token, and stays", async () => {
  let role: string | undefined = "new"
  const { signIn, refresh } = setup({
    refresh: async ({ properties }: any) => role && { ...properties, role },
  } as any)
  const tokens = await signIn()
  const roleOf = (token: string) => (decodeJwt(token) as any).properties.role
  expect(roleOf(tokens.access_token)).toBe("old")
  const next = await (await refresh(tokens.refresh_token)).json()
  expect(roleOf(next.access_token)).toBe("new")
  role = undefined
  const last = await (await refresh(next.refresh_token)).json()
  expect(roleOf(last.access_token)).toBe("new")
})

test("a refresh hook can refuse, and the client hears why", async () => {
  const { signIn, refresh } = setup({
    refresh: async () => {
      throw new OauthError("access_denied", "This account is blocked")
    },
  } as any)
  const tokens = await signIn()
  const refused = await refresh(tokens.refresh_token)
  expect(refused.status).toBe(400)
  expect(await refused.json()).toEqual({
    error: "access_denied",
    error_description: "This account is blocked",
  })
})

test("a refresh hook that fails leaves the sign-in as it was", async () => {
  let down = true
  const { signIn, refresh } = setup({
    refresh: async () => {
      if (down) throw new Error("the database is away")
    },
  } as any)
  const tokens = await signIn()
  const failed = await refresh(tokens.refresh_token)
  expect(failed.status).toBe(500)
  expect(await failed.json()).toEqual({
    error: "server_error",
    error_description: "Something went wrong, please try again",
  })
  down = false
  setSystemTime(new Date("2024-01-01T13:00:00Z"))
  expect((await refresh(tokens.refresh_token)).status).toBe(200)
})

test("signing out ends the sign-in, also with a token that was already replaced", async () => {
  const { signIn, refresh, post } = setup()
  const tokens = await signIn()
  const other = await signIn()
  const next = await (await refresh(tokens.refresh_token)).json()
  expect((await post("/revoke", { token: tokens.refresh_token })).status).toBe(
    200,
  )
  expect((await refresh(tokens.refresh_token)).status).toBe(400)
  expect((await refresh(next.refresh_token)).status).toBe(400)
  expect((await refresh(other.refresh_token)).status).toBe(200)
  expect((await post("/revoke", {})).status).toBe(400)
  expect((await post("/revoke", { token: "unknown" })).status).toBe(200)
})

test("signing out ends the sign-in, however often somebody else refreshed it", async () => {
  const { signIn, refresh, post } = setup()
  const { refresh_token } = await signIn()
  let copy = refresh_token
  for (let i = 0; i < 25; i++)
    copy = (await (await refresh(copy)).json()).refresh_token
  await post("/revoke", { token: refresh_token })
  expect((await refresh(copy)).status).toBe(400)
})

test("an old token that comes back ends its own sign-in, and no other", async () => {
  const { signIn, refresh } = setup({ ttl: { reuse: 60, retention: 3600 } })
  const { refresh_token } = await signIn()
  const other = await signIn()
  const next = await (await refresh(refresh_token)).json()
  setSystemTime(new Date("2024-01-01T12:30:00Z"))
  expect((await refresh(refresh_token)).status).toBe(400)
  expect((await refresh(next.refresh_token)).status).toBe(400)
  expect((await refresh(other.refresh_token)).status).toBe(200)
})

test("extra claims are signed into the access token and can't replace its own", async () => {
  const { auth, signIn } = setup({
    claims: async ({ subject, expires, clientID }: any) => ({
      edge: `${subject}|${expires}|${clientID}`,
      sub: "somebody else",
      exp: 1,
    }),
  } as any)
  const { access_token } = await signIn()
  const token = decodeJwt(access_token)
  expect(token.edge).toBe(`${token.sub}|${token.exp}|web`)
  expect(token.sub).toStartWith("user:")
  const client = createClient({
    issuer: "https://auth.example.com",
    clientID: "web",
    fetch: (a, b) => Promise.resolve(auth.request(a, b)),
  })
  const verified = await client.verify(subjects, access_token)
  expect(verified.err).toBeUndefined()
})

test("the keys work again after the storage failed once", async () => {
  const memory = MemoryStorage()
  let failures = 1
  const { get } = setup({
    storage: {
      ...memory,
      async *scan(prefix) {
        if (failures-- > 0) throw new Error("storage is down")
        yield* memory.scan(prefix)
      },
    },
  })
  expect((await get("/.well-known/jwks.json")).status).not.toBe(200)
  expect((await get("/.well-known/jwks.json")).status).toBe(200)
})
