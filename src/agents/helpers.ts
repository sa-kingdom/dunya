import type {ToolSet} from "ai";

// Tools that must never be reachable from the unauthenticated web chat:
// live Discord guild access and the shared persistent persona state.
export const webExcludedTools = new Set([
    "discord_get_guilds",
    "discord_get_text_channels",
    "discord_get_messages",
    "discord_send_messages",
    "discord_channel_search",
    "soul_read",
    "soul_write",
    "soul_append",
    "soul_find",
    "soul_replace",
    "soul_clear",
]);

/**
 * Strip reasoning fields from assistant messages in the outgoing request body.
 * @param args - Outgoing OpenAI-compatible request payload.
 * @returns Sanitized request payload.
 */
export function stripReasoningContentFromMessages(
    args: Record<string, unknown>,
): Record<string, unknown> {
    if (!Array.isArray(args.messages)) {
        return args;
    }

    return {
        ...args,
        messages: args.messages.map((msg: unknown) => {
            if (
                typeof msg === "object" &&
                msg !== null &&
                "role" in msg &&
                (msg as {role?: unknown}).role === "assistant"
            ) {
                const cleaned = {...(msg as Record<string, unknown>)};
                delete cleaned.reasoning_content;
                delete cleaned.reasoning;
                return cleaned;
            }
            return msg;
        }),
    };
}

/**
 * Assemble a ToolSet object while filtering out unconfigured (null) tools.
 * @param entries - Map of tool names to tool definitions or null.
 * @returns Filtered ToolSet containing only active tools.
 */
export function buildToolSet(
    entries: Record<string, ToolSet[string] | null>,
): ToolSet {
    const result: ToolSet = {};
    for (const [name, definition] of Object.entries(entries)) {
        if (definition) {
            result[name] = definition;
        }
    }
    return result;
}

/**
 * Filter a full ToolSet to exclude tools disallowed on anonymous web chat.
 * @param allTools - Complete agent ToolSet.
 * @returns Restricted ToolSet for web chat.
 */
export function filterWebTools(allTools: ToolSet): ToolSet {
    const filtered: ToolSet = {};
    for (const [name, definition] of Object.entries(allTools)) {
        if (!webExcludedTools.has(name)) {
            filtered[name] = definition;
        }
    }
    return filtered;
}
