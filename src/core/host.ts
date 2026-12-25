/**
 * OpenCode V2 host adapter. The orchestration engine talks to the host through
 * the small `HostClient` interface declared here (session create/prompt/
 * abort/delete/history/status, agent lookup, logging). The interface keeps the
 * V1-era request shapes the engine and its tests already use, so this module
 * is the ONLY place that touches the V2 plugin context:
 *
 *   - HostClient          engine-facing facade over ctx.session / ctx.agent
 *   - SessionStatusTracker in-process session status map fed by session.status
 *                         events (V2 exposes no status query to plugins)
 *   - translateHostEvent  V2 event -> { type, properties } for hooks.ts
 *                         (session.execution.succeeded is the idle signal)
 *   - toSdkMessages       V2 session history -> engine SdkMessage[]
 *
 * V2 child sessions inherit the parent's directory, so the `query.directory`
 * argument still present on the V1-shaped requests is accepted and ignored.
 */

import type { Plugin } from "@opencode/plugin"

import type { SdkMessage, SdkPart } from "./types.js"

/** A V2 plugin context (the promise API's `Context`). */
export type HostContext = Plugin.Context

/** A V2 permission rule: last matching rule wins. */
export type HostPermissionRule = {
    readonly action: string
    readonly resource: string
    readonly effect: "allow" | "deny" | "ask"
}

/** Status entry for one host session ("idle" | "retry" | "busy"). */
export type HostSessionStatus = { type: string; message?: string }

/** Request/response shapes of the engine-facing host facade. */
export type HostClient = {
    readonly session: {
        /** Create a child session; `body.agent` fixes its agent from the start. */
        create(req: {
            body: {
                parentID?: string
                title: string
                agent?: string
                permissions?: HostPermissionRule[]
            }
            query?: unknown
        }): Promise<{ data?: { id?: string } }>
        /** Read one session; rejects when the session does not exist. */
        get(req: { path: { id: string }; query?: unknown }): Promise<{ data?: { id?: string } }>
        /** Send a user prompt without waiting for the turn to finish. */
        promptAsync(req: {
            path: { id: string }
            body: { parts: Array<{ type: string; text: string; synthetic?: boolean }> }
            query?: unknown
        }): Promise<unknown>
        /** Abort the session's running turn. */
        abort(req: { path: { id: string }; query?: unknown }): Promise<unknown>
        /** Remove the session and its children. */
        delete(req: { path: { id: string }; query?: unknown }): Promise<unknown>
        /** Full message history of a session, normalized to SdkMessage[]. */
        messages(req: { path: { id: string }; query?: unknown }): Promise<{ data: SdkMessage[] }>
        /** Snapshot of every session status observed since startup. */
        status(req: Record<string, never>): Promise<{ data: Record<string, HostSessionStatus> }>
    }
    readonly app: {
        /** Registered agents with their pinned model, if any. */
        agents(req?: unknown): Promise<{
            data?: Array<{ name: string; model?: { providerID: string; modelID: string } }>
        }>
        /** The configured default model as "<provider>/<model>", if any. */
        defaultModel(): Promise<string | undefined>
        /** Structured log sink (fire-and-forget at the call sites). */
        log(event: {
            body: { service: string; level: string; message: string; extra?: Record<string, unknown> }
        }): Promise<void>
    }
}

/**
 * In-process map of sessionID -> last observed status, plus the sessions
 * OCTeam is aborting itself so their interruption is not mistaken for a
 * failure.
 */
export type SessionStatusTracker = {
    record(sessionID: string, status: HostSessionStatus): void
    forget(sessionID: string): void
    snapshot(): Record<string, HostSessionStatus>
    /** Note that OCTeam is about to interrupt `sessionID`. */
    markAborting(sessionID: string): void
    /** Consume a fresh abort note (one-shot); false when none or expired. */
    consumeAborting(sessionID: string): boolean
}

/** How long an abort note stays valid: the host reports the interruption within this window. */
const ABORT_NOTE_TTL_MS = 60_000

