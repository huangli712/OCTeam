import fs from "node:fs/promises"

import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import type { PluginContext } from "../src/core/context.js"
import { createContextHook } from "../src/hooks.js"
import { countUnreadMessages, writeMailboxMessage } from "../src/messaging/mailbox.js"
import { processedPath, teamDir } from "../src/state/paths.js"
import { initTeamState } from "../src/state/store.js"
import type { Message } from "../src/core/types.js"
import { indexMasterTeam, indexMember, setActiveTeam, unindexSession } from "../src/state/resolve.js"
import { cleanupTmpRoots, makeMember, makeState, tmpRoot } from './helpers.js';

afterAll(cleanupTmpRoots)

const LEAD = "ses_lead"
const MEMBER = "ses_member"
const TEAM = "math"
const MEMBER_NAME = "solver"

/** A model-request message in the shape the session context hook receives. */
type TestMsg = { role: "user" | "assistant"; content: Array<{ type: string; text: string }> }

/** The context hook only reads ctx.storageRoot; a thin stub is enough. */
function ctxFor(root: string): PluginContext {
    return { storageRoot: root } as unknown as PluginContext
}

/** Fresh hook input each call (message content gets replaced on injection). */
function makeInput(sessionID: string, role: "user" | "assistant" = "user"): {
    sessionID: string
    messages: TestMsg[]
} {
    return { sessionID, messages: [{ role, content: [] }] }
}

function makeMsg(id: string, body: string, to: string = MEMBER_NAME): Message {
    return {
        version: 1,
        id,
        from: "verifier",
        to,
        kind: "message",
        body,
        timestamp: Date.now(),
        deliveryStatus: "pending",
    }
}

async function exists(p: string): Promise<boolean> {
    try {
        await fs.stat(p)
        return true
    } catch {
        return false
    }
}

afterEach(() => {
    unindexSession(LEAD)
    unindexSession(MEMBER)
})

describe("context hook delivery (Q1 fix)", () => {
    test("drains member mailbox and injects unread as a text part", async () => {
        const root = tmpRoot("transform-deliver")
        await initTeamState(root, makeState(TEAM, LEAD, [makeMember(MEMBER_NAME, MEMBER)]), LEAD)
        indexMember(MEMBER, TEAM, MEMBER_NAME, LEAD, root)
        const dir = teamDir(root, TEAM, LEAD)
        await writeMailboxMessage(dir, MEMBER_NAME, makeMsg("m1", "x=2"))

        const hook = createContextHook(ctxFor(root))
        const input = makeInput(MEMBER)
        await hook(input)

        // Injected into the (only) user message.
        expect(input.messages[0].content).toHaveLength(1)
        expect(input.messages[0].content[0].text).toContain("x=2")
        expect(input.messages[0].content[0].text).toContain("team_message")
        // Inbox drained, message committed to processed.
        expect(await countUnreadMessages(dir, MEMBER_NAME)).toBe(0)
        expect(await exists(processedPath(dir, MEMBER_NAME))).toBe(true)
    })
})

describe("context hook master exclusion (Q3)", () => {
    test("master session is not drained by the context hook", async () => {
        const root = tmpRoot("transform-master")
        const team = await initTeamState(root, makeState(TEAM, LEAD, [makeMember(MEMBER_NAME, MEMBER)], Date.now()), LEAD)
        indexMasterTeam(LEAD, TEAM, LEAD, root, team.directory)
        setActiveTeam(LEAD, team.directory)
        const dir = teamDir(root, TEAM, LEAD)
        await writeMailboxMessage(dir, "master", makeMsg("m1", "result", "master"))

        const hook = createContextHook(ctxFor(root))
        const input = makeInput(LEAD)
        await hook(input)

        // Not injected here; the master mailbox is left for the event-handler drain.
        expect(input.messages[0].content).toHaveLength(0)
        expect(await countUnreadMessages(dir, "master")).toBe(1)
    })
})
