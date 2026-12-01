import type {ModelMessage, ToolSet} from "ai";

export interface ConversationEntry {
    messages: ModelMessage[];
    turns: number;
    lastAccessedAt: number;
}

export interface ConversationStoreOptions {
    maxChannels?: number;
    ttlMs?: number;
    maxTurnsPerEpoch?: number;
}

/**
 * Bounded, TTL-aware in-memory conversation store with LRU eviction.
 * Prevents unbounded memory growth from ephemeral web chat sessions while
 * capping per-channel turn history.
 */
export class ConversationStore {
    private readonly entries = new Map<string, ConversationEntry>();
    private readonly maxChannels: number;
    private readonly ttlMs: number;
    private readonly maxTurnsPerEpoch: number;

    constructor(options: ConversationStoreOptions = {}) {
        this.maxChannels = options.maxChannels ?? 500;
        this.ttlMs = options.ttlMs ?? 2 * 60 * 60 * 1000;
        this.maxTurnsPerEpoch = options.maxTurnsPerEpoch ?? 30;
    }

    /**
     * Remove expired entries and evict least-recently-used channels when over capacity.
     * @param now - Current timestamp in milliseconds.
     */
    prune(now: number = Date.now()): void {
        for (const [key, entry] of this.entries) {
            if (now - entry.lastAccessedAt > this.ttlMs) {
                this.entries.delete(key);
            }
        }
        while (this.entries.size > this.maxChannels) {
            const oldestKey = this.entries.keys().next().value;
            if (oldestKey === undefined) break;
            this.entries.delete(oldestKey);
        }
    }

    /**
     * Begin a new turn for a channel: prunes stale entries, resets the channel
     * if it reached `maxTurnsPerEpoch`, touches LRU order, and returns prior history.
     * @param channelId - Channel or session identifier.
     * @param now - Current timestamp in milliseconds.
     * @returns Snapshot of prior messages for this turn.
     */
    prepareTurn(channelId: string, now: number = Date.now()): ModelMessage[] {
        this.prune(now);
        const existing = this.entries.get(channelId);
        if (!existing || existing.turns >= this.maxTurnsPerEpoch) {
            this.entries.delete(channelId);
            this.entries.set(channelId, {
                messages: [],
                turns: 1,
                lastAccessedAt: now,
            });
            this.prune(now);
            return [];
        }

        // Refresh LRU order by re-inserting at the end of the Map
        this.entries.delete(channelId);
        existing.turns += 1;
        existing.lastAccessedAt = now;
        this.entries.set(channelId, existing);
        return [...existing.messages];
    }

    /**
     * Save the updated message list for a channel after a successful model response.
     * @param channelId - Channel or session identifier.
     * @param messages - Complete updated message array.
     * @param now - Current timestamp in milliseconds.
     */
    commitMessages(
        channelId: string,
        messages: ModelMessage[],
        now: number = Date.now(),
    ): void {
        const existing = this.entries.get(channelId);
        const turns = existing?.turns ?? 1;
        this.entries.delete(channelId);
        this.entries.set(channelId, {
            messages,
            turns,
            lastAccessedAt: now,
        });
        this.prune(now);
    }

    /**
     * Reset conversation history for a channel.
     * @param channelId - Channel or session identifier.
     */
    reset(channelId: string): void {
        this.entries.delete(channelId);
    }

    /**
     * Read current stored messages for a channel (returning empty if expired).
     * @param channelId - Channel or session identifier.
     * @param now - Current timestamp in milliseconds.
     * @returns Stored message array.
     */
    getHistory(channelId: string, now: number = Date.now()): ModelMessage[] {
        const entry = this.entries.get(channelId);
        if (!entry) return [];
        if (now - entry.lastAccessedAt > this.ttlMs) {
            this.entries.delete(channelId);
            return [];
        }
        return [...entry.messages];
    }

    /** Number of active channels currently stored. */
    get size(): number {
        return this.entries.size;
    }
}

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
