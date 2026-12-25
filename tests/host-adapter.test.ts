/**
 * Unit tests for the OpenCode V2 host adapter (src/core/host.ts): event
 * translation, the in-process status tracker, session-history normalization,
 * and the engine-facing HostClient facade built on a fake V2 plugin context.
 */

import { describe, expect, setSystemTime, test } from "bun:test"

import {
    createHostClient,
    createStatusTracker,
    toSdkMessages,
    translateHostEvent,
    type HostContext,
    type HostPermissionRule,
} from "../src/core/host.js"

/** A host event as the V2 event stream yields it (only the fields the adapter reads). */
type FakeEvent = { type: string; data?: Record<string, unknown> }

function asHostEvent(event: FakeEvent): Parameters<typeof translateHostEvent>[0] {
    return event as unknown as Parameters<typeof translateHostEvent>[0]
}

describe("translateHostEvent", () => {
    test("a succeeded execution is the idle signal and records idle", () => {
        const tracker = createStatusTracker()
        expect(
            translateHostEvent(asHostEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } }), tracker),
        ).toEqual({ type: "session.idle", properties: { sessionID: "ses_a" } })
        expect(tracker.snapshot()).toEqual({ ses_a: { type: "idle" } })
    })

    test("a started execution reports busy as a status transition", () => {
        const tracker = createStatusTracker()
        expect(
            translateHostEvent(asHostEvent({ type: "session.execution.started", data: { sessionID: "ses_a" } }), tracker),
        ).toEqual({
            type: "session.status",
            properties: { sessionID: "ses_a", status: { type: "busy" } },
        })
        expect(tracker.snapshot()).toEqual({ ses_a: { type: "busy" } })
    })

    test("a failed execution becomes session.error with the structured error", () => {
        const tracker = createStatusTracker()
        const error = { type: "ProviderError", message: "rate limited", status: 429 }
        expect(
            translateHostEvent(asHostEvent({ type: "session.execution.failed", data: { sessionID: "ses_a", error } }), tracker),
        ).toEqual({ type: "session.error", properties: { sessionID: "ses_a", error } })
        expect(tracker.snapshot()).toEqual({ ses_a: { type: "idle" } })
    })

    test("an interrupted execution becomes session.error carrying the reason", () => {
        const tracker = createStatusTracker()
        expect(
            translateHostEvent(
                asHostEvent({ type: "session.execution.interrupted", data: { sessionID: "ses_a", reason: "user" } }),
                tracker,
            ),
        ).toEqual({
            type: "session.error",
            properties: { sessionID: "ses_a", error: "interrupted: user" },
        })
        expect(tracker.snapshot()).toEqual({ ses_a: { type: "idle" } })
    })

    test("an interruption OCTeam requested itself is not reported as an error", () => {
        const tracker = createStatusTracker()
        tracker.markAborting("ses_a")
        expect(
            translateHostEvent(
                asHostEvent({ type: "session.execution.interrupted", data: { sessionID: "ses_a", reason: "user" } }),
                tracker,
            ),
        ).toBeUndefined()
        expect(tracker.snapshot()).toEqual({ ses_a: { type: "idle" } })
        // One-shot: the note is consumed, a later interruption is reported again.
        expect(
            translateHostEvent(
                asHostEvent({ type: "session.execution.interrupted", data: { sessionID: "ses_a", reason: "user" } }),
                tracker,
            )?.type,
        ).toBe("session.error")
    })

    test("an abort note expires when no interruption event arrives", () => {
        const tracker = createStatusTracker()
        const now = Date.now()
        setSystemTime(now)
        tracker.markAborting("ses_a")
        setSystemTime(now + 61_000)
        expect(tracker.consumeAborting("ses_a")).toBe(false)
        setSystemTime()
    })

    test("a scheduled retry becomes a retry status with attempt, message and next time", () => {
        const tracker = createStatusTracker()
        const at = Date.now() + 5_000
        expect(
            translateHostEvent(
                asHostEvent({
                    type: "session.retry.scheduled",
                    data: { sessionID: "ses_a", attempt: 2, at, error: { type: "ProviderError", message: "overloaded" } },
                }),
                tracker,
            ),
        ).toEqual({
            type: "session.status",
            properties: {
                sessionID: "ses_a",
                status: { type: "retry", attempt: 2, message: "overloaded", next: at },
            },
        })
        expect(tracker.snapshot()).toEqual({ ses_a: { type: "retry", message: "overloaded" } })
    })

    test("session.status, when published, is passed through and recorded", () => {
        const tracker = createStatusTracker()
        const status = { type: "retry", attempt: 1, message: "m", next: 7 }
        expect(
            translateHostEvent(asHostEvent({ type: "session.status", data: { sessionID: "ses_a", status } }), tracker),
        ).toEqual({ type: "session.status", properties: { sessionID: "ses_a", status } })
        expect(tracker.snapshot()).toEqual({ ses_a: status })
    })

    test("session.deleted is passed through and drops the tracked status", () => {
        const tracker = createStatusTracker()
        tracker.record("ses_a", { type: "busy" })
        expect(
            translateHostEvent(asHostEvent({ type: "session.deleted", data: { sessionID: "ses_a" } }), tracker),
        ).toEqual({ type: "session.deleted", properties: { sessionID: "ses_a" } })
        expect(tracker.snapshot()).toEqual({})
    })

    test("events without a session id and unhandled event types are ignored", () => {
        const tracker = createStatusTracker()
        expect(translateHostEvent(asHostEvent({ type: "session.execution.succeeded", data: {} }), tracker)).toBeUndefined()
        expect(translateHostEvent(asHostEvent({ type: "session.text.delta", data: { sessionID: "ses_a" } }), tracker)).toBeUndefined()
        expect(translateHostEvent(asHostEvent({ type: "permission.updated", data: { id: "perm_1" } }), tracker)).toBeUndefined()
        expect(tracker.snapshot()).toEqual({})
    })
})

