import type {
    AnyThreadChannel,
    ForumChannel,
    Message,
} from "discord.js";

const MESSAGE_PAGE_LIMIT = 100;
const ARCHIVED_THREAD_PAGE_LIMIT = 100;

/**
 * Compare two Discord snowflakes numerically.
 * @param a - First snowflake string.
 * @param b - Second snowflake string.
 * @returns Negative if a < b, positive if a > b, 0 if equal.
 */
export function compareSnowflakes(a: string, b: string): number {
    const diff = BigInt(a) - BigInt(b);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

/**
 * Fetch all archived threads of a forum channel using cursor pagination.
 * @param channel - Target forum channel.
 * @returns All archived threads in the forum channel.
 */
export async function fetchAllArchivedThreads(
    channel: ForumChannel,
): Promise<AnyThreadChannel[]> {
    const collected = new Map<string, AnyThreadChannel>();
    let before: AnyThreadChannel | undefined;
    let hasMore = true;

    while (hasMore) {
        const fetched = await channel.threads.fetchArchived({
            limit: ARCHIVED_THREAD_PAGE_LIMIT,
            ...(before ? {before} : {}),
        });
        if (fetched.threads.size === 0) {
            break;
        }
        let lastThread: AnyThreadChannel | undefined;
        for (const thread of fetched.threads.values()) {
            collected.set(thread.id, thread);
            lastThread = thread;
        }
        hasMore = Boolean(fetched.hasMore) && Boolean(lastThread);
        if (lastThread && before && lastThread.id === before.id) {
            break;
        }
        before = lastThread;
    }

    return Array.from(collected.values());
}

/**
 * Fetch messages from a thread with full pagination.
 * When `afterMessageId` is provided, fetches only messages newer than that ID.
 * Otherwise fetches the entire message history of the thread.
 * @param thread - Target thread channel.
 * @param afterMessageId - Optional lower-bound message ID for incremental sync.
 * @param pageLimit - Page size per request (defaults to Discord's 100-message cap).
 * @returns Chronologically sorted array of fetched Discord messages.
 */
export async function fetchAllThreadMessages(
    thread: AnyThreadChannel,
    afterMessageId?: string | null,
    pageLimit: number = MESSAGE_PAGE_LIMIT,
): Promise<Message[]> {
    const collected = new Map<string, Message>();

    if (afterMessageId) {
        let cursor = afterMessageId;
        while (true) {
            const batch = await thread.messages.fetch({
                limit: pageLimit,
                after: cursor,
            });
            if (batch.size === 0) {
                break;
            }
            let newestId = cursor;
            for (const msg of batch.values()) {
                collected.set(msg.id, msg);
                if (compareSnowflakes(msg.id, newestId) > 0) {
                    newestId = msg.id;
                }
            }
            if (batch.size < pageLimit || newestId === cursor) {
                break;
            }
            cursor = newestId;
        }
    } else {
        let cursor: string | undefined;
        while (true) {
            const batch = await thread.messages.fetch({
                limit: pageLimit,
                ...(cursor ? {before: cursor} : {}),
            });
            if (batch.size === 0) {
                break;
            }
            let oldestId: string | undefined;
            for (const msg of batch.values()) {
                collected.set(msg.id, msg);
                if (!oldestId || compareSnowflakes(msg.id, oldestId) < 0) {
                    oldestId = msg.id;
                }
            }
            if (batch.size < pageLimit || !oldestId || oldestId === cursor) {
                break;
            }
            cursor = oldestId;
        }
    }

    return Array.from(collected.values()).sort((a, b) => compareSnowflakes(a.id, b.id));
}
