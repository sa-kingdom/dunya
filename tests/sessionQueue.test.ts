import {describe, expect, it} from "bun:test";
import {SessionQueue, SessionQueueFullError} from "../src/utils/sessionQueue.ts";

describe("SessionQueue", () => {
    it("serializes tasks in strict FIFO order within the same session", async () => {
        const queue = new SessionQueue({maxPending: 5});
        const order: string[] = [];

        const t1 = queue.enqueue("ch-1", async () => {
            order.push("t1:start");
            await new Promise((r) => setTimeout(r, 30));
            order.push("t1:end");
            return 1;
        });
        const t2 = queue.enqueue("ch-1", async () => {
            order.push("t2:start");
            await new Promise((r) => setTimeout(r, 10));
            order.push("t2:end");
            return 2;
        });

        const results = await Promise.all([t1, t2]);
        expect(results).toEqual([1, 2]);
        expect(order).toEqual(["t1:start", "t1:end", "t2:start", "t2:end"]);
        expect(queue.getPendingCount("ch-1")).toBe(0);
    });

    it("allows independent sessions to execute concurrently", async () => {
        const queue = new SessionQueue({maxPending: 3});
        const events: string[] = [];

        const a = queue.enqueue("ch-a", async () => {
            events.push("a:start");
            await new Promise((r) => setTimeout(r, 30));
            events.push("a:end");
        });
        const b = queue.enqueue("ch-b", async () => {
            events.push("b:start");
            await new Promise((r) => setTimeout(r, 5));
            events.push("b:end");
        });

        await Promise.all([a, b]);
        expect(events.indexOf("b:end")).toBeLessThan(events.indexOf("a:end"));
    });

    it("throws SessionQueueFullError when maxPending is exceeded", async () => {
        const queue = new SessionQueue({maxPending: 2});
        let releaseFirst!: () => void;
        const gate = new Promise<void>((r) => {
            releaseFirst = r;
        });

        const t1 = queue.enqueue("ch-full", () => gate);
        const t2 = queue.enqueue("ch-full", async () => "second");

        await expect(
            queue.enqueue("ch-full", async () => "third"),
        ).rejects.toBeInstanceOf(SessionQueueFullError);

        releaseFirst();
        await Promise.all([t1, t2]);
        expect(queue.getPendingCount("ch-full")).toBe(0);
    });

    it("releases the queue cleanly when a task throws", async () => {
        const queue = new SessionQueue({maxPending: 3});

        await expect(
            queue.enqueue("ch-err", async () => {
                throw new Error("boom");
            }),
        ).rejects.toThrow("boom");

        const next = await queue.enqueue("ch-err", async () => "recovered");
        expect(next).toBe("recovered");
        expect(queue.getPendingCount("ch-err")).toBe(0);
    });
});
