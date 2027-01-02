/**
 * Configures a provider that supports pin code authentication. This is usually paired with the
 * `CodeUI`.
 *
 * ```ts
 * import { CodeUI } from "@openauthjs/openauth/ui/code"
 * import { CodeProvider } from "@openauthjs/openauth/provider/code"
 *
 * export default issuer({
 *   providers: {
 *     code: CodeProvider(
 *       CodeUI({
 *         copy: {
 *           code_info: "We'll send a pin code to your email"
 *         },
 *         sendCode: (claims, code) => console.log(claims.email, code)
 *       })
 *     )
 *   },
 *   // ...
 * })
 * ```
 *
 * You can customize the provider using.
 *
 * ```ts {7-9}
 * const ui = CodeUI({
 *   // ...
 * })
 *
 * export default issuer({
 *   providers: {
 *     code: CodeProvider(
 *       { ...ui, length: 4 }
 *     )
 *   },
 *   // ...
 * })
 * ```
 *
 * Behind the scenes, the `CodeProvider` expects callbacks that implements request handlers
 * that generate the UI for the following.
 *
 * ```ts
 * CodeProvider({
 *   // ...
 *   request: (req, state, form, error) => Promise<Response>
 * })
 * ```
 *
 * This allows you to create your own UI.
 *
 * @packageDocumentation
 */
import { Context } from "hono"
import { Provider } from "./provider.js"
import { Storage } from "../storage/storage.js"
import { generateUnbiasedDigits, timingSafeCompare } from "../random.js"

export interface CodeProviderConfig<
  Claims extends Record<string, string> = Record<string, string>,
> {
  /**
   * The length of the pin code.
   *
   * @default 6
   */
  length?: number
  /**
   * How long a sent code works, in seconds.
   *
   * @default 600
   */
  ttl?: number
  /**
   * Checks a claim before anything is counted or sent. An error is answered like one from `sendCode`.
   */
  checkClaims?: (claims: Claims) => Promise<CodeProviderError | undefined>
  /**
   * Who is asking for a code, for example the network of the request. Each source gets 10 sends an
   * hour and 30 a day. Without a source only `dailySends` applies.
   */
  source?: (req: Request) => string | undefined
  /**
   * The most codes sent in one UTC day, for everybody together. The send that reaches half of it logs
   * `AUTH CODE SENDS HALF`, to put an alarm on. No limit when it's not set.
   */
  dailySends?: number
  /**
   * A code you pick yourself for a claim and the client that signs in, instead of a random one. For
   * example for a reviewer who can't read the email. Nothing is sent for it.
   */
  fixedCode?: (
    claims: Claims,
    clientID: string | undefined,
  ) => Promise<string | undefined> | string | undefined
  /**
   * The request handler to generate the UI for the code flow.
   *
   * Takes the standard [`Request`](https://developer.mozilla.org/en-US/docs/Web/API/Request)
   * and optionally [`FormData`](https://developer.mozilla.org/en-US/docs/Web/API/FormData)
   * ojects.
   *
   * Also passes in the current `state` of the flow and any `error` that occurred.
   *
   * Expects the [`Response`](https://developer.mozilla.org/en-US/docs/Web/API/Response) object
   * in return.
   */
  request: (
    req: Request,
    state: CodeProviderState,
    form?: FormData,
    error?: CodeProviderError,
  ) => Promise<Response>
  /**
   * Callback to send the pin code to the user.
   *
   * @example
   * ```ts
   * {
   *   sendCode: async (claims, code) => {
   *     // Send the code through the email or phone number based on the claims
   *   }
   * }
   * ```
   */
  sendCode: (claims: Claims, code: string) => Promise<void | CodeProviderError>
}

/**
 * The state of the code flow.
 *
 * | State | Description |
 * | ----- | ----------- |
 * | `start` | The user is asked to enter their email address or phone number to start the flow. |
 * | `code` | The user needs to enter the pin code to verify their _claim_. |
 */
export type CodeProviderState =
  | {
      type: "start"
    }
  | {
      type: "code"
      resend?: boolean
      /** The code itself is in the storage, under this nonce. */
      nonce: string
      claims: Record<string, string>
    }

/**
 * The errors that can happen on the code flow.
 *
 * | Error | Description |
 * | ----- | ----------- |
 * | `invalid_code` | The code is invalid, or from before the last sign-in. |
 * | `invalid_claim` | The _claim_, email or phone number, is invalid. |
 * | `code_expired` | The code expired, or had too many wrong tries. |
 * | `rate_limited` | Too many codes sent for this claim. |
 * | `send_limited` | Too many codes sent from this source, or today. |
 * | `send_failed` | The code couldn't be sent. |
 * | `too_many_tries` | Too many wrong codes for this claim today. |
 */
