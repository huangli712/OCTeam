/**
 * team_planner tool + planner-session runner.
 *
 * Human-in-the-loop team/workflow authoring:
 *   - op="propose": open ONE oct-metis child session, ask for a tagged
 *     team+workflow JSON block, validate it, and return a preview (no write).
 *   - op="revise": same, but seed the prompt with prior team/workflow + feedback.
 *   - op="write": deterministic validation ONLY (never calls a model), then
 *     persist team.<id>.json + workflow.<id>.json under ctx.directory.
 *
 * The runner (runPlannerSession) owns transport + retry + timeout and extracts
 * JSON strictly from a <team_planner>...</team_planner> tag (prompt-injection
 * safety). Validation is injected as a seam so the runner stays independent of
 * the team/workflow validators. This module reads NO team lifecycle state.
 */

import { existsSync } from "node:fs"
import { unlink } from "node:fs/promises"
import path from "node:path"

import { tool, type ToolDefinition } from "../compat.js"

import type { PluginContext } from "../../core/context.js"
import { logSwallowed } from "../../core/log.js"
import { isEnoent } from "../../core/utils.js"
import { validateWorkflowSteps } from "../../orchestration/workflow/loader.js"
import { isIndexedMember } from "../../state/resolve.js"
import { 
    assertNoSymlinkTraversal,
    atomicWrite,
    withLock
} from "../../state/locks.js"
//
import { validateWorkflowStepsAgainstMembers } from "./validate.js"
import {
    validateMemberAgent,
    validateMemberName
} from "../support.js"

/** Agent name for planner child sessions. */
const PLANNER_AGENT = "oct-metis"

/** Maximum wall-clock wait (ms) for a single planner attempt. */
const PLANNER_TIMEOUT_MS = 300_000

/** Poll interval (ms) while awaiting planner output. */
const PLANNER_POLL_MS = 2_000

/** Number of correction rounds before failing the planner session. */
const PLANNER_MAX_RETRIES = 2

/** Bounded attempts for deleting the child session in finally. */
const PLANNER_DELETE_ATTEMPTS = 3

/** Delay (ms) between child-session delete attempts. */
const PLANNER_DELETE_RETRY_MS = 500

/** Maximum size (10 MiB) of an existing loader file we will read for backup. */
const MAX_BACKUP_BYTES = 10 * 1024 * 1024

/** Regex for a safe lowercase-slug team_id. */
const TEAM_ID_SLUG = /^[a-z0-9-]+$/

/** Regex to extract the <team_planner> JSON block from assistant output. */
const TEAM_PLANNER_TAG = /<team_planner>([\s\S]*?)<\/team_planner>/

/** The parsed planner payload: the two artifacts the runner returns. */
type PlannerResult = { team: unknown; workflow: unknown }

/**
 * Injected validation seam. Returns the (possibly canonicalized) artifacts on
 * success, or `{ error }` with a message fed back to the planner for a retry.
 */
type PlannerValidate = (parsed: PlannerResult) => PlannerResult | { error: string }

/** Output artifact: team and workflow data ready for serialization. */
type PlannerArtifact = {
    readonly directory: string
    readonly teamId: string
    readonly team: unknown
    readonly workflow: unknown
}

/** Polling configuration for awaiting child session output. */
type PollConfig = { readonly timeoutMs: number; readonly pollMs: number }

/** Options for running a single planner session (team_planner). */
type RunPlannerOptions = {
    teamId: string
    parentSessionId: string
    prompt: string
    validate: PlannerValidate
    timeoutMs: number
    pollMs: number
    maxRetries: number
}

/** Result of evaluating a planner session output: either a parsed result or an error message. */
type EvaluatedOutput = { value: PlannerResult } | { error: string }

/** Request shape for the revise planner operation. */
type ReviseRequest = {
    readonly teamId: string
    readonly goal: string
    readonly previousTeam: unknown
    readonly previousWorkflow: unknown
    readonly feedback: string
}

