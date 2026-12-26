import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test"
import { object, string } from "valibot"
import { issuer } from "../src/issuer.js"
import {
  CodeProvider,
  CodeProviderConfig,
  CodeProviderError,
  CodeProviderState,
} from "../src/provider/code.js"
import { MemoryStorage } from "../src/storage/memory.js"
import { createSubjects } from "../src/subject.js"

const NOW = new Date("2024-01-01T12:00:00Z")
const minutes = (n: number) => setSystemTime(new Date(NOW.getTime() + n * 6e4))
const subjects = createSubjects({ user: object({ email: string() }) })

beforeEach(() => setSystemTime(NOW))
afterEach(() => setSystemTime())

/** A sign-in server that keeps the codes it sends, and browsers to visit it with. */
function setup(config: Partial<CodeProviderConfig> = {}) {
  const sent: string[] = []
  const auth = issuer({
    subjects,
    storage: MemoryStorage(),
    allow: async () => true,
    providers: {
      code: CodeProvider({
        sendCode: async (_claims, code) => {
          sent.push(code)
        },
        request: async (_req, state, _form, error) =>
          Response.json({ state, error }),
        ...config,
      }),
    },
    success: async (ctx, value) =>
      ctx.subject("user", { email: value.claims.email }),
  })
  function browser(headers: Record<string, string> = {}) {
    const cookies = new Map<string, string>()
    async function go(path: string, form?: Record<string, string>) {
      const response = await auth.request(`https://auth.example.com${path}`, {
        method: form ? "POST" : "GET",
        body: form && new URLSearchParams(form),
        headers: {
          ...headers,
          cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        },
      })
      for (const cookie of response.headers.getSetCookie()) {
        const [name, ...value] = cookie.split(";")[0].split("=")
        cookies.set(name, value.join("="))
      }
      if (response.status === 302) return { signedIn: true as const }
      return (await response.json()) as {
        signedIn?: undefined
        state: CodeProviderState
        error?: CodeProviderError
      }
    }
    return {
      open: (client = "web") =>
        go(
          `/authorize?client_id=${client}&redirect_uri=https://app.example.com/callback&response_type=code&provider=code`,
        ),
      ask: (email = "a@example.com") =>
        go("/code/authorize", { action: "request", email }),
      resend: (email = "a@example.com") =>
        go("/code/authorize", { action: "resend", email }),
      type: (code: string) => go("/code/authorize", { action: "verify", code }),
    }
  }
  return { sent, browser }
}

const wrong = (code: string) => (code === "000000" ? "111111" : "000000")

test("the right code signs in, also with spaces and dashes in it", async () => {
  const { sent, browser } = setup()
  const b = browser()
  await b.open()
  await b.ask()
  const [code] = sent
  expect(
    (await b.type(` ${code.slice(0, 3)}-${code.slice(3)} `)).signedIn,
  ).toBe(true)
})

test("the code never leaves the server", async () => {
  const { sent, browser } = setup()
  const b = browser()
  await b.open()
  expect(JSON.stringify(await b.ask())).not.toContain(sent[0])
})

test("a code works once, also for two requests at the same moment", async () => {
  const { sent, browser } = setup()
  const b = browser()
  await b.open()
  await b.ask()
  const both = await Promise.all([b.type(sent[0]), b.type(sent[0])])
  expect(both.filter((r) => r.signedIn).length).toBe(1)
})

test("a code stops working after its time", async () => {
  const { sent, browser } = setup({ ttl: 300 })
  const b = browser()
  await b.open()
  await b.ask()
  minutes(5)
  expect((await b.type(sent[0])).error?.type).toBe("code_expired")
})

test("five wrong tries use a code up", async () => {
  const { sent, browser } = setup()
  const b = browser()
  await b.open()
  await b.ask()
  const errors = []
  for (let i = 0; i < 5; i++)
    errors.push((await b.type(wrong(sent[0]))).error?.type)
  expect(errors).toEqual([
    "invalid_code",
    "invalid_code",
    "invalid_code",
    "invalid_code",
    "code_expired",
  ])
  expect((await b.type(sent[0])).error?.type).toBe("code_expired")
})

test("a stranger asking for a code doesn't stop the one already sent", async () => {
  const { sent, browser } = setup()
  const owner = browser()
  const stranger = browser()
  await owner.open()
  await owner.ask()
  await stranger.open()
  await stranger.ask("A@example.com ")
  expect((await owner.type(sent[0])).signedIn).toBe(true)
})

describe("limits", () => {
  const source = (req: Request) => req.headers.get("x-network") ?? undefined

  test("five codes a quarter of an hour for one address", async () => {
    const { sent, browser } = setup()
    const b = browser()
    await b.open()
    await b.ask()
    for (let i = 0; i < 4; i++) await b.resend()
    const sixth = await b.resend()
    expect(sixth.error?.type).toBe("rate_limited")
    expect(sixth.signedIn || sixth.state.type).toBe("code")
    expect(sent.length).toBe(5)
    minutes(16)
    expect((await b.ask()).error).toBeUndefined()
  })

  test("ten codes an hour from one network, whatever the address", async () => {
    const { sent, browser } = setup({ source })
    const b = browser({ "x-network": "one" })
    await b.open()
    for (let i = 0; i < 10; i++) await b.ask(`${i}@example.com`)
    expect((await b.ask("more@example.com")).error?.type).toBe("send_limited")
    expect(sent.length).toBe(10)
    const other = browser({ "x-network": "two" })
    await other.open()
    expect((await other.ask("more@example.com")).error).toBeUndefined()
  })

  test("a limit for everybody together", async () => {
    const { sent, browser } = setup({ dailySends: 2 })
    const b = browser()
    await b.open()
    await b.ask("1@example.com")
    await b.ask("2@example.com")
    expect((await b.ask("3@example.com")).error?.type).toBe("send_limited")
    expect(sent.length).toBe(2)
  })

  test("ten wrong codes a day lock an address on that network only", async () => {
    const { sent, browser } = setup({ source })
    const stranger = browser({ "x-network": "one" })
    await stranger.open()
    const errors = []
    for (let i = 0; i < 10; i++) {
      if (i % 4 === 0) await stranger.ask()
      errors.push((await stranger.type(wrong(sent.at(-1)!))).error?.type)
    }
    expect(errors.at(-1)).toBe("too_many_tries")
    expect((await stranger.ask()).error?.type).toBe("too_many_tries")
    const owner = browser({ "x-network": "two" })
    await owner.open()
    await owner.ask()
    expect((await owner.type(sent.at(-1)!)).signedIn).toBe(true)
  })
})

test("an address the app refuses is never counted or sent to", async () => {
  const { sent, browser } = setup({
    checkClaims: async (claims) =>
      claims.email.includes("@")
        ? undefined
        : { type: "invalid_claim", key: "email", value: claims.email },
  })
  const b = browser()
  await b.open()
  expect((await b.ask("nobody")).error?.type).toBe("invalid_claim")
  expect(sent.length).toBe(0)
})

test("a fixed code is sent to nobody and works for its own client only", async () => {
  const { sent, browser } = setup({
    fixedCode: (claims, client) =>
      claims.email === "review@example.com" && client === "ios"
        ? "424242"
        : undefined,
  })
  const b = browser()
  await b.open("ios")
  await b.ask("review@example.com")
  expect(sent.length).toBe(0)
  await b.open("web")
  const c = browser()
  await c.open("ios")
  await c.ask("review@example.com")
  expect((await c.type("424242")).signedIn).toBe(true)
  const web = browser()
  await web.open("web")
  await web.ask("review@example.com")
  expect(sent.length).toBe(1)
})
