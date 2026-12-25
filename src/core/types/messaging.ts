/**
 * File mailbox entry (Message) and host message runtime shape (SdkMessage).
 *
 * Layer 0 in the types decomposition — no imports from other type files.
 * Both types are JSON-serializable. Message is persisted to mailbox/*.jsonl;
 * SdkMessage is a runtime-only shape used at host boundaries.
 */

/**
 * Runtime shape of a host chat message as consumed by the engine. The host
 * adapter (core/host.ts) normalizes OpenCode V2 session history into this
 * V1-style { info, parts } shape, so capture/transform/token accounting stay
 * independent of the host message format.
 *
 * `info` carries the message-level metadata (role, model, token usage) and
 * `parts` the content. Both are optional because code that reads partially
 * built messages (hooks) tolerates their absence.
 */
export type SdkMessageInfo = {
    id?: string
    sessionID?: string
    role: "user" | "assistant" | "system"
    time?: { created?: number; completed?: number }
    agent?: string
    modelID?: string
    providerID?: string
    tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
    error?: unknown
    finish?: string
    // Host messages carry further fields the engine never reads.
    [key: string]: unknown
}

/** State of a tool invocation as recorded on an assistant tool part. */
export type SdkToolState = {
    status: "pending" | "running" | "completed" | "error"
    input?: unknown
    output?: string
    title?: string
    metadata?: unknown
    time?: { start?: number; end?: number }
    error?: string
}

/** Assistant text part. `synthetic` marks injected (non-model-produced) text. */
export type SdkTextPart = {
    type: "text"
    text: string
    synthetic?: boolean
    time?: { start?: number; end?: number }
}

/** Reasoning/thinking part. */
export type SdkReasoningPart = {
    type: "reasoning"
    text: string
    time?: { start?: number; end?: number }
}

/** Tool invocation part; `tool` is the host tool name and `state` its status. */
export type SdkToolPart = {
    type: "tool"
    callID?: string
    tool: string
    state?: SdkToolState
}

/** Step boundary markers emitted around each model step. */
export type SdkStepPart = {
    type: "step-start" | "step-finish"
    [key: string]: unknown
}

/** Content part of an assistant message (host-normalized). */
export type SdkPart = SdkTextPart | SdkReasoningPart | SdkToolPart | SdkStepPart

/** A host chat message: message-level `info` plus content `parts`. */
export type SdkMessage = {
    info?: SdkMessageInfo
    parts?: unknown[]
}

/** A file mailbox entry — a message, announcement, or directive between members. */
export type Message = {
    version: 1
    id: string                         // UUID
    from: string                       // sender member name, or "master"
    to: string                         // recipient member name, or "*" for broadcast
    kind: "message" | "announcement" | "directive"
    body: string                       // max 32KB
    summary?: string                   // one-line summary for status display
    timestamp: number                  // epoch ms
    correlationId?: string             // UUID for request-response pairing
    runId?: string                     // per-orchestration run id for directive messages
    deliveryStatus: "pending" | "delivered" | "processed"
}