/** Parsed arguments for the team_planner tool. */
type TeamPlannerArgs = {
    op: "propose" | "revise" | "write"
    team_id: string
    goal?: string
    constraints?: string
    previous_team?: unknown
    previous_workflow?: unknown
    feedback?: string
    team?: unknown
    workflow?: unknown
    dry_run?: boolean
    overwrite?: boolean
}

/** Type guard: check if a value is a non-null, non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Promise-based delay helper. */
function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
}

/** Read a file for backup, returning null only when it does not exist.
 * Other failures are thrown so callers never overwrite a file they cannot restore. */
async function readFileForBackup(filePath: string, trustedRoot: string): Promise<string | null> {
    const { open } = await import("node:fs/promises")
    await assertNoSymlinkTraversal(trustedRoot, filePath)
    try {
        // Open with O_NOFOLLOW to reject leaf symlinks atomically and close the
        // lstat-to-readFile race.
        const O_NOFOLLOW = (await import("node:fs")).constants.O_NOFOLLOW ?? 0x20000
        const fh = await open(filePath, O_NOFOLLOW)
        try {
            const stat = await fh.stat()
            if (stat.size > MAX_BACKUP_BYTES) {
                throw new Error(`readFileForBackup: file exceeds ${MAX_BACKUP_BYTES} bytes (${stat.size}): ${filePath}`)
            }
            return await fh.readFile("utf8")
        } finally {
            await fh.close()
        }
    } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
        throw err
    }
}

/**
 * Collect the current turn's assistant text. Mirrors captureMemberOutput: scan
 * from the last user message forward, take assistant text parts, skip synthetic
 * parts. Tolerant of the loosely-typed message shape the host adapter/test client returns.
 */
function extractAssistantText(raw: unknown): string {
    if (!Array.isArray(raw)) return ""
    let start = 0
    for (let i = raw.length - 1; i >= 0; i -= 1) {
        const msg: unknown = raw[i]
        if (isRecord(msg) && isRecord(msg.info) && msg.info.role === "user") {
            start = i + 1
            break
        }
    }
    const texts: string[] = []
    for (let i = start; i < raw.length; i += 1) {
        const msg: unknown = raw[i]
        if (!isRecord(msg) || !isRecord(msg.info) || msg.info.role !== "assistant") continue
        const parts = msg.parts
        if (!Array.isArray(parts)) continue
        for (const part of parts) {
            if (!isRecord(part)) continue
            if (part.type === "text" && part.synthetic !== true && typeof part.text === "string") {
                texts.push(part.text)
            }
        }
    }
    return texts.join("")
}

/**
 * Extract + validate the tagged planner block. JSON is parsed ONLY from inside
 * <team_planner>...</team_planner>; surrounding prose (including injected,
 * untagged JSON) is never parsed or executed.
 */
function evaluatePlannerOutput(output: string, validate: PlannerValidate): EvaluatedOutput {
    const match = TEAM_PLANNER_TAG.exec(output)
    if (match === null) {
        return {
            error: 'No <team_planner>...</team_planner> block found. Reply with exactly one'
                + ' <team_planner>{"team":...,"workflow":...}</team_planner> block and nothing else.',
        }
    }
    const jsonText = (match[1] ?? "").trim()
    let parsed: unknown
    try {
        parsed = JSON.parse(jsonText)
    } catch {
        return { error: `The content inside <team_planner> was not valid JSON: ${jsonText}` }
    }
    if (!isRecord(parsed) || !("team" in parsed) || !("workflow" in parsed)) {
        return { error: 'The <team_planner> JSON must be an object with "team" and "workflow" keys.' }
    }
    const result = validate({ team: parsed.team, workflow: parsed.workflow })
    if ("error" in result) return { error: result.error }
    return { value: { team: result.team, workflow: result.workflow } }
}

/** Build a re-prompt that tells the planner what was wrong and asks it to try again. */
function buildCorrectionPrompt(error: string): string {
    return (
        `Your previous response was rejected:\n\n${error}`
        + `\n\nReply again with exactly one <team_planner>{"team":...,"workflow":...}</team_planner>`
        + ` block that fixes this problem. Output only that block.`
    )
}

