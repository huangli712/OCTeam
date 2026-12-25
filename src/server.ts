/**
 * OpenCode team orchestration plugin entry point (OpenCode V2 plugin API).
 * Builds the PluginContext, rebuilds the session index from disk, starts the
 * sweep timer, and registers the tools, subagents, event pump, and the session
 * context hook with the host.
 */

import { Plugin } from "@opencode/plugin"

import type {
    PluginContext,
    StorageScope
} from "./core/context.js"
import {
    createPluginContext,
    warnIfProjectScopeLacksIsolation
} from "./core/context.js"
import {
    createHostClient,
    createStatusTracker,
    translateHostEvent,
    type HostContext
} from "./core/host.js"
import {
    initLogger,
    logSwallowed
} from "./core/log.js"
import {
    reconcileActivation,
    reconcileCrashedTeams
} from "./orchestration/lifecycle/reconcile.js"
import { rebuildSessionIndex } from "./state/resolve.js"
import { createAgentTransform } from "./agents/index.js"
import { createTools } from "./tools/index.js"
import { registerTools } from "./tools/compat.js"
//
import {
    createContextHook,
    createEventHandler,
    startSweepTimer
} from "./hooks.js"

/** Plugin identifier reported to OpenCode's module loader. */
const id = "octeam"

/** Delay before re-subscribing after the host event stream ends or fails. */
const EVENT_RESUBSCRIBE_DELAY_MS = 1_000

/**
 * Host events OCTeam reacts to (translated by core/host.ts). OpenCode 2.6.7
 * publishes no session.idle, so a succeeded execution is the idle signal.
 */
const EVENT_TYPES = [
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.retry.scheduled",
    "session.status",
    "session.deleted",
] as const

/**
 * Resolve the storage scope from the plugin options. Default to "project".
 * Accept "user" or "project" (case-insensitive); reject any other value.
 */
function resolveScope(options: Record<string, unknown>): StorageScope {
    const rawScope = options.scope
    if (rawScope === undefined) return "project"
    if (typeof rawScope !== "string") {
        throw new Error(`octeam: scope must be a string ("user" or "project"), got ${typeof rawScope}`)
    }
    const normalized = rawScope.toLowerCase()
    if (normalized === "user") return "user"
    if (normalized === "project") return "project"
    throw new Error(`octeam: invalid scope "${rawScope}" — must be "user" or "project"`)
}

/**
 * Consume host events until `signal` aborts, translating each one for the
 * OCTeam event handler. A stream that ends or fails is re-subscribed after a
 * delay (cut short by the abort) so a transport hiccup cannot silently stop
 * team orchestration.
 */
async function runEventPump(
    host: HostContext,
    ctx: PluginContext,
    handler: (input: { event: unknown }) => Promise<void>,
    tracker: ReturnType<typeof createStatusTracker>,
    signal: AbortSignal,
): Promise<void> {
    while (!signal.aborted) {
        try {
            for await (const event of host.event.subscribe({ types: [...EVENT_TYPES], signal })) {
                const translated = translateHostEvent(event, tracker)
                if (translated) await handler({ event: translated })
            }
        } catch (err) {
            if (signal.aborted) return
            logSwallowed(ctx, "event stream failed; resubscribing", err)
        }
        if (signal.aborted) return
        await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, EVENT_RESUBSCRIBE_DELAY_MS)
            timer.unref()
            signal.addEventListener("abort", () => {
                clearTimeout(timer)
                resolve()
            }, { once: true })
        })
    }
}

export default Plugin.define({
    id,
    async setup(host) {
        const scope = resolveScope(host.options)
        const tracker = createStatusTracker()
        const ctx: PluginContext = createPluginContext({
            client: createHostClient(host, tracker),
            directory: host.location.directory,
            project: host.location.project,
        }, scope)

        // Initialize the global logger sink so bottom-layer modules (state/,
        // messaging/) can emit structured logs without a ctx parameter.
        initLogger(ctx)

        // Surface the control-state isolation threat model when project
        // scope is active. One-time startup warning; user scope is a no-op.
        warnIfProjectScopeLacksIsolation(ctx, ctx.scope, ctx.projectStorageRoot)

        // Crash recovery: rebuild the sessionID -> member index from on-disk state
        // so idles/transforms resolve correctly after a plugin/OpenCode restart.
        // FAIL-CLOSED: if the index cannot be rebuilt, the plugin must not start —
        // master-only authorization depends on this index, and a missing index
        // would cause legitimate sessions to be denied or, worse, inconsistent
        // partial indexes to authorize the wrong sessions.
        try {
            await rebuildSessionIndex(ctx.projectStorageRoot, ctx.userStorageRoot, ctx)
        } catch (err) {
            logSwallowed(ctx, "rebuildSessionIndex failed; aborting plugin startup", err)
            throw new Error(
                `octeam: rebuildSessionIndex failed — session authorization index is unavailable. `
                + `Plugin startup aborted to prevent inconsistent authorization.`,
                { cause: err },
            )
        }

        // Restart invariant: clear project-scope teams' activatedAt so none is
        // auto-active after a restart (user-scope teams are skipped — they may be
        // active in sibling processes). Users must team_activate explicitly.
        // Activation recovery must fail closed because stale activatedAt state
        // would violate the explicit-activation invariant.
        try {
            await reconcileActivation(ctx)
        } catch (err) {
            throw new Error(
                `octeam: reconcileActivation failed — team activation state may be inconsistent. `
                + `Plugin startup aborted.`,
                { cause: err },
            )
        }

        // Crash recovery: reconcile teams left "busy"/"idle" by a crashed prior
        // process — release stale reservations, fail interrupted orchestrations.
        try {
            await reconcileCrashedTeams(ctx)
        } catch (err) {
            throw new Error(
                `octeam: reconcileCrashedTeams failed — crashed team recovery incomplete. `
                + `Plugin startup aborted.`,
                { cause: err },
            )
        }

        // Host registrations. Every dispose is returned so unloading the plugin
        // removes its tools, subagents, and hooks again.
        const registrations = [
            await host.tool.transform(editor => registerTools(editor, createTools(ctx))),
            await host.agent.transform(createAgentTransform()),
            await host.session.hook("context", createContextHook(ctx)),
        ]

        // Event pump + background sweep timer: the sweep reaps stale resources,
        // enforces termination, and reconciles missed idle events.
        const controller = new AbortController()
        const pump = runEventPump(host, ctx, createEventHandler(ctx), tracker, controller.signal)
        const sweepTimer = startSweepTimer(ctx)

        return async () => {
            sweepTimer.stop()
            controller.abort()
            await pump
            for (const registration of registrations.reverse()) await registration.dispose()
        }
    },
})
