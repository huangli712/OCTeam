/**
 * Coverage tests for src/server.ts — the plugin module entry.
 *
 * setup() is the integration point that wires PluginContext → crash recovery
 * → registrations (tools, subagents, session context hook, event pump, sweep
 * timer). These tests verify the structural contract against a fake OpenCode
 * V2 host context and that startup neither throws on a fresh storage root nor
 * accepts an invalid scope option.
 *
 * Uses a real tmp storage root so reconcile/rebuild operate against the actual
 * filesystem (empty → no-ops, which is the valid "fresh install" path).
 */
import { afterAll, describe, expect, test } from "bun:test"

import type { HostContext } from "../src/core/host.js"
import pluginModule from "../src/server.js"
import { cleanupTmpRoots, tmpRoot } from "./helpers.js"

afterAll(cleanupTmpRoots)

/** Record everything setup() registers on a fake host context. */
function makeHost(directory: string, options: Record<string, unknown> = {}) {
    const tools: Array<{ name: string; description: string; input: unknown; execute: unknown; options?: unknown }> = []
    const agents: Record<string, { mode: string; system?: string; permissions: unknown[] }> = {}
    const sessionHooks: string[] = []
    const subscriptions: Array<readonly string[]> = []
    let disposed = 0
    const registration = { dispose: async () => { disposed++ } }
    const host = {
        options,
        location: {
            directory,
            project: { id: "test-project", directory, canonical: directory },
        },
        app: { name: "opencode", version: "test", channel: "test" },
        tool: {
            transform: async (callback: (editor: unknown) => void) => {
                callback({
                    add: (tool: (typeof tools)[number]) => { tools.push(tool) },
                    list: () => [],
                    get: () => undefined,
                    namespace: () => {},
                    update: () => {},
                    remove: () => {},
                })
                return registration
            },
        },
        agent: {
            transform: async (callback: (editor: unknown) => void) => {
                callback({
                    list: () => [],
                    get: (id: string) => agents[id],
                    default: () => {},
                    remove: () => {},
                    update: (id: string, mutate: (agent: { mode: string; permissions: unknown[] }) => void) => {
                        const agent = agents[id] ?? { mode: "primary", permissions: [] }
                        mutate(agent)
                        agents[id] = agent
                    },
                })
                return registration
            },
            list: async () => ({ location: { directory }, data: [] }),
        },
        session: {
            hook: async (name: string) => {
                sessionHooks.push(name)
                return registration
            },
        },
        event: {
            subscribe: (input: { types?: readonly string[] }) => {
                subscriptions.push(input.types ?? [])
                return (async function* () {})()
            },
        },
        model: {
            transform: async (callback: (editor: unknown) => void) => {
                callback({ default: { get: () => undefined } })
                return registration
            },
        },
    } as unknown as HostContext
    return { host, tools, agents, sessionHooks, subscriptions, disposed: () => disposed }
}

describe("plugin module export", () => {
    test("exports { id: 'octeam', setup }", () => {
        expect(pluginModule.id).toBe("octeam")
        expect(typeof pluginModule.setup).toBe("function")
    })
})

describe("setup()", () => {
    test("registers tools, subagents, the context hook and the event subscription", async () => {
        const root = tmpRoot("server-setup")
        const fake = makeHost(`${root}/project`)

        const cleanup = await pluginModule.setup(fake.host)
        if (cleanup === undefined) throw new Error("setup returned no cleanup")
        expect(typeof cleanup).toBe("function")

        // Tools: every OCTeam tool is registered as a direct-call tool.
        expect(fake.tools.length).toBeGreaterThanOrEqual(25)
        for (const tool of fake.tools) {
            expect(tool.name.startsWith("team_")).toBe(true)
            expect(tool.description.length).toBeGreaterThan(0)
            expect(tool.input).toBeDefined()
            expect(typeof tool.execute).toBe("function")
            expect(tool.options).toEqual({ codemode: false })
        }

        // Subagents: the 9 hardened oct-* presets.
        expect(Object.keys(fake.agents).sort()).toEqual([
            "oct-deep",
            "oct-explore",
            "oct-junior",
            "oct-librarian",
            "oct-metis",
            "oct-momus",
            "oct-multimodal-looker",
            "oct-oracle",
            "oct-ultrabrain",
        ])
        for (const agent of Object.values(fake.agents)) {
            expect(agent.mode).toBe("subagent")
            expect(agent.permissions.length).toBeGreaterThan(0)
        }

        // Mailbox injection rides on the session context hook.
        expect(fake.sessionHooks).toEqual(["context"])

        // The event pump subscribes to exactly the events it translates.
        expect(fake.subscriptions).toEqual([[
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.retry.scheduled",
            "session.status",
            "session.deleted",
        ]])

        // Unloading disposes every registration made by setup().
        await cleanup()
        expect(fake.disposed()).toBe(3)
    })

    test("does not throw when storage root has no prior teams (fresh install)", async () => {
        const root = tmpRoot("server-empty")
        const fake = makeHost(`${root}/project`)

        // All three reconcile functions (rebuildSessionIndex,
        // reconcileActivation, reconcileCrashedTeams) must no-op cleanly on an
        // empty root and finish setup without throwing.
        const cleanup = await pluginModule.setup(fake.host)
        if (cleanup === undefined) throw new Error("setup returned no cleanup")
        await cleanup()
        expect(fake.tools.length).toBeGreaterThanOrEqual(25)
    })

    test("honors the scope option and rejects invalid values", async () => {
        const root = tmpRoot("server-scope")

        const user = makeHost(`${root}/project`, { scope: "USER" })
        const cleanupUser = await pluginModule.setup(user.host)
        if (cleanupUser === undefined) throw new Error("setup returned no cleanup")
        await cleanupUser()

        await expect(pluginModule.setup(makeHost(`${root}/project`, { scope: "bogus" }).host))
            .rejects.toThrow(/invalid scope "bogus"/)
        await expect(pluginModule.setup(makeHost(`${root}/project`, { scope: 3 }).host))
            .rejects.toThrow(/scope must be a string/)
    })
})