/** Poll the child session until it yields complete assistant text, or throw on timeout.
 * Prefer the closing tag, falling back to output that stays unchanged across two
 * polls; on timeout any partial output is returned so the correction loop can
 * report the real error. */
async function pollForAssistantOutput(
    ctx: PluginContext,
    childId: string,
    poll: PollConfig,
): Promise<string> {
    const deadline = Date.now() + poll.timeoutMs
    let lastOutput = ""
    let stableCount = 0
    for (;;) {
        const res = await ctx.client.session.messages({ path: { id: childId } })
        const output = extractAssistantText(res.data ?? [])
        if (output.trim().length > 0) {
            // Accept the team_planner closing tag as a completion signal
            // (the completion probe also tolerates the localized Chinese
            // alias, but the final extraction regex only accepts
            // <team_planner>, so only the English tag yields a valid plan);
            // inner tags may appear before the full response is generated.
            const hasClosingTag = /<\/(?:team_planner|团队规划师)>/.test(output)
            if (hasClosingTag) return output
            if (output === lastOutput) {
                stableCount++
                if (stableCount >= 2) return output
            } else {
                stableCount = 0
                lastOutput = output
            }
        }
        if (Date.now() >= deadline) {
            // Throw on timeout only when NO output was received. If partial
            // output exists, return it so the validation/correction loop can
            // report the actual error.
            if (output.trim().length === 0) {
                throw new Error("team_planner: timed out waiting for planner output")
            }
            return output
        }
        await sleep(poll.pollMs)
    }
}

/**
 * Coerce a write/revise argument to a parsed value. Accepts a JS object
 * (programmatic callers, tests) or a JSON string (natural from LLM tool-call
 * under the unknown() schema). Returns a clear error for malformed input so
 * the caller can surface it as a tool result.
 */
function coerceJsonArg(value: unknown, name: string): { value: unknown } | { error: string } {
    if (value === undefined) return { error: `Error: ${name} is required` }
    if (typeof value === "string") {
        try {
            return { value: JSON.parse(value) }
        } catch (err) {
            return {
                error: `Error: ${name} is a string but not valid JSON: `
                    + `${err instanceof Error ? err.message : String(err)}`,
            }
        }
    }
    return { value }
}

/** Create a PlannerValidate closure that validates against the given team_id. */
function makePlannerValidate(teamId: string): PlannerValidate {
    return parsed => {
        const error = validatePlannerPayload(teamId, parsed.team, parsed.workflow)
        if (error) return { error }
        return { team: parsed.team, workflow: parsed.workflow }
    }
}

/** Build the formatting contract instruction shown to the planner agent. */
function plannerContract(teamId: string): string {
    return [
        "Respond with EXACTLY one block and nothing else:",
        `<team_planner>{"team":{...},"workflow":{...}}</team_planner>`,
        "",
        `- team.name MUST equal "${teamId}".`,
        "- team.members: 1-12 members, each with a preset pool name, a role, and a prompt.",
        "- workflow.steps: task/gate steps. Every member/verifier must be a declared team member,"
            + " and a gate verifier must differ from the task member it verifies.",
        "- Emit raw JSON inside the tag. Do not use markdown fences or add prose.",
    ].join("\n")
}


/** Derive the workflow loader filename from a team_id. */
function workflowFileName(teamId: string): string {
    return `workflow.${teamId}.json`
}

/** Format an artifact preview string with file paths and JSON dumps. */
function formatArtifact(artifact: PlannerArtifact): string {
    const teamPath = path.join(artifact.directory, teamFileName(artifact.teamId))
    const workflowPath = path.join(artifact.directory, workflowFileName(artifact.teamId))
    return [
        "Target loaders:",
        `- ${teamPath}`,
        `- ${workflowPath}`,
        "",
        `${teamFileName(artifact.teamId)}:`,
        JSON.stringify(artifact.team, null, 4),
        "",
        `${workflowFileName(artifact.teamId)}:`,
        JSON.stringify(artifact.workflow, null, 4),
    ].join("\n")
}

