/**
 * Session tree data logic for Session Navigator.
 *
 * Fetches child sessions of the current session from the OpenCode host
 * and maps them to display-friendly nodes.
 */

import type { Context } from "@opencode/plugin/tui/context"

import type { LoadState } from "./teams.js"

/** Display status derived from OpenCode SessionStatus. */
export type DisplayStatus = "running" | "idle" | "retrying" | "unknown"

/** A child session node for sidebar rendering. */
export type SessionTreeNode = {
    sessionId: string
    agentName: string
    duration: string
    startTime: string
    status: DisplayStatus
    childCount: number
    created: number
}

/**
 * Minimal message shape consumed by the pure helpers below. The real API
 * returns richer Message objects; we only read these optional fields.
 */
type MessageRow = {
    info?: {
        agent?: string
        time?: { created?: number; completed?: number }
    }
}

/**
 * Map the TUI's live session status ("running" | "idle") to our display
 * status. The V2 TUI data layer exposes no retry state.
 */
export function mapDisplayStatus(raw: "idle" | "running" | undefined): DisplayStatus {
    if (raw === "running") return "running"
    if (raw === "idle") return "idle"
    return "unknown"
}

/**
 * Extract agent name from message data.
 * Message API returns { info: { agent: "explore", ... } }.
 * Falls back to title parsing (@agent subagent) when no message provides an
 * agent name.
 */
export function extractAgentName(messages: MessageRow[], title: string): string {
    for (const msg of messages) {
        const agent = msg?.info?.agent
        if (agent) return agent
    }
    const match = title.match(/@([\w-]+)\s+subagent/)
    if (match) return match[1]
    return "task"
}

/**
 * Format a timestamp (ms) as MM/DD HH:MM.
 */
function formatTime(created: number | undefined): string {
    if (!created) return ""
    const date = new Date(created)
    const mo = (date.getMonth() + 1).toString().padStart(2, "0")
    const d = date.getDate().toString().padStart(2, "0")
    const h = date.getHours().toString().padStart(2, "0")
    const m = date.getMinutes().toString().padStart(2, "0")
    return `${mo}/${d} ${h}:${m}`
}

/**
 * Format milliseconds as compact duration string.
 */
export function formatMs(ms: number): string {
    if (ms < 0) return ""
    const seconds = Math.floor(ms / 1000)
    if (seconds < 60) return `${seconds}s`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return `${minutes}m`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return `${hours}h${minutes % 60}m`
    const days = Math.floor(hours / 24)
    return `${days}d${hours % 24}h`
}

/**
 * Compute real work duration from message timestamps.
 * Message shape: { time: { created: number, completed?: number } }
 * - UserMessage.time has only created
 * - AssistantMessage.time has created + completed
 * Duration = last message time - first message time.
 */
export function computeDuration(messages: MessageRow[]): string {
    if (!messages || messages.length === 0) return ""
    const first = messages[0]?.info?.time?.created
    if (!first) return ""
    let last: number | undefined
    for (let i = messages.length - 1; i >= 0; i--) {
        const t = messages[i]?.info?.time
        last = t?.completed ?? t?.created
        if (last) break
    }
    if (!last) return ""
    return formatMs(last - first)
}

/** The pieces of the TUI plugin context the session tree reads. */
export type TuiDataContext = Pick<Context, "client" | "data" | "location">

/**
 * Load direct child sessions of the given session. Team members are child
 * sessions of their leader and share its directory (OpenCode V2 child
 * sessions inherit the parent's location), so one directory-scoped listing
 * covers worktree members too.
 *
 * Message history is read through the client — the TUI data layer only has
 * message data for sessions that have been viewed.
 */
export async function loadChildren(
    ctx: TuiDataContext,
    currentSessionId: string,
): Promise<LoadState<SessionTreeNode[]>> {
    let allSessions: Awaited<ReturnType<typeof ctx.client.session.list>>["data"] = []
    let hadError = false
    const directory = ctx.location?.directory
    try {
        const mainResult = await ctx.client.session.list(directory ? { directory } : undefined)
        if (!mainResult?.data) return { status: "error", error: "sessions unavailable" }
        allSessions = mainResult.data
    } catch {
        return { status: "error", error: "sessions unavailable" }
    }

    const children = allSessions.filter(s => s.parentID === currentSessionId)

    const childCountByParent = new Map<string, number>()
    for (const s of allSessions) {
        const pid = s.parentID
        if (pid !== undefined) {
            childCountByParent.set(pid, (childCountByParent.get(pid) ?? 0) + 1)
        }
    }

    const nodes = await Promise.all(children.map(async s => {
        let duration = ""
        let messages: MessageRow[] = []
        try {
            messages = (await ctx.client.session.context({ sessionID: s.id })).map(m => ({
                info: { agent: m.type === "assistant" ? m.agent : undefined, time: m.time },
            }))
            duration = computeDuration(messages)
        } catch {
            hadError = true
        }
        return {
            sessionId: s.id,
            agentName: extractAgentName(messages, s.title || s.id),
            duration,
            startTime: formatTime(s.time?.created),
            created: s.time?.created ?? 0,
            status: mapDisplayStatus(ctx.data.session.status(s.id)),
            childCount: childCountByParent.get(s.id) ?? 0,
        }
    }))

    // Sort by creation time descending (newest first)
    nodes.sort((a, b) => b.created - a.created)
    return hadError
        ? { status: "error", error: "some session data is unavailable", data: nodes }
        : { status: "ok", data: nodes }
}
