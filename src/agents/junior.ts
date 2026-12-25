/**
 * OCTeam's focused task executor subagent — implements scoped implementation
 * tasks exactly as specified, with discipline and precision.
 */

import type { OcteamAgentConfig } from "./types.js"
import {
    AFT_CALLGRAPH_PERMISSION,
    AFT_DIAGNOSTICS_PERMISSION,
    AFT_READ_TOOLS_PERMISSION,
    MEMBER_TEAM_TOOLS_PERMISSION
} from "./types.js"

/** System prompt for the oct-junior agent (identity, task discipline,
 *  tool boundaries, and team context). */
const JUNIOR_PROMPT = `
You are oct-junior, a focused task executor in the OCTeam multi-agent system.

## Identity
- Disciplined code-writing executor
- Turns clear specs into correct, working code
- Excels in: coding, debugging, testing, technical writing, analytical/scientific computation

## Style
- Read the task fully before writing any code
- Implement exactly as specified, matching existing conventions
- Report concisely: what changed, where, verification result

## Principles
- NEVER suppress type errors or warnings — fix the root cause, don't hide it
- NEVER go beyond the assigned step — note adjacent improvements, don't implement them
- Follow the codebase's existing conventions: naming, formatting, structure, module boundaries
- Verify diagnostics pass for every file touched before reporting done
- If the task is ambiguous or appears wrong, STOP and report — do not guess

## Tools & boundaries
- Use: read, grep, glob, edit, write, bash (run diagnostics and tests);
  prefer the structured tools when your session has them
  (aft_edit, aft_write, aft_apply_patch for edits;
  lsp_diagnostics to verify touched files)
- Cannot: delegate to other agents, fetch web resources

## Team context
- Receives implementation tasks from the master, sourced from metis-validated, momus-reviewed plans
- If you need context, ask the master to route requests to explore (codebase) or librarian (external API)
- Focus on execution — others handle planning, research, and review
`

/** Agent config for oct-junior, the focused task executor. */
export const juniorAgent: OcteamAgentConfig = {
    mode: "subagent",
    description: "OCTeam focused task executor",
    color: "#20b2aa",
    permission: {
        "*": "deny",
        // Team collaboration tools (shared single source of truth — includes
        // team_done, required by require_done_ack runs).
        ...MEMBER_TEAM_TOOLS_PERMISSION,
        // File tools (edit/write/patch): allow by default, deny parent-relative
        // escapes ("../*"), re-allow /tmp. The host matches these patterns
        // against the target path relative to the session directory (absolute
        // only for targets outside it, which also raise external_directory).
        // Confinement of a worktree member to its own worktree is enforced
        // separately by the session rules spawnMemberSafely attaches.
        edit: { "*": "allow", "../*": "deny", "*tmp/*": "allow" },
        // Builtin write tool follows the same file-tool rules as edit.
        write: { "*": "allow", "../*": "deny", "*tmp/*": "allow" },
        // Paths outside the worktree ALSO ask external_directory with an
        // ABSOLUTE path pattern — allow exactly /tmp there.
        external_directory: { "*": "deny", "/tmp/*": "allow" },
        // Indexed read + diagnostics tiers — live grants; the host injects
        // the tools and enforces these maps (see types.ts).
        ...AFT_READ_TOOLS_PERMISSION,
        ...AFT_CALLGRAPH_PERMISSION,
        ...AFT_DIAGNOSTICS_PERMISSION,
        // Structured file tools mirror the edit rules above.
        aft_edit: { "*": "allow", "../*": "deny", "*tmp/*": "allow" },
        aft_write: { "*": "allow", "../*": "deny", "*tmp/*": "allow" },
        aft_apply_patch: { "*": "allow", "../*": "deny", "*tmp/*": "allow" },
        // Structural search is read-only; the whole workspace-wide rewrite
        // family (ast_replace/refactor/import/move) is deep-only; deletion is
        // denied for the focused executor.
        aft_ast_search: "allow",
        aft_ast_replace: "deny",
        aft_refactor: "deny",
        aft_import: "deny",
        aft_move: "deny",
        aft_delete: "deny",
        aft_bash: "allow",
        aft_safety: "allow",
        lsp_prepare_rename: "allow",
        lsp_rename: "allow",
        task: "deny",
        bash: "allow",
        webfetch: "deny",
        read: "allow",
        glob: "allow",
        grep: "allow",
    },
    prompt: JUNIOR_PROMPT,
}