/** Validate that team_id is a safe lowercase slug within length bounds. */
function validateTeamId(teamId: string): string | null {
    if (teamId.length < 1 || teamId.length > 64 || !TEAM_ID_SLUG.test(teamId)) {
        return (`Error: team_id "${teamId}" must be a safe lowercase slug `
            + `(lowercase letters, digits, and hyphens only)`)
    }
    return null
}

/** Validate positive integer team bounds and ensure maxMembers covers all members. */
function validatePlannerBounds(bounds: unknown, memberCount: number): string | null {
    if (bounds === undefined) return null
    if (!isRecord(bounds)) return "Error: team.bounds must be an object"
    // Whitelist known bounds keys.
    const KNOWN_BOUNDS = new Set([
        "maxMembers", "maxParallelMembers", "maxTasks", "maxWallClockMinutes",
        "maxMemberTurns", "maxMessagesPerRun",
    ])
    for (const [key, value] of Object.entries(bounds)) {
        if (value !== undefined) {
            if (!KNOWN_BOUNDS.has(key)) {
                return `Error: team.bounds.${key} is not a recognized bounds field`
            }
            if (typeof value !== "number") {
                return `Error: team.bounds.${key} must be numeric`
            }
            if (!Number.isInteger(value) || value < 1) {
                return `Error: team.bounds.${key} must be a positive integer (got ${value})`
            }
        }
    }
    const maxMembers = bounds.maxMembers
    if (typeof maxMembers === "number" && maxMembers < memberCount) {
        return (`Error: team.bounds.maxMembers (${maxMembers}) is less than the number`
            + ` of members (${memberCount})`)
    }
    return null
}

/** Validate team_create-args-like shape; returns member names or an error. */
function validatePlannerTeam(
    teamId: string,
    team: unknown,
): { memberNames: string[] } | { error: string } {
    if (!isRecord(team)) return { error: "Error: team must be an object" }
    if (team.name !== teamId) {
        return { error: `Error: team.name must match team_id "${teamId}"` }
    }
    const members = team.members
    if (!Array.isArray(members) || members.length === 0) {
        return { error: "Error: team.members must be a non-empty array of named members" }
    }
    const memberNames: string[] = []
    const seen = new Set<string>()
    for (let i = 0; i < members.length; i += 1) {
        const member: unknown = members[i]
        if (!isRecord(member)) return { error: `Error: team.members[${i}] must be an object` }
        const name = member.name
        if (typeof name !== "string" || name.length === 0) {
            return { error: `Error: team.members[${i}] is missing a member name` }
        }
        const nameError = validateMemberName(name)
        if (nameError) return { error: nameError }
        if (seen.has(name)) return { error: `Error: duplicate member name "${name}"` }
        seen.add(name)
        memberNames.push(name)
        if (member.agent !== undefined) {
            if (typeof member.agent !== "string") return { error: `Error: team.members[${i}] agent must be a string` }
            const agentError = validateMemberAgent(member.agent)
            if (agentError) return { error: agentError }
        }
        if (member.role !== undefined && typeof member.role !== "string") {
            return { error: `Error: team.members[${i}] role must be a string` }
        }
        // Require planner-produced members to include a role and prompt so
        // team_create can accept the generated team.
        if (typeof member.role !== "string" || member.role.length === 0) {
            return { error: `Error: team.members[${i}] is missing a role` }
        }
        // Roles must be lowercase letters only — stricter than team_create's /^[a-zA-Z]+$/ role pattern.
        if (!/^[a-z]+$/.test(member.role)) {
            return { error: `Error: team.members[${i}] role "${member.role}" must be lowercase letters only` }
        }
        if (typeof member.prompt !== "string" || member.prompt.length === 0) {
            return { error: `Error: team.members[${i}] is missing a prompt` }
        }
        // Apply team_create's 8192-character prompt cap, plus a planner-only 256-character model cap.
        if (member.prompt.length > 8192) {
            return { error: `Error: team.members[${i}] prompt exceeds 8192 characters` }
        }
        // Optional fields type check
        if (member.model !== undefined && typeof member.model !== "string") {
            return { error: `Error: team.members[${i}] model must be a string` }
        }
        if (typeof member.model === "string" && member.model.length > 256) {
            return { error: `Error: team.members[${i}] model exceeds 256 characters` }
        }
        if (member.worktree !== undefined && typeof member.worktree !== "boolean") {
            return { error: `Error: team.members[${i}] worktree must be a boolean` }
        }
    }
    // Enforce team_create's 12-member limit before writing the generated team.
    if (memberNames.length > 12) {
        return { error: `Error: team.members must have at most 12 members (got ${memberNames.length})` }
    }
    const boundsError = validatePlannerBounds(team.bounds, memberNames.length)
    if (boundsError) return { error: boundsError }
    return { memberNames }
}