describe("SessionStatusTracker", () => {
    test("record overwrites, forget removes, snapshot copies", () => {
        const tracker = createStatusTracker()
        tracker.record("ses_a", { type: "busy" })
        tracker.record("ses_a", { type: "idle" })
        tracker.record("ses_b", { type: "retry", message: "x" })
        const snapshot = tracker.snapshot()
        expect(snapshot).toEqual({ ses_a: { type: "idle" }, ses_b: { type: "retry", message: "x" } })
        delete snapshot.ses_a
        expect(tracker.snapshot()).toHaveProperty("ses_a")
        tracker.forget("ses_a")
        expect(tracker.snapshot()).toEqual({ ses_b: { type: "retry", message: "x" } })
    })
})

/** Build a fake V2 plugin context that records every call the facade makes. */
function makeFakeHost(history: unknown[] = [], opts: { interruptError?: Error } = {}) {
    const calls: Record<string, unknown[]> = {}
    const record = (name: string) => (...args: unknown[]) => {
        ;(calls[name] ??= []).push(args[0])
        if (name === "session.create") return Promise.resolve({ id: "ses_new" })
        if (name === "session.get") return Promise.resolve({ id: "ses_got" })
        if (name === "session.context") return Promise.resolve(history)
        if (name === "agent.list") return Promise.resolve({ location: { directory: "/app" }, data: [] })
        return Promise.resolve(undefined)
    }
    let defaultModel: { providerID: string; modelID: string } | undefined = { providerID: "yinhe", modelID: "glm" }
    const registration = { dispose: async () => {} }
    const host = {
        session: {
            create: record("session.create"),
            get: record("session.get"),
            prompt: record("session.prompt"),
            interrupt: (...args: unknown[]) => {
                record("session.interrupt")(...args)
                return opts.interruptError ? Promise.reject(opts.interruptError) : Promise.resolve(undefined)
            },
            remove: record("session.remove"),
            context: record("session.context"),
        },
        agent: { list: record("agent.list") },
        model: {
            transform: async (callback: (editor: unknown) => void) => {
                callback({ default: { get: () => defaultModel } })
                return registration
            },
        },
    } as unknown as HostContext
    return {
        host,
        calls,
        setDefaultModel: (model: typeof defaultModel) => {
            defaultModel = model
        },
    }
}

describe("createHostClient", () => {
    test("session.create forwards agent and permissions and returns the new id", async () => {
        const fake = makeFakeHost()
        const client = createHostClient(fake.host, createStatusTracker())
        const permissions: HostPermissionRule[] = [{ action: "edit", resource: "*", effect: "deny" }]
        const result = await client.session.create({
            body: { parentID: "ses_lead", title: "team/alice", agent: "oct-junior", permissions },
            query: { directory: "/ignored" },
        })
        expect(result).toEqual({ data: { id: "ses_new" } })
        expect(fake.calls["session.create"]).toEqual([
            { parentID: "ses_lead", title: "team/alice", agent: "oct-junior", permissions },
        ])
    })

    test("promptAsync joins the text parts, tracks the session as busy, and sends no agent", async () => {
        const fake = makeFakeHost()
        const tracker = createStatusTracker()
        const client = createHostClient(fake.host, tracker)
        await client.session.promptAsync({
            path: { id: "ses_a" },
            body: { parts: [{ type: "text", text: "line 1", synthetic: false }, { type: "text", text: "line 2" }] },
            query: { directory: "/ignored" },
        })
        expect(fake.calls["session.prompt"]).toEqual([{ sessionID: "ses_a", text: "line 1\nline 2" }])
        expect(tracker.snapshot()).toEqual({ ses_a: { type: "busy" } })
    })

    test("abort and delete map to interrupt and remove", async () => {
        const fake = makeFakeHost()
        const client = createHostClient(fake.host, createStatusTracker())
        await client.session.abort({ path: { id: "ses_a" }, query: { directory: "/x" } })
        await client.session.delete({ path: { id: "ses_b" }, query: { directory: "/x" } })
        await client.session.get({ path: { id: "ses_c" } })
        expect(fake.calls["session.interrupt"]).toEqual([{ sessionID: "ses_a" }])
        expect(fake.calls["session.remove"]).toEqual([{ sessionID: "ses_b" }])
        expect(fake.calls["session.get"]).toEqual([{ sessionID: "ses_c" }])
    })

    test("abort notes the interruption so its event is not treated as a failure", async () => {
        const tracker = createStatusTracker()
        const client = createHostClient(makeFakeHost().host, tracker)
        await client.session.abort({ path: { id: "ses_a" } })
        const event = asHostEvent({ type: "session.execution.interrupted", data: { sessionID: "ses_a", reason: "user" } })
        expect(translateHostEvent(event, tracker)).toBeUndefined()

        // A failed interrupt call leaves no note behind.
        const failing = createHostClient(makeFakeHost([], { interruptError: new Error("not running") }).host, tracker)
        await expect(failing.session.abort({ path: { id: "ses_b" } })).rejects.toThrow("not running")
        expect(tracker.consumeAborting("ses_b")).toBe(false)
    })

    test("status() returns the tracker snapshot", async () => {
        const fake = makeFakeHost()
        const tracker = createStatusTracker()
        tracker.record("ses_a", { type: "idle" })
        const client = createHostClient(fake.host, tracker)
        expect(await client.session.status({})).toEqual({ data: { ses_a: { type: "idle" } } })
    })

    test("agents() flattens the pinned model; defaultModel() reads the model editor default", async () => {
        const fake = makeFakeHost()
        const client = createHostClient(fake.host, createStatusTracker())
        const agents = await client.app.agents({ query: { directory: "/app" } })
        expect(agents).toEqual({ data: [] })
        expect(await client.app.defaultModel()).toBe("yinhe/glm")
        fake.setDefaultModel({ providerID: "openai", modelID: "gpt-x" })
        expect(await client.app.defaultModel()).toBe("openai/gpt-x")
        fake.setDefaultModel(undefined)
        expect(await client.app.defaultModel()).toBeUndefined()
    })
})