/** Create an empty status tracker. */
export function createStatusTracker(): SessionStatusTracker {
    const statuses = new Map<string, HostSessionStatus>()
    const aborting = new Map<string, number>()
    return {
        record: (sessionID, status) => {
            statuses.set(sessionID, status)
        },
        forget: sessionID => {
            statuses.delete(sessionID)
            aborting.delete(sessionID)
        },
        snapshot: () => Object.fromEntries(statuses),
        markAborting: sessionID => {
            aborting.set(sessionID, Date.now())
        },
        consumeAborting: sessionID => {
            const at = aborting.get(sessionID)
            if (at === undefined) return false
            aborting.delete(sessionID)
            return Date.now() - at < ABORT_NOTE_TTL_MS
        },
    }
}

type HostEvent = Awaited<ReturnType<HostContext["event"]["subscribe"]>> extends AsyncIterable<infer E>
    ? E
    : never
type HostMessage = Awaited<ReturnType<HostContext["session"]["context"]>>[number]
type HostMessagePart = Extract<HostMessage, { type: "assistant" }>["content"][number]

/**
 * Translate a V2 host event into the `{ type, properties }` shape consumed by
 * hooks.ts, recording status transitions and clearing deleted sessions in the
 * tracker. Returns undefined for events OCTeam does not handle.
 *
 * OpenCode 2.6.7 publishes no `session.idle` on its event stream: a finished
 * execution (`session.execution.succeeded`) is the idle signal, and a started
 * one reports the session as busy again. There is no `session.error` either: a
 * failed execution maps to it directly and an interrupted one maps to it with
 * the interruption reason as the error. An interruption OCTeam requested
 * itself (cancel, delete, re-dispatch) is dropped: those flows reset the
 * member themselves, and the interruption event is guaranteed to arrive
 * before the re-dispatched turn's own execution.started. A scheduled retry
 * feeds the same retry handling the status event used to.
 */
export function translateHostEvent(
    event: HostEvent,
    tracker: SessionStatusTracker,
): { type: string; properties: Record<string, unknown> } | undefined {
    const data = "data" in event && typeof event.data === "object" && event.data !== null
        ? event.data as Record<string, unknown>
        : undefined
    const sessionID = typeof data?.sessionID === "string" ? data.sessionID : undefined
    if (!sessionID) return undefined
    switch (event.type) {
        case "session.execution.started":
            tracker.record(sessionID, { type: "busy" })
            return { type: "session.status", properties: { sessionID, status: { type: "busy" } } }
        case "session.execution.succeeded":
            tracker.record(sessionID, { type: "idle" })
            return { type: "session.idle", properties: { sessionID } }
        case "session.execution.failed":
            tracker.record(sessionID, { type: "idle" })
            return { type: "session.error", properties: { sessionID, error: data?.error } }
        case "session.execution.interrupted":
            tracker.record(sessionID, { type: "idle" })
            if (tracker.consumeAborting(sessionID)) return undefined
            return {
                type: "session.error",
                properties: { sessionID, error: `interrupted: ${String(data?.reason)}` },
            }
        case "session.retry.scheduled": {
            const error = data?.error
            const status = {
                type: "retry",
                attempt: data?.attempt,
                message: typeof error === "object" && error !== null && "message" in error
                    ? String((error as { message: unknown }).message)
                    : String(error),
                next: data?.at,
            }
            tracker.record(sessionID, { type: "retry", message: status.message })
            return { type: "session.status", properties: { sessionID, status } }
        }
        case "session.status":
            if (!data) return undefined
            tracker.record(sessionID, data.status as HostSessionStatus)
            return { type: event.type, properties: { sessionID, status: data.status } }
        case "session.deleted":
            tracker.forget(sessionID)
            return { type: event.type, properties: { sessionID } }
        default:
            return undefined
    }
}

/**
 * Normalize V2 session history to the engine's SdkMessage[] shape. Messages
 * that carry no role the engine reads (compaction, idle, switches, ...) are
 * dropped.
 */