/** Validate a planner-produced workflow: version, strict_vars, steps structure, and member references. */
function validatePlannerWorkflow(
    teamId: string,
    workflow: unknown,
    memberNames: readonly string[],
): string | null {
    if (!isRecord(workflow)) return "Error: workflow must be an object"
    if (workflow.version !== undefined && workflow.version !== 1) {
        return "Error: workflow.version must be absent or 1"
    }
    if (workflow.strict_vars !== undefined && typeof workflow.strict_vars !== "boolean") {
        return "Error: workflow.strict_vars must be a boolean"
    }
    const stepsResult = validateWorkflowSteps(workflow.steps)
    if ("error" in stepsResult) return stepsResult.error
    return validateWorkflowStepsAgainstMembers(stepsResult.steps, memberNames, teamId)
}

/** Full deterministic validation of a team_id + team + workflow triple. */
function validatePlannerPayload(teamId: string, team: unknown, workflow: unknown): string | null {
    const teamIdError = validateTeamId(teamId)
    if (teamIdError) return teamIdError
    const teamResult = validatePlannerTeam(teamId, team)
    if ("error" in teamResult) return teamResult.error
    return validatePlannerWorkflow(teamId, workflow, teamResult.memberNames)
}

/** Build the initial propose prompt: goal, constraints, and formatting contract. */
function buildProposePrompt(teamId: string, goal: string, constraints: string | undefined): string {
    const lines = [
        `Design an OpenCode team and a deterministic team_workflow for team "${teamId}".`,
        "",
        `Goal: ${goal}`,
    ]
    if (constraints !== undefined && constraints.length > 0) {
        lines.push(`Constraints: ${constraints}`)
    }
    lines.push("", plannerContract(teamId))
    return lines.join("\n")
}

/** Build the revise prompt: goal, feedback, and previous team/workflow as context. */
function buildRevisePrompt(req: ReviseRequest): string {
    return [
        `Revise the OpenCode team and team_workflow for team "${req.teamId}".`,
        "",
        `Goal: ${req.goal}`,
        `Feedback to address: ${req.feedback}`,
        "",
        "Previous team JSON:",
        JSON.stringify(req.previousTeam, null, 2),
        "",
        "Previous workflow JSON:",
        JSON.stringify(req.previousWorkflow, null, 2),
        "",
        plannerContract(req.teamId),
    ].join("\n")
}

/**
 * Drive a single oct-metis child session to produce a validated team+workflow.
 * Creates exactly ONE child session, dispatches the prompt, polls for output,
 * and re-prompts the SAME session with the exact error on a missing tag /
 * malformed JSON / validation failure, up to maxRetries corrections.
 */
