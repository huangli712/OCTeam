/**
 * Unit tests for mergeRulesMonotonic: rules another source (user config)
 * attached to an oct-* agent may only TIGHTEN OCTeam's preset, never loosen
 * it, and preset rules must always survive the merge.
 *
 * The host applies the LAST matching rule, so each assertion checks both the
 * rule list and the resulting effect for a concrete action/resource.
 */

import { describe, expect, test } from "bun:test"

import { mergeRulesMonotonic, permissionToRules } from "../src/agents/index.js"
import type { HostPermissionRule } from "../src/core/host.js"
import type { OcteamAgentPermission } from "../src/agents/types.js"

const PRESET: OcteamAgentPermission = {
    "*": "deny",
    edit: "deny",
    task: { "*": "deny", "oct-librarian": "allow", "oct-explore": "allow" },
    bash: "deny",
    read: "allow",
}

const PRESET_RULES = permissionToRules(PRESET)

/** Effect of the last rule matching an exact action and resource; "allow" when none matches. */
function effectOf(rules: readonly HostPermissionRule[], action: string, resource: string): string {
    const regexOf = (pattern: string) => new RegExp(`^${pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`)
    const match = [...rules].reverse().find(rule => regexOf(rule.action).test(action) && regexOf(rule.resource).test(resource))
    return match?.effect ?? "allow"
}

describe("mergeRulesMonotonic preserves preset rules under user tightening", () => {
    test("preset converts task/bash to the host's subagent/shell actions", () => {
        expect(PRESET_RULES).toEqual([
            { action: "*", resource: "*", effect: "deny" },
            { action: "edit", resource: "*", effect: "deny" },
            { action: "subagent", resource: "*", effect: "deny" },
            { action: "subagent", resource: "oct-librarian", effect: "allow" },
            { action: "subagent", resource: "oct-explore", effect: "allow" },
            { action: "shell", resource: "*", effect: "deny" },
            { action: "read", resource: "*", effect: "allow" },
        ])
    })

    test("user asking to loosen a denied action is rejected; preset nested allows survive", () => {
        // ask(rank=1) < deny(rank=2): an "ask" here would LOOSEN the deny baseline.
        const result = mergeRulesMonotonic(PRESET_RULES, [{ action: "subagent", resource: "*", effect: "ask" }])
        expect(result).toEqual(PRESET_RULES)
        expect(effectOf(result, "subagent", "oct-oracle")).toBe("deny")
        // Preset's explicit allows must survive.
        expect(effectOf(result, "subagent", "oct-librarian")).toBe("allow")
        expect(effectOf(result, "subagent", "oct-explore")).toBe("allow")
    })

    test("user allow rules are dropped", () => {
        const result = mergeRulesMonotonic(PRESET_RULES, [
            { action: "edit", resource: "*", effect: "allow" },
            { action: "webfetch", resource: "*", effect: "allow" },
        ])
        expect(result).toEqual(PRESET_RULES)
        expect(effectOf(result, "edit", "/app/a.ts")).toBe("deny")
        expect(effectOf(result, "webfetch", "https://x")).toBe("deny")
    })

    test("user denying one subtool preserves the other preset allows", () => {
        const result = mergeRulesMonotonic(PRESET_RULES, [{ action: "subagent", resource: "oct-oracle", effect: "deny" }])
        // User addition present and winning.
        expect(effectOf(result, "subagent", "oct-oracle")).toBe("deny")
        // Preset allows MUST survive.
        expect(effectOf(result, "subagent", "oct-librarian")).toBe("allow")
        expect(effectOf(result, "subagent", "oct-explore")).toBe("allow")
    })

    test("user tightening a subtool from allow to deny preserves other allows", () => {
        const result = mergeRulesMonotonic(PRESET_RULES, [{ action: "subagent", resource: "oct-librarian", effect: "deny" }])
        expect(effectOf(result, "subagent", "oct-librarian")).toBe("deny")
        // Other preset allow must survive.
        expect(effectOf(result, "subagent", "oct-explore")).toBe("allow")
    })

    test("scalar preset + scalar user works correctly", () => {
        const rules = permissionToRules({ "*": "deny", edit: "allow", read: "allow" })
        const result = mergeRulesMonotonic(rules, [{ action: "edit", resource: "*", effect: "deny" }])
        expect(effectOf(result, "edit", "/app/a.ts")).toBe("deny")
        expect(effectOf(result, "read", "/app/a.ts")).toBe("allow")
    })

    test("an ask is kept where the preset allows the action", () => {
        const rules = permissionToRules({ "*": "deny", edit: { "*": "allow", "../*": "deny" } })
        const result = mergeRulesMonotonic(rules, [{ action: "edit", resource: "/secret/*", effect: "ask" }])
        expect(effectOf(result, "edit", "/secret/key")).toBe("ask")
        expect(effectOf(result, "edit", "/app/src/a.ts")).toBe("allow")
    })

    test("nested edit patterns keep their last-match-wins order", () => {
        const rules = permissionToRules({ "*": "deny", edit: { "*": "allow", "../*": "deny", "*tmp/*": "allow" } })
        expect(effectOf(rules, "edit", "/app/src/a.ts")).toBe("allow")
        expect(effectOf(rules, "edit", "../escape.ts")).toBe("deny")
        expect(effectOf(rules, "edit", "/tmp/scratch.ts")).toBe("allow")
    })
})