export type CodeProviderError =
  | {
      type: "invalid_code"
    }
  | {
      type: "invalid_claim"
      key: string
      value: string
    }
  | {
      type:
        | "code_expired"
        | "rate_limited"
        | "send_limited"
        | "send_failed"
        | "too_many_tries"
    }

// A code is an item in the storage, ["oauth:otp", claim, nonce] = { code, issuedAt }, with a counter
// of the tries on it. The state in the browser only holds the nonce. Every request for a code gets
// its own nonce, so asking for a new one (on another device, or by a stranger) never stops a code
// that was already sent.
//
// Signing in ends all of the claim's codes. They stay in the storage and answer like any other code to
// a wrong one, until their time is up. Would they go, then whoever asked for a code for somebody
// else's address could tell that its owner signed in, and so that the address is known here.
//
// An item is kept for the send window and only written after a successful send, so the items also
// count the sends. The other limits are counters of their own, one item per window:
// - tries per claim per UTC day, for one source and for all of them. Five tries per code and five
//   codes a quarter of an hour would still allow thousands of guesses a day. Counted per source, a
//   stranger's wrong codes don't lock out the owner on another network. A right code isn't counted
// - sends per source, per hour and per UTC day
// - sends per UTC day in all (`dailySends`), so nobody can have us mail any number of addresses
const CODE_TTL = 60 * 10
const SEND_WINDOW = 60 * 15
const MAX_SENDS = 5
const MAX_ATTEMPTS = 5
const HOUR = 60 * 60
const DAY = HOUR * 24
const MAX_SOURCE_TRIES = 10
const MAX_DAILY_TRIES = 30
const MAX_SOURCE_SENDS = 10
const MAX_SOURCE_DAILY_SENDS = 30

/** The window of this many seconds we're in now, for the key of a counter. */
function windowOf(seconds: number) {
  return String(Math.floor(Date.now() / (seconds * 1000)))
}

/** Today's tries on a claim: from one source, then from all. A source over its limit adds nothing to the second. */
function triesCaps(id: string, source?: string): [string[], number][] {
  const day = windowOf(DAY)
  return [
    [["oauth:otp-source-tries", id, source ?? "", day], MAX_SOURCE_TRIES],
    [["oauth:otp-tries", id, day], MAX_DAILY_TRIES],
  ]
}

function claimKey(claims: Record<string, string>) {
  return (claims.email ?? claims.phone ?? "").trim().toLowerCase()
}

export function CodeProvider<
  Claims extends Record<string, string> = Record<string, string>,
