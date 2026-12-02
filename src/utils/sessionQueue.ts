export interface SessionQueueOptions {
    /** Maximum number of queued tasks allowed per session (including active). */
    maxPending?: number;
}

/**
 * Thrown when a session already has too many pending tasks in the queue.
 */
export class SessionQueueFullError extends Error {
    readonly sessionId: string;
    readonly pending: number;

    constructor(sessionId: string, pending: number) {
        super(`Session queue full for ${sessionId} (${pending} pending)`);
        this.name = "SessionQueueFullError";
        this.sessionId = sessionId;
        this.pending = pending;
    }
}

interface QueueEntry {
    tail: Promise<void>;
    pending: number;
}

/**
 * Lightweight per-session FIFO serializer.
 * Ensures turns in the same channel execute sequentially so conversation
 * history reads and writes never race or interleave.
 */
export class SessionQueue {
    private readonly queues = new Map<string, QueueEntry>();
    private readonly maxPending: number;

    constructor(options: SessionQueueOptions = {}) {
        this.maxPending = options.maxPending ?? 3;
    }

    /**
     * Acquire exclusive FIFO turn ownership for a session.
     * Callers MUST invoke the returned release function in a finally block.
     * @param sessionId - Channel or session identifier.
     * @returns Release callback to advance the queue.
     */
    async acquire(sessionId: string): Promise<() => void> {
        const existing = this.queues.get(sessionId);
        if (existing && existing.pending >= this.maxPending) {
            throw new SessionQueueFullError(sessionId, existing.pending);
        }

        const entry: QueueEntry = existing ?? {
            tail: Promise.resolve(),
            pending: 0,
        };
        entry.pending += 1;
        this.queues.set(sessionId, entry);

        const prev = entry.tail;
        let releaseTail!: () => void;
        const nextTail = new Promise<void>((resolve) => {
            releaseTail = resolve;
        });
        entry.tail = nextTail;

        await prev;

        let released = false;
        return () => {
            if (released) return;
            released = true;
            entry.pending -= 1;
            if (entry.pending <= 0) {
                this.queues.delete(sessionId);
            }
            releaseTail();
        };
    }

    /**
     * Run an async task sequentially within the given session.
     * @param sessionId - Channel or session identifier.
     * @param task - Async function to execute once turn ownership is acquired.
     * @returns Resolved value of the task.
     */
    async enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
        const release = await this.acquire(sessionId);
        try {
            return await task();
        } finally {
            release();
        }
    }

    /**
     * Inspect current pending count for a session (including active task).
     * @param sessionId - Channel or session identifier.
     * @returns Number of active + waiting tasks.
     */
    getPendingCount(sessionId: string): number {
        return this.queues.get(sessionId)?.pending ?? 0;
    }
}