export function toSdkMessages(messages: readonly HostMessage[]): SdkMessage[] {
    const out: SdkMessage[] = []
    for (const m of messages) {
        if (m.type === "user" || m.type === "synthetic") {
            out.push({
                info: { id: m.id, role: "user", time: { created: m.time.created } },
                parts: [{ type: "text", text: m.text, synthetic: m.type === "synthetic" }],
            })
        } else if (m.type === "assistant") {
            out.push({
                info: {
                    id: m.id,
                    role: "assistant",
                    time: { created: m.time.created, completed: m.time.completed },
                    agent: m.agent,
                    modelID: m.model.id,
                    providerID: m.model.providerID,
                    tokens: m.tokens,
                    error: m.error,
                    finish: m.finish,
                },
                parts: m.content.map(toSdkPart),
            })
        }
    }
    return out
}

/** Join the text items of a completed tool result into one string. */
function toolOutputText(content: ReadonlyArray<{ type: string; text?: string }>): string {
    return content.flatMap(item => (item.type === "text" ? [item.text] : [])).join("\n")
}

/** Normalize one V2 assistant content part. */
function toSdkPart(part: HostMessagePart): SdkPart {
    if (part.type === "text") return { type: "text", text: part.text }
    if (part.type === "reasoning") {
        return {
            type: "reasoning",
            text: part.text,
            time: part.time ? { start: part.time.created, end: part.time.completed } : undefined,
        }
    }
    const time = { start: part.time.created, end: part.time.completed }
    const tool = { type: "tool" as const, callID: part.id, tool: part.name }
    const state = part.state
    if (state.status === "streaming") {
        return { ...tool, state: { status: "pending", input: state.input, time } }
    }
    if (state.status === "completed") {
        return {
            ...tool,
            state: {
                status: "completed",
                input: state.input,
                metadata: state.metadata,
                output: toolOutputText(state.content),
                time,
            },
        }
    }
    if (state.status === "error") {
        return {
            ...tool,
            state: { status: "error", input: state.input, metadata: state.metadata, error: state.error.message, time },
        }
    }
    return { ...tool, state: { status: "running", input: state.input, metadata: state.metadata, time } }
}

/**
 * Build the engine-facing host client on top of a V2 plugin context. The
 * status tracker is shared with the event pump so `session.status()` reflects
 * the latest `session.status` events.
 */
export function createHostClient(host: HostContext, tracker: SessionStatusTracker): HostClient {
    const log = (level: string, line: string): void => {
        if (level === "error") console.error(line)
        else if (level === "warn") console.warn(line)
        else console.log(line)
    }
    return {
        session: {
            async create({ body }) {
                const info = await host.session.create({
                    parentID: body.parentID,
                    title: body.title,
                    agent: body.agent,
                    permissions: body.permissions,
                })
                return { data: { id: info.id } }
            },
            async get({ path }) {
                const info = await host.session.get({ sessionID: path.id })
                return { data: { id: info.id } }
            },
            async promptAsync({ path, body }) {
                const text = body.parts.map(part => part.text).join("\n")
                // The prompt starts a turn: track the session as busy until a
                // terminal execution event arrives.
                tracker.record(path.id, { type: "busy" })
                await host.session.prompt({ sessionID: path.id, text })
                return { data: {} }
            },
            async abort({ path }) {
                tracker.markAborting(path.id)
                try {
                    await host.session.interrupt({ sessionID: path.id })
                } catch (err) {
                    tracker.consumeAborting(path.id)
                    throw err
                }
                return { data: {} }
            },
            async delete({ path }) {
                await host.session.remove({ sessionID: path.id })
                return { data: {} }
            },
            async messages({ path }) {
                return { data: toSdkMessages(await host.session.context({ sessionID: path.id })) }
            },
            async status() {
                return { data: tracker.snapshot() }
            },
        },
        app: {
            async agents() {
                const agents = await host.agent.list()
                return {
                    data: agents.data.map(agent => ({
                        name: agent.name,
                        model: agent.model ? { providerID: agent.model.providerID, modelID: agent.model.id } : undefined,
                    })),
                }
            },
            async defaultModel() {
                let model: string | undefined
                const registration = await host.model.transform(editor => {
                    const current = editor.default.get()
                    model = current ? `${current.providerID}/${current.modelID}` : undefined
                })
                await registration.dispose()
                return model
            },
            async log({ body }) {
                log(body.level, `[octeam] ${JSON.stringify({ level: body.level, message: body.message, extra: body.extra })}`)
            },
        },
    }
}