>(config: CodeProviderConfig<Claims>): Provider<{ claims: Claims }> {
  const length = config.length || 6
  const codeTtl = config.ttl ?? CODE_TTL
  const sendWindow = Math.max(SEND_WINDOW, codeTtl)
  function generate() {
    return generateUnbiasedDigits(length)
  }

  return {
    type: "code",
    init(routes, ctx) {
      const storage = ctx.storage
      async function transition(
        c: Context,
        next: CodeProviderState,
        fd?: FormData,
        err?: CodeProviderError,
      ) {
        await ctx.set<CodeProviderState>(c, "provider", 60 * 60 * 24, next)
        const resp = ctx.forward(
          c,
          await config.request(c.req.raw, next, fd, err),
        )
        return resp
      }
      routes.get("/authorize", async (c) => {
        const resp = await transition(c, {
          type: "start",
        })
        return resp
      })

      routes.post("/authorize", async (c) => {
        const fd = await c.req.formData()
        const state = await ctx.get<CodeProviderState | undefined>(
          c,
          "provider",
        )
        const action = fd.get("action")?.toString()
        const clientID = (c as Context).get("clientID") as string | undefined

        if (action === "request" || action === "resend") {
          const claims = Object.fromEntries(fd) as Claims
          delete claims.action
          const id = claimKey(claims)
          // A failed resend stays on the form for the code
          const back: CodeProviderState =
            action === "resend" && state?.type === "code"
              ? state
              : { type: "start" }

          const invalid = await config.checkClaims?.(claims)
          if (invalid) return transition(c, back, fd, invalid)

          // No new code for a claim that used up today's tries. A step of 0 only reads the counter
          const source = config.source?.(c.req.raw)
          for (const [key, max] of triesCaps(id, source)) {
            if ((await Storage.count(storage, key, max, DAY, 0)) === undefined)
              return transition(c, { type: "start" }, fd, {
                type: "too_many_tries",
              })
          }

          let sent = 0
          for await (const _ of Storage.scan(storage, ["oauth:otp", id])) sent++
          if (sent >= MAX_SENDS)
            return transition(c, back, fd, { type: "rate_limited" })

          // Every send is counted before it's made, so requests at the same moment can't go over
          if (source) {
            const limits: [string[], number, number][] = [
              [
                ["oauth:otp-source", source, windowOf(HOUR)],
                MAX_SOURCE_SENDS,
                HOUR,
              ],
              [
                ["oauth:otp-source-day", source, windowOf(DAY)],
                MAX_SOURCE_DAILY_SENDS,
                DAY,
              ],
            ]
            for (const [key, max, seconds] of limits) {
              if (
                (await Storage.count(storage, key, max, seconds)) === undefined
              )
                return transition(c, back, fd, { type: "send_limited" })
            }
          }
          if (config.dailySends !== undefined) {
            const today = await Storage.count(
              storage,
              ["oauth:otp-day", windowOf(DAY)],
              config.dailySends,
              DAY,
            )
            if (today === undefined)
              return transition(c, back, fd, { type: "send_limited" })
            // The counter is atomic, so exactly one send logs this. It names no address or network
            if (today === Math.ceil(config.dailySends / 2))
              console.warn(
                `AUTH CODE SENDS HALF: ${today} of ${config.dailySends} sign-in code emails sent today`,
              )
          }

          const fixed = await config.fixedCode?.(claims, clientID)
          const code = fixed ?? generate()
          const err = fixed ? undefined : await config.sendCode(claims, code)
          if (err) return transition(c, back, fd, err)
          const nonce = crypto.randomUUID()
          await Storage.set(
            storage,
            ["oauth:otp", id, nonce],
            { code, fixed: !!fixed, issuedAt: Date.now() } satisfies SentCode,
            sendWindow,
          )
          return transition(
            c,
            {
              type: "code",
              resend: action === "resend",
              claims,
              nonce,
            },
            fd,
          )
        }

        if (action === "verify" && state?.type === "code") {
          const id = claimKey(state.claims)
          const key = ["oauth:otp", id, state.nonce]
          const fail = (type: "invalid_code" | "code_expired") =>
            transition(c, { ...state, resend: false }, fd, { type })
          const locked = () =>
            transition(c, { type: "start" }, fd, { type: "too_many_tries" })

          // Gone or too old: not counted as a try
          const stored = state.nonce
            ? await Storage.get<SentCode>(storage, key)
            : undefined
          if (!stored || Date.now() - stored.issuedAt >= codeTtl * 1000)
            return fail("code_expired")
          // A fixed code is only for the client it was given for
          if (
            stored.fixed &&
            (await config.fixedCode?.(state.claims as Claims, clientID)) !==
              stored.code
          )
            return fail("code_expired")

          const attempts = await Storage.incr(storage, key, MAX_ATTEMPTS)
          if (attempts === undefined) return fail("code_expired")
          // At either limit even the right code is refused, and signing in never resets them
          let spent = false
          const caps = triesCaps(id, config.source?.(c.req.raw))
          const thisTry = crypto.randomUUID()
          for (const [key, max] of caps) {
            const tries = await Storage.count(
              storage,
              key,
              max,
              DAY,
              1,
              thisTry,
            )
            if (tries === undefined) return locked()
            spent ||= tries >= max
          }

          // Atomic, and only the first to end a code hears true. So one request signs in with it
          const end = async (nonce: string) =>
            (await Storage.count(
              storage,
              ["oauth:otp-ended", id, nonce],
              1,
              sendWindow,
            )) !== undefined

          // A pasted code can have spaces, dashes or words around it
          const compare = fd.get("code")?.toString().replace(/\D/g, "")
          // Once it ended, the right code is as wrong as any other
          const isRight =
            !!compare &&
            timingSafeCompare(stored.code, compare) &&
            (await end(state.nonce))
          if (!isRight) {
            if (spent) return locked()
            // The last try was wrong, so say that the code is used up instead of asking again
            return fail(
              attempts >= MAX_ATTEMPTS ? "code_expired" : "invalid_code",
            )
          }
          // A try is counted before the code is compared, so guesses at the same moment can't pass the limits.
          // A right code was no guess and takes its own try back. When somebody else tried at the same
          // moment, it stays counted
          for (const [key] of caps) await Storage.uncount(storage, key, thisTry)

          // The claim's other codes end too
          const sent = await Array.fromAsync(
            Storage.scan(storage, ["oauth:otp", id]),
          )
          for (const [other] of sent) await end(other.at(-1)!)
          await ctx.unset(c, "provider")
          return ctx.forward(
            c,
            await ctx.success(c, { claims: state.claims as Claims }),
          )
        }
      })
    },
  }
}

type SentCode = { code: string; fixed: boolean; issuedAt: number }

/**
 * @internal
 */
export type CodeProviderOptions = Parameters<typeof CodeProvider>[0]
