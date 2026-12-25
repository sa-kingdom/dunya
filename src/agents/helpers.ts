import {APICallError, type ModelMessage, type ToolSet} from "ai";
import {SessionQueueFullError} from "../utils/sessionQueue.ts";
import {toPromptWithContext} from "../utils/text.ts";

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
    "schedule_list_jobs",
    "schedule_create_job",
    "schedule_update_job",
    "schedule_disable_job",
    "schedule_enable_job",
    "schedule_delete_job",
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

const MAX_OLD_TOOL_RESULT_CHARS = 1500;
const TOOL_RESULT_PREVIEW_CHARS = 400;

/**
 * Estimate token count for a plain string using a conservative heuristic
 * that accounts for both CJK and ASCII text.
 * @param text - Input text to estimate.
 * @returns Estimated token count.
 */
export function estimateTokens(text: string): number {
    if (!text) return 0;
    let cjkChars = 0;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) > 0x7f) {
            cjkChars += 1;
        }
    }
    const asciiChars = text.length - cjkChars;
    return Math.ceil(cjkChars * 1.5 + asciiChars / 4);
}

/**
 * Estimate token count for a single ModelMessage.
 * @param message - Conversation message.
 * @returns Estimated token count including minimal framing overhead.
 */
export function estimateMessageTokens(message: ModelMessage): number {
    const baseOverhead = 4;
    if (typeof message.content === "string") {
        return baseOverhead + estimateTokens(message.content);
    }
    if (Array.isArray(message.content)) {
        let total = baseOverhead;
        for (const part of message.content) {
            if (!part || typeof part !== "object") continue;
            const record = part as Record<string, unknown>;
            if (typeof record.text === "string") {
                total += estimateTokens(record.text);
            } else if ("image" in record) {
                total += 1600;
            } else if ("input" in record || "args" in record) {
                total += estimateTokens(JSON.stringify(record.input ?? record.args ?? {}));
            } else if ("output" in record || "result" in record) {
                const raw = record.output ?? record.result ?? "";
                const serialized = typeof raw === "string" ? raw : JSON.stringify(raw);
                total += estimateTokens(serialized);
            } else {
                total += estimateTokens(JSON.stringify(record));
            }
        }
        return total;
    }
    return baseOverhead;
}

/**
 * Truncate oversized content in an older tool message while keeping its
 * tool-result structure valid for strict providers.
 * @param message - Tool message to compress.
 * @returns Compressed tool message (or original if already compact).
 */
function compressToolMessage(message: ModelMessage): ModelMessage {
    if (message.role !== "tool" || !Array.isArray(message.content)) {
        return message;
    }

    let changed = false;
    const nextParts = message.content.map((part) => {
        if (!part || typeof part !== "object") return part;
        const record = part as Record<string, unknown>;
        if (record.type !== "tool-result") return part;

        const output = record.output as Record<string, unknown> | string | undefined;
        if (output && typeof output === "object" && output.type === "text" && typeof output.value === "string") {
            if (output.value.length > MAX_OLD_TOOL_RESULT_CHARS) {
                changed = true;
                return {
                    ...record,
                    output: {
                        ...output,
                        value: `${output.value.slice(0, TOOL_RESULT_PREVIEW_CHARS)}\n...(truncated)`,
                    },
                };
            }
        } else if (typeof output === "string" && output.length > MAX_OLD_TOOL_RESULT_CHARS) {
            changed = true;
            return {
                ...record,
                output: `${output.slice(0, TOOL_RESULT_PREVIEW_CHARS)}\n...(truncated)`,
            };
        }
        return part;
    });

    if (!changed) return message;
    return {
        ...message,
        content: nextParts,
    } as ModelMessage;
}

/**
 * Prune a message array to fit within a token budget.
 * Stage 1 compresses oversized tool outputs from earlier turns.
 * Stage 2 drops oldest complete user-turn units while preserving system messages
 * and at least the latest turn.
 * @param messages - Full message list for the current step.
 * @param budget - Maximum allowed token budget.
 * @returns Pruned message list safe for tool-call pairing.
 */
