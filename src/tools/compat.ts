/**
 * OCTeam's tool-definition API, decoupled from the host plugin SDK.
 *
 * `tool()` mirrors the factory the tool modules were written against:
 * `{ description, args, execute }` with zod field schemas under `tool.schema`,
 * and a string result that becomes the tool's text content.
 * `registerTools()` adapts every definition to OpenCode V2's tool editor: the
 * zod args object is exposed as a Standard JSON Schema input (validated by the
 * host) and the tools stay direct-call only (`codemode: false`), so they are
 * never invoked from inside a Code Mode script.
 */

import type { Plugin } from "@opencode/plugin"
import { z } from "zod"

export { z as schema }

/** Fields of the host tool-call context that OCTeam handlers read. */
export type ToolContext = { readonly sessionID: string }

/** A tool definition as produced by {@link tool}. */
export type ToolDefinition = {
    readonly description: string
    readonly args: z.ZodRawShape
    execute(args: Record<string, unknown>, context: ToolContext): Promise<string>
}

/** A Standard Schema input that can also produce its JSON Schema. */
type StandardInput = Extract<Parameters<ToolEditor["add"]>[0]["input"], { readonly "~standard": unknown }>

/**
 * Expose a zod schema as a Standard Schema with the JSON Schema facet the host
 * requires: the host validates tool input through `~standard.validate` and
 * describes the tool to the model through `~standard.jsonSchema`.
 */
export function standardInput(schema: z.ZodType): StandardInput {
    const jsonSchema = (options: { target: "draft-2020-12" }) => z.toJSONSchema(schema, { target: options.target })
    return {
        "~standard": {
            version: 1,
            vendor: "zod",
            validate: (value: unknown) => schema["~standard"].validate(value),
            jsonSchema: { input: jsonSchema, output: jsonSchema },
        },
    } as unknown as StandardInput
}

/** The tool factory: a definition builder carrying the zod namespace as `schema`. */
type ToolFactory = (<S extends z.ZodRawShape>(def: {
    description: string
    args: S
    execute(args: z.output<z.ZodObject<S>>, context: ToolContext): Promise<string>
}) => ToolDefinition) & { readonly schema: typeof z }

/** Define one team tool from zod field schemas and an async string-returning handler. */
export const tool: ToolFactory = Object.assign(
    (def: Parameters<ToolFactory>[0]) => def as ToolDefinition,
    { schema: z },
)

/** The editor handed to a `ctx.tool.transform` callback. */
type ToolEditor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0]

/** Register every tool under its map key; `context.sessionID` is passed through. */
export function registerTools(editor: ToolEditor, tools: Record<string, ToolDefinition>): void {
    for (const [name, def] of Object.entries(tools)) {
        editor.add({
            name,
            description: def.description,
            input: standardInput(z.object(def.args)),
            options: { codemode: false },
            execute: async (input, context) => ({
                content: await def.execute(input as Record<string, unknown>, context),
            }),
        })
    }
}