export async function runPlannerSession(
    ctx: PluginContext,
    opts: RunPlannerOptions,
): Promise<PlannerResult> {
    // The child session inherits the leader's directory; the planner agent is
    // fixed at creation.
    const created = await ctx.client.session.create({
        body: {
            parentID: opts.parentSessionId,
            title: `team_planner/${opts.teamId}`,
            agent: PLANNER_AGENT,
        },
    })
    const childId = created.data?.id
    if (!childId) {
        throw new Error("team_planner: session.create returned no child session id")
    }

    try {
        const poll: PollConfig = { timeoutMs: opts.timeoutMs, pollMs: opts.pollMs }
        let dispatchText = opts.prompt
        let lastError = ""
        for (let attempt = 0; attempt <= opts.maxRetries; attempt += 1) {
            await ctx.client.session.promptAsync({
                path: { id: childId },
                body: {
                    parts: [
                        {
                            type: "text",
                            text: dispatchText,
                            synthetic: false,
                        }
                    ],
                },
            })
            const output = await pollForAssistantOutput(ctx, childId, poll)
            const evaluated = evaluatePlannerOutput(output, opts.validate)
            if ("value" in evaluated) return evaluated.value
            lastError = evaluated.error
            dispatchText = buildCorrectionPrompt(evaluated.error)
        }
        throw new Error(
            `team_planner: planner did not return a valid team/workflow after`
                + ` ${opts.maxRetries + 1} attempt(s). Last error: ${lastError}`,
        )
    } finally {
        // Close the child session so it does not linger in the session list
        // after the planner completes (success, error, or timeout).
        let deleted = false
        let deleteError: unknown
        for (let attempt = 1; attempt <= PLANNER_DELETE_ATTEMPTS; attempt += 1) {
            try {
                await ctx.client.session.delete({
                    path: { id: childId },
                    query: { directory: ctx.directory },
                })
                deleted = true
                break
            } catch (err) {
                deleteError = err instanceof Error ? err : new Error(String(err))
                if (attempt < PLANNER_DELETE_ATTEMPTS) {
                    await sleep(PLANNER_DELETE_RETRY_MS)
                }
            }
        }
        if (!deleted) {
            logSwallowed(ctx, "planner: child session.delete failed", deleteError, { childId })
        }
    }
}

/** Handle op="propose": validate args, run planner session, return a preview. */
async function runProposeOp(
    ctx: PluginContext,
    sessionID: string,
    args: TeamPlannerArgs,
): Promise<string> {
    const goal = args.goal
    if (typeof goal !== "string" || goal.length === 0) return "Error: op=propose requires `goal`"
    const constraints = typeof args.constraints === "string" ? args.constraints : undefined
    const result = await runPlannerSession(ctx, {
        teamId: args.team_id,
        parentSessionId: sessionID,
        prompt: buildProposePrompt(args.team_id, goal, constraints),
        validate: makePlannerValidate(args.team_id),
        timeoutMs: PLANNER_TIMEOUT_MS,
        pollMs: PLANNER_POLL_MS,
        maxRetries: PLANNER_MAX_RETRIES,
    })
    const artifact = formatArtifact({
        directory: ctx.directory, teamId: args.team_id,
        team: result.team, workflow: result.workflow,
    })
    return `Proposed team + workflow for "${args.team_id}" (nothing written).`
        + `\n\n${artifact}\n\nReview, then call team_planner op="write" to persist.`
}

/** Handle op="revise": validate args, run planner session with feedback, return a preview. */
async function runReviseOp(
    ctx: PluginContext,
    sessionID: string,
    args: TeamPlannerArgs,
): Promise<string> {
    const goal = args.goal
    if (typeof goal !== "string" || goal.length === 0) return "Error: op=revise requires `goal`"
    const feedback = args.feedback
    if (typeof feedback !== "string" || feedback.length === 0) return "Error: op=revise requires `feedback`"
    if (args.previous_team === undefined) return "Error: op=revise requires `previous_team`"
    if (args.previous_workflow === undefined) return "Error: op=revise requires `previous_workflow`"
    // Coerce at the boundary: previous_team/workflow may arrive as JSON strings
    // (LLM tool-call) or objects (programmatic callers); strings must be parsed
    // before buildRevisePrompt stringifies them, or the prompt shows escaped JSON.
    const prevTeamCoerced = coerceJsonArg(args.previous_team, "previous_team")
    if ("error" in prevTeamCoerced) return prevTeamCoerced.error
    const prevWorkflowCoerced = coerceJsonArg(args.previous_workflow, "previous_workflow")
    if ("error" in prevWorkflowCoerced) return prevWorkflowCoerced.error
    const result = await runPlannerSession(ctx, {
        teamId: args.team_id,
        parentSessionId: sessionID,
        prompt: buildRevisePrompt({
            teamId: args.team_id,
            goal,
            previousTeam: prevTeamCoerced.value,
            previousWorkflow: prevWorkflowCoerced.value,
            feedback,
        }),
        validate: makePlannerValidate(args.team_id),
        timeoutMs: PLANNER_TIMEOUT_MS,
        pollMs: PLANNER_POLL_MS,
        maxRetries: PLANNER_MAX_RETRIES,
    })
    const artifact = formatArtifact({
        directory: ctx.directory, teamId: args.team_id,
        team: result.team, workflow: result.workflow,
    })
    return `Revised team + workflow for "${args.team_id}" (nothing written).`
        + `\n\n${artifact}\n\nReview, then call team_planner op="write" to persist.`
}