export function pruneMessagesForBudget(
    messages: ModelMessage[],
    budget: number,
): ModelMessage[] {
    if (messages.length === 0 || budget <= 0) {
        return messages;
    }

    const totalTokens = (list: ModelMessage[]) =>
        list.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);

    if (totalTokens(messages) <= budget) {
        return messages;
    }

    // Separate leading system messages from conversational turns
    const systemMessages: ModelMessage[] = [];
    const nonSystem: ModelMessage[] = [];
    for (const msg of messages) {
        if (msg.role === "system") {
            systemMessages.push(msg);
        } else {
            nonSystem.push(msg);
        }
    }

    // Find the start index of the most recent user message so current-turn tool outputs stay intact
    let lastUserIndex = -1;
    for (let i = nonSystem.length - 1; i >= 0; i--) {
        if (nonSystem[i]?.role === "user") {
            lastUserIndex = i;
            break;
        }
    }

    // Stage 1: Compress oversized older tool results
    const compressed = nonSystem.map((msg, idx) =>
        idx < lastUserIndex ? compressToolMessage(msg) : msg,
    );

    const afterCompress = [...systemMessages, ...compressed];
    if (totalTokens(afterCompress) <= budget) {
        return afterCompress;
    }

    // Stage 2: Group into complete turn units anchored at user messages and drop oldest turns
    const turns: ModelMessage[][] = [];
    let currentTurn: ModelMessage[] = [];
    for (const msg of compressed) {
        if (msg.role === "user" && currentTurn.length > 0) {
            turns.push(currentTurn);
            currentTurn = [msg];
        } else {
            currentTurn.push(msg);
        }
    }
    if (currentTurn.length > 0) {
        turns.push(currentTurn);
    }

    const systemTokens = totalTokens(systemMessages);
    let remainingBudget = Math.max(0, budget - systemTokens);
    const keptTurns: ModelMessage[][] = [];

    for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i]!;
        const turnTokens = totalTokens(turn);
        if (keptTurns.length === 0 || turnTokens <= remainingBudget) {
            keptTurns.unshift(turn);
            remainingBudget -= turnTokens;
        } else {
            break;
        }
    }

    return [...systemMessages, ...keptTurns.flat()];
}

export type ChatErrorKind =
    | "context_length"
    | "rate_limit_or_server"
    | "timeout"
    | "queue_full"
    | "unknown";

/**
 * Classify an error thrown during chat execution to drive retry and fallback behavior.
 * @param err - Caught error value.
 * @returns Normalized error category.
 */
export function classifyChatError(err: unknown): ChatErrorKind {
    if (err instanceof SessionQueueFullError) {
        return "queue_full";
    }

    const message = err instanceof Error ? err.message : String(err ?? "");
    const errorName = err instanceof Error ? err.name : "";

    if (
        errorName === "TimeoutError" ||
        errorName === "AbortError" ||
        /aborted|timed?\s*out/i.test(message)
    ) {
        return "timeout";
    }

    if (APICallError.isInstance(err)) {
        const statusCode = err.statusCode;
        const body = `${err.message} ${err.responseBody ?? ""}`;
        if (
            statusCode === 400 &&
            /context\s*length|maximum\s*context|token\s*limit|too\s*many\s*tokens|prompt\s*is\s*too\s*long/i.test(body)
        ) {
            return "context_length";
        }
        if (statusCode === 429 || (statusCode !== undefined && statusCode >= 500)) {
            return "rate_limit_or_server";
        }
    }

    if (/context\s*length|maximum\s*context|too\s*many\s*tokens/i.test(message)) {
        return "context_length";
    }

    return "unknown";
}

/**
 * Return an in-character Traditional Chinese fallback message for a classified error.
 * Strictly avoids emojis, kaomoji, Simplified Chinese, and English error strings.
 * @param kind - Classified error category.
 * @returns User-facing fallback response string.
 */
export function getInCharacterErrorFallback(kind: ChatErrorKind): string {
    switch (kind) {
    case "queue_full":
        return "等一下啦 這邊同時太多人在找我講話 你過幾秒再叫我";
    case "context_length":
        return "這串對話太長我腦袋裝不下了 你用重設對話清一下再問我吧";
    case "rate_limit_or_server":
        return "這邊暫時卡住了 你等一下再問我一次";
    case "timeout":
        return "剛想太久卡住了 你簡短一點再問我一次看看";
    default:
        return "這邊突然卡住了 你等一下再問我一次";
    }
}

export interface StoredAuthorInfo {
    authorId?: string;
    authorName?: string;
}

/**
 * Format a user message for persistent conversation history with minimal static
 * author attribution in Dunya's JSON context style, omitting all ephemeral fields.
 * @param textPrompt - Clean user prompt text.
 * @param author - Optional static author metadata.
 * @returns Formatted user message string for conversation history.
 */
export function formatStoredUserMessage(
    textPrompt: string,
    author?: StoredAuthorInfo,
): string {
    const minimalContext: Record<string, string> = {};
    const authorId = author?.authorId?.trim();
    const authorName = author?.authorName?.trim();

    if (authorId && authorId !== "(none)") {
        minimalContext.authorId = authorId;
    }
    if (authorName && authorName !== "Anonymous") {
        minimalContext.authorName = authorName;
    }

    if (Object.keys(minimalContext).length === 0) {
        return textPrompt;
    }

    return toPromptWithContext(textPrompt, minimalContext);
}
