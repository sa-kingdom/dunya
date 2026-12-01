import type {ModelMessage, ToolSet} from "ai";

export interface ConversationEntry {
    batches: ModelMessage[][];
    lastAccessedAt: number;
}

export interface ConversationStoreOptions {
    maxChannels?: number;
    ttlMs?: number;
    maxTurns?: number;
    maxTurnsPerEpoch?: number;
    maxMessages?: number;
}

/**
 * Bounded, TTL-aware in-memory conversation store with LRU eviction and
 * turn-batch sliding window trimming. Keeping messages grouped by turn ensures
 * old turns drop smoothly without cliff resets or orphaned tool messages.
 */
export class ConversationStore {
    private readonly entries = new Map<string, ConversationEntry>();
    private readonly maxChannels: number;
    private readonly ttlMs: number;
    private readonly maxTurns: number;
    private readonly maxMessages: number;

    constructor(options: ConversationStoreOptions = {}) {
        this.maxChannels = options.maxChannels ?? 500;
        this.ttlMs = options.ttlMs ?? 6 * 60 * 60 * 1000;
        this.maxTurns = options.maxTurns ?? options.maxTurnsPerEpoch ?? 30;
        this.maxMessages = options.maxMessages ?? 60;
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
     * Trim oldest turn batches when the channel exceeds maxTurns or maxMessages.
     * Always preserves at least the most recent batch and never splits a turn.
     * @param batches - Mutable list of per-turn message batches.
     */
    private trimBatches(batches: ModelMessage[][]): void {
        while (batches.length > this.maxTurns) {
            batches.shift();
        }
        let totalMessages = batches.reduce((sum, batch) => sum + batch.length, 0);
        while (batches.length > 1 && totalMessages > this.maxMessages) {
            const removed = batches.shift();
            totalMessages -= removed ? removed.length : 0;
        }
    }

    /**
     * Begin a new turn for a channel: prunes stale entries, touches LRU order,
     * and returns the flattened prior history.
     * @param channelId - Channel or session identifier.
     * @param now - Current timestamp in milliseconds.
     * @returns Snapshot of prior messages for this turn.
     */
    prepareTurn(channelId: string, now: number = Date.now()): ModelMessage[] {
        this.prune(now);
        const existing = this.entries.get(channelId);
        if (!existing) {
            this.entries.set(channelId, {
                batches: [],
                lastAccessedAt: now,
            });
            this.prune(now);
            return [];
        }

        // Refresh LRU order by re-inserting at the end of the Map
        this.entries.delete(channelId);
        existing.lastAccessedAt = now;
        this.entries.set(channelId, existing);
        return existing.batches.flat();
    }

    /**
     * Append a completed turn batch (user message + model/tool response messages)
     * and trim oldest batches via the sliding window.
     * @param channelId - Channel or session identifier.
     * @param turnMessages - Complete message list produced during this single turn.
     * @param now - Current timestamp in milliseconds.
     */
    commitTurn(
        channelId: string,
        turnMessages: ModelMessage[],
        now: number = Date.now(),
    ): void {
        if (turnMessages.length === 0) return;
        const existing = this.entries.get(channelId);
        const batches = existing ? [...existing.batches, [...turnMessages]] : [[...turnMessages]];
        this.trimBatches(batches);
        this.entries.delete(channelId);
        this.entries.set(channelId, {
            batches,
            lastAccessedAt: now,
        });
        this.prune(now);
    }

    /**
     * Replace the stored message list for a channel as a single batch.
     * @param channelId - Channel or session identifier.
     * @param messages - Complete updated message array.
     * @param now - Current timestamp in milliseconds.
     */
    commitMessages(
        channelId: string,
        messages: ModelMessage[],
        now: number = Date.now(),
    ): void {
        const batches = messages.length > 0 ? [[...messages]] : [];
        this.trimBatches(batches);
        this.entries.delete(channelId);
        this.entries.set(channelId, {
            batches,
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
        return entry.batches.flat();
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
