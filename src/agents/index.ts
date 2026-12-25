/**
 * Register OCTeam's built-in subagents into the OpenCode agent registry
 * through a `ctx.agent.transform` callback (OpenCode V2 plugin API).
 */

import { Agent, type Plugin } from "@opencode/plugin"

import type { HostPermissionRule } from "../core/host.js"

import { oracleAgent } from "./oracle.js"
import { librarianAgent } from "./librarian.js"
import { exploreAgent } from "./explore.js"
import { metisAgent } from "./metis.js"
import { momusAgent } from "./momus.js"
import { juniorAgent } from "./junior.js"
import { deepAgent } from "./deep.js"
import { ultrabrainAgent } from "./ultrabrain.js"
import { multimodalLookerAgent } from "./multimodal-looker.js"
import type { OcteamAgentConfig, OcteamAgentPermission, OcteamPermissionAction } from "./types.js"

/** Editor handed to a `ctx.agent.transform` callback. */
type AgentEditor = Parameters<Parameters<Plugin.Context["agent"]["transform"]>[0]>[0]

/**
 * OCTeam's built-in subagents. No `model` field is pinned here on purpose:
 * OCTeam is a provider-agnostic plugin and cannot assume which models the host
 * environment has installed (hardcoding e.g. "claude-sonnet-4" would break for
 * OpenAI-only or local-model users). Model selection is delegated to the user,
 * resolved at team-creation time via MemberSpec.model, then the user's global
 * default config, then the leader session's model (see resolveCreateModel in
 * tools/lifecycle/create.ts).
 */
export const OCTEAM_AGENTS: Record<string, OcteamAgentConfig> = {
    "oct-oracle": oracleAgent,
    "oct-librarian": librarianAgent,
    "oct-explore": exploreAgent,
    "oct-metis": metisAgent,
    "oct-momus": momusAgent,
    "oct-multimodal-looker": multimodalLookerAgent,
    "oct-junior": juniorAgent,
    "oct-deep": deepAgent,
    "oct-ultrabrain": ultrabrainAgent,
}

/** Return whether a value is a supported scalar permission action. */
function isPermissionAction(value: unknown): value is OcteamPermissionAction {
    return value === "allow" || value === "deny" || value === "ask"
}

/** Preset tool keys that map onto a differently named host permission action. */
const LEGACY_TOOL_ACTIONS: Record<string, string> = { bash: "shell", task: "subagent", write: "edit" }

/**
 * Convert a preset permission map into ordered host rules. The host applies
 * the LAST matching rule, so a nested map such as
 * { "*": "allow", "../*": "deny", "*tmp/*": "allow" } keeps its meaning when
 * emitted in insertion order. Scalar entries deny/allow the whole action.
 * `write` shares the host's single "edit" action and is skipped when the
 * preset already carries an `edit` entry.
 */
export function permissionToRules(permission: OcteamAgentPermission | undefined): HostPermissionRule[] {
    const rules: HostPermissionRule[] = []
    for (const [tool, value] of Object.entries(permission ?? {})) {
        if (tool === "write" && permission?.edit !== undefined) continue
        const action = LEGACY_TOOL_ACTIONS[tool] ?? tool
        if (isPermissionAction(value)) {
            rules.push({ action, resource: "*", effect: value })
        } else if (value !== undefined) {
            for (const [resource, effect] of Object.entries(value)) {
                rules.push({ action, resource, effect })
            }
        }
    }
    return rules
}

/** Match an action name against a rule's action pattern (`*` is a wildcard). */
function matchesAction(pattern: string, action: string): boolean {
    if (pattern === "*") return true
    const regex = new RegExp(`^${pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`)
    return regex.test(action)
}

/** Effect of the last preset rule with a universal resource that matches `action`, if any. */
function universalBaseline(rules: readonly HostPermissionRule[], action: string): HostPermissionRule["effect"] | undefined {
    for (let i = rules.length - 1; i >= 0; i--) {
        const rule = rules[i]
        if (rule.resource === "*" && matchesAction(rule.action, action)) return rule.effect
    }
    return undefined
}

/**
 * Merge rules another source (user config, another plugin) already attached to
 * an oct-* agent onto OCTeam's preset rules. The user may only TIGHTEN (allow →
 * ask → deny), never loosen: a deny is always kept, an ask is kept only where
 * the preset allows the action, and allow rules are dropped. Preset rules come
 * first, so every kept rule still wins under the host's last-match-wins rule.
 */
export function mergeRulesMonotonic(
    preset: readonly HostPermissionRule[],
    existing: readonly HostPermissionRule[],
): HostPermissionRule[] {
    const kept = existing.filter(rule => {
        if (rule.effect === "deny") return true
        if (rule.effect !== "ask") return false
        return universalBaseline(preset, rule.action) === "allow"
    })
    return [...preset, ...kept.map(rule => ({ action: rule.action, resource: rule.resource, effect: rule.effect }))]
}

/**
 * Create the transform that registers OCTeam's built-in subagents. For oct-*
 * names (security-hardened presets) the security-critical fields — mode,
 * system prompt, description, permissions — are ALWAYS overridden with
 * OCTeam's definitions, because a user (or attacker with config write access)
 * could otherwise inject a malicious prompt or loosen the preset. Existing
 * permission rules are honored only where they TIGHTEN the preset (see
 * mergeRulesMonotonic). Non-security fields of an existing entry (model,
 * color, steps, hidden) are preserved so users can still pin a model.
 */
export function createAgentTransform(): (editor: AgentEditor) => void {
    return editor => {
        for (const [name, def] of Object.entries(OCTEAM_AGENTS)) {
            const id = Agent.ID.make(name)
            const presetRules = permissionToRules(def.permission)
            const exists = editor.get(id) !== undefined
            editor.update(id, agent => {
                if (!exists) {
                    agent.name = Agent.Name.make(name)
                    if (def.color !== undefined) agent.color = def.color
                }
                agent.mode = def.mode
                agent.description = def.description
                agent.system = def.prompt
                agent.permissions.splice(0, agent.permissions.length, ...mergeRulesMonotonic(presetRules, agent.permissions))
            })
        }
    }
}
