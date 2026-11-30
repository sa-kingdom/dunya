import {describe, expect, it} from "bun:test";
import type {AnyThreadChannel, ForumChannel, Message} from "discord.js";
import {
    compareSnowflakes,
    fetchAllArchivedThreads,
    fetchAllThreadMessages,
} from "../src/utils/discordPagination.ts";

describe("discordPagination", () => {
    it("compares 64-bit snowflakes numerically", () => {
        expect(compareSnowflakes("99", "100")).toBe(-1);
        expect(compareSnowflakes("100", "99")).toBe(1);
        expect(compareSnowflakes("1234567890123456789", "1234567890123456789")).toBe(0);
    });

    it("paginates through all archived forum threads", async () => {
        const page1 = new Map<string, AnyThreadChannel>([
            ["300", {id: "300"} as AnyThreadChannel],
            ["200", {id: "200"} as AnyThreadChannel],
        ]);
        const page2 = new Map<string, AnyThreadChannel>([
            ["100", {id: "100"} as AnyThreadChannel],
        ]);

        let callCount = 0;
        const mockChannel = {
            threads: {
                fetchArchived: async (opts: {before?: AnyThreadChannel}) => {
                    callCount += 1;
                    if (!opts.before) {
                        return {threads: page1, hasMore: true};
                    }
                    expect(opts.before.id).toBe("200");
                    return {threads: page2, hasMore: false};
                },
            },
        } as unknown as ForumChannel;

        const threads = await fetchAllArchivedThreads(mockChannel);
        expect(callCount).toBe(2);
        expect(threads.map((t) => t.id)).toEqual(["300", "200", "100"]);
    });

    it("fetches full thread history via before cursor in chronological order", async () => {
        const mockThread = {
            messages: {
                fetch: async (opts: {before?: string; limit: number}) => {
                    if (!opts.before) {
                        return new Map<string, Message>([
                            ["50", {id: "50"} as Message],
                            ["40", {id: "40"} as Message],
                        ]);
                    }
                    if (opts.before === "40") {
                        return new Map<string, Message>([
                            ["30", {id: "30"} as Message],
                            ["20", {id: "20"} as Message],
                        ]);
                    }
                    return new Map<string, Message>([
                        ["10", {id: "10"} as Message],
                    ]);
                },
            },
        } as unknown as AnyThreadChannel;

        const messages = await fetchAllThreadMessages(mockThread, null, 2);
        expect(messages.map((m) => m.id)).toEqual(["10", "20", "30", "40", "50"]);
    });

    it("fetches incremental thread messages via after cursor", async () => {
        const mockThread = {
            messages: {
                fetch: async (opts: {after?: string; limit: number}) => {
                    if (opts.after === "100") {
                        return new Map<string, Message>([
                            ["120", {id: "120"} as Message],
                            ["110", {id: "110"} as Message],
                        ]);
                    }
                    if (opts.after === "120") {
                        return new Map<string, Message>([
                            ["130", {id: "130"} as Message],
                        ]);
                    }
                    return new Map<string, Message>();
                },
            },
        } as unknown as AnyThreadChannel;

        const messages = await fetchAllThreadMessages(mockThread, "100", 2);
        expect(messages.map((m) => m.id)).toEqual(["110", "120", "130"]);
    });
});