/** Handle op="write": validate payload deterministically, write loaders to disk. */
async function runWriteOp(ctx: PluginContext, args: TeamPlannerArgs): Promise<string> {
    // Coerce at the boundary: LLM tool-call naturally delivers these as JSON
    // strings under the unknown() schema; programmatic callers deliver objects.
    const teamCoerced = coerceJsonArg(args.team, "team")
    if ("error" in teamCoerced) return teamCoerced.error
    const workflowCoerced = coerceJsonArg(args.workflow, "workflow")
    if ("error" in workflowCoerced) return workflowCoerced.error
    const team = teamCoerced.value
    const workflow = workflowCoerced.value

    const validationError = validatePlannerPayload(args.team_id, team, workflow)
    if (validationError) return validationError
    const teamPath = path.join(ctx.directory, teamFileName(args.team_id))
    const workflowPath = path.join(ctx.directory, workflowFileName(args.team_id))
    const artifact = formatArtifact({
        directory: ctx.directory, teamId: args.team_id,
        team, workflow,
    })
    if (args.dry_run === true) {
        return `Validation OK for "${args.team_id}". Dry run — nothing written.\n\n${artifact}`
    }
    // Hold the planner lock across the existsSync check, backup, both writes,
    // and rollback so a concurrent process (another team_planner write, or team
    // lifecycle writer under the same directory) cannot interleave between the
    // no-overwrite check and the writes, producing a torn team/workflow pair.
    // Use a planner-specific lock name to avoid namespace collision
    // with state.json.lock. The stale-lock reaper treats state.json.lock as
    // a team-state lock and may reap it based on PID liveness; a dedicated
    // name avoids accidental cross-domain deletion.
    return await withLock(path.join(ctx.directory, "planner.lock"), async () => {
        if (args.overwrite !== true && (existsSync(teamPath) || existsSync(workflowPath))) {
            return (
                `Error: refusing to overwrite existing loader(s). ${teamFileName(args.team_id)}`
                + ` or ${workflowFileName(args.team_id)} already exists; pass overwrite: true to replace both.`
            )
        }
        // Back up existing files so rollback can restore them (overwrite:true case).
        // Back up both loader files and abort if either existing file is
        // unreadable, because rollback must not treat unreadable data as missing.
        let teamBackup: string | null = null
        let workflowBackup: string | null = null
        if (args.overwrite === true) {
            try {
                teamBackup = await readFileForBackup(teamPath, ctx.directory)
                workflowBackup = await readFileForBackup(workflowPath, ctx.directory)
            } catch (err) {
                // A file exists but could not be read for backup. Abort BEFORE
                // writing so the original content is not destroyed.
                logSwallowed(
                    ctx,
                    "planner: backup read failed; aborting write to preserve originals",
                    err,
                    { teamId: args.team_id },
                )
                return (`Error: cannot back up existing loader(s) for overwrite (file unreadable).`
                    + ` Aborting before write to preserve original content.`
                    + ` Underlying error: ${err instanceof Error ? err.message : String(err)}`)
            }
        }
        // Use atomicWrite for symlink-safety (refuses to write through symlinks,
        // walks ancestor chain from ctx.directory when trustedRoot is supplied)
        // and crash-safety (tmp + rename, fsync'd).
        // Keep both writes inside one rollback boundary so either failure restores
        // the original loader pair.
        try {
            await atomicWrite(teamPath, `${JSON.stringify(team, null, 4)}\n`, ctx.directory)
            await atomicWrite(workflowPath, `${JSON.stringify(workflow, null, 4)}\n`, ctx.directory)
        } catch (err) {
            // Rollback: restore the ORIGINAL content (or delete if none existed).
            // This is critical for overwrite:true — without it, the old loader
            // data is permanently lost.
            const rollbackPaths = [teamPath, workflowPath] as const
            const rollbackResults = await Promise.allSettled([
                teamBackup !== null
                    ? atomicWrite(teamPath, teamBackup, ctx.directory)
                    : unlink(teamPath).catch((unlinkErr: unknown) => {
                        if (!isEnoent(unlinkErr)) throw unlinkErr
                    }),
                workflowBackup !== null
                    ? atomicWrite(workflowPath, workflowBackup, ctx.directory)
                    : unlink(workflowPath).catch((unlinkErr: unknown) => {
                        if (!isEnoent(unlinkErr)) throw unlinkErr
                    }),
            ])
            for (let index = 0; index < rollbackResults.length; index++) {
                const result = rollbackResults[index]
                const rollbackPath = rollbackPaths[index]
                if (result?.status === "rejected" && rollbackPath !== undefined) {
                    logSwallowed(ctx, "planner: rollback restore failed", result.reason, {
                        teamId: args.team_id,
                        path: rollbackPath,
                    })
                }
            }
            throw err
        }
        return (
            `Wrote ${teamFileName(args.team_id)} and ${workflowFileName(args.team_id)}`
            + ` under ${ctx.directory}.\n\n${artifact}`
        )
    }, ctx.directory)
}