describe("toSdkMessages", () => {
    const history = [
        {
            id: "u1",
            type: "user",
            time: { created: 1 },
            text: "do it",
        },
        {
            id: "s1",
            type: "synthetic",
            time: { created: 2 },
            text: "injected",
        },
        { id: "c1", type: "compaction", time: { created: 3 }, text: "summary" },
        {
            id: "a1",
            type: "assistant",
            time: { created: 4, completed: 9 },
            agent: "oct-junior",
            model: { id: "glm", providerID: "yinhe" },
            tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 0, write: 0 } },
            finish: "tool-calls",
            content: [
                { type: "text", text: "working" },
                { type: "reasoning", text: "thinking", time: { created: 5, completed: 6 } },
                {
                    type: "tool",
                    id: "call_1",
                    name: "edit",
                    time: { created: 6, ran: 7, completed: 8 },
                    state: {
                        status: "completed",
                        input: { filePath: "/app/a.ts" },
                        metadata: {},
                        content: [{ type: "text", text: "ok" }],
                    },
                },
                {
                    type: "tool",
                    id: "call_2",
                    name: "bash",
                    time: { created: 10 },
                    state: { status: "streaming", input: "{" },
                },
                {
                    type: "tool",
                    id: "call_3",
                    name: "bash",
                    time: { created: 11 },
                    state: {
                        status: "error",
                        input: { command: "false" },
                        metadata: {},
                        error: { type: "ShellError", message: "exit 1" },
                    },
                },
                {
                    type: "tool",
                    id: "call_4",
                    name: "read",
                    time: { created: 12 },
                    state: { status: "running", input: { filePath: "/app/b.ts" }, metadata: {} },
                },
            ],
        },
    ]

    test("normalizes user, synthetic and assistant messages and drops the rest", () => {
        const messages = toSdkMessages(history as never)
        expect(messages).toHaveLength(3)
        expect(messages[0]).toEqual({
            info: { id: "u1", role: "user", time: { created: 1 } },
            parts: [{ type: "text", text: "do it", synthetic: false }],
        })
        expect(messages[1]?.parts).toEqual([{ type: "text", text: "injected", synthetic: true }])
        expect(messages[2]?.info).toMatchObject({
            role: "assistant",
            modelID: "glm",
            providerID: "yinhe",
            tokens: { input: 10, output: 5, reasoning: 1 },
        })
    })

    test("maps tool part states onto the engine tool state", () => {
        const parts = toSdkMessages(history as never)[2]?.parts as Array<Record<string, any>>
        expect(parts.map(part => part.type)).toEqual(["text", "reasoning", "tool", "tool", "tool", "tool"])
        expect(parts[2]).toMatchObject({
            type: "tool",
            callID: "call_1",
            tool: "edit",
            state: {
                status: "completed",
                input: { filePath: "/app/a.ts" },
                output: "ok",
                time: { start: 6, end: 8 },
            },
        })
        expect(parts[3]?.state).toMatchObject({ status: "pending", input: "{" })
        expect(parts[4]?.state).toMatchObject({ status: "error", error: "exit 1" })
        expect(parts[5]?.state).toMatchObject({ status: "running", input: { filePath: "/app/b.ts" } })
    })
})