/** Derive the team loader filename from a team_id. */
function teamFileName(teamId: string): string {
    return `team.${teamId}.json`
}

/** Plan and persist team definitions and workflows via a child oct-metis session. */
export function teamPlannerTool(ctx: PluginContext): ToolDefinition {
    return tool({
        description:
            "Master-only planner for authoring a team + team_workflow via an oct-metis child session,"
            + " with a human-in-the-loop propose/revise/write flow. op='propose' generates a"
            + " team+workflow from a goal and returns a preview (writes nothing). op='revise'"
            + " regenerates from previous team/workflow + feedback (writes nothing). op='write'"
            + " performs deterministic validation only (never calls a model) and persists"
            + " team.<team_id>.json + workflow.<team_id>.json; supports dry_run, defaults to"
            + " no-overwrite, and overwrite:true replaces both. Reads no existing team state.",
        args: {
            op: tool.schema.enum(["propose", "revise", "write"]),
            team_id: tool.schema.string().min(1).describe(
                "Safe lowercase slug; the generated team.name must equal it.",
            ),
            goal: tool.schema.string().optional().describe(
                "propose/revise: the objective the team+workflow must accomplish.",
            ),
            constraints: tool.schema.string().optional().describe(
                "propose: optional extra constraints for the planner.",
            ),
            previous_team: tool.schema.unknown().optional().describe("revise: the prior team JSON to revise."),
            previous_workflow: tool.schema.unknown().optional().describe("revise: the prior workflow JSON to revise."),
            feedback: tool.schema.string().max(32768).optional().describe("revise: what to change about the previous plan."),
            team: tool.schema.unknown().optional().describe("write: the team JSON to validate and persist."),
            workflow: tool.schema.unknown().optional().describe("write: the workflow JSON to validate and persist."),
            dry_run: tool.schema.boolean().optional().describe(
                "write: validate + preview target paths without writing.",
            ),
            overwrite: tool.schema.boolean().optional().describe("write: replace both loaders if they already exist."),
        },
        async execute(args, context) {
            // Master-only: reject an indexed member session BEFORE any planner
            // session is opened or any loader is written.
            if (isIndexedMember(context.sessionID)) {
                return "Error: team_planner is master-only; a team member session cannot run it"
            }
            const teamIdError = validateTeamId(args.team_id)
            if (teamIdError) return teamIdError
            switch (args.op) {
                case "propose":
                    return await runProposeOp(ctx, context.sessionID, args)
                case "revise":
                    return await runReviseOp(ctx, context.sessionID, args)
                case "write":
                    return await runWriteOp(ctx, args)
                default:
                    args.op satisfies never
                    return "Error: unknown team_planner op"
            }
        },
    })
}
