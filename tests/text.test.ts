import {describe, expect, it} from "bun:test";
import {
    buildMessageChunks,
    extractDiscordMessageLinks,
    formatRecentChannelMessages,
    parseMarkdown,
    sliceContent,
} from "../src/utils/text.ts";

describe("sliceContent", () => {
    it("returns empty array for empty content or non-positive maxLength", () => {
        expect(sliceContent("", 100)).toEqual([]);
        expect(sliceContent("hello", 0)).toEqual([]);
        expect(sliceContent("hello", -10)).toEqual([]);
    });

    it("keeps short text in a single snippet", () => {
        expect(sliceContent("line 1\nline 2", 100)).toEqual(["line 1\nline 2"]);
    });

    it("splits long plain text across line boundaries within maxLength", () => {
        const text = Array.from({length: 10}, (_, i) => `line-${i}-content`).join("\n");
        const chunks = sliceContent(text, 40);
        expect(chunks.length).toBeGreaterThan(1);
        for (const chunk of chunks) {
            expect(chunk.length).toBeLessThanOrEqual(40);
        }
        expect(chunks.join("\n")).toBe(text);
    });

    it("balances Markdown fenced code blocks when splitting mid-block", () => {
        const codeLines = Array.from({length: 12}, (_, i) => `const x${i} = ${i};`).join("\n");
        const text = `前導說明\n\`\`\`ts\n${codeLines}\n\`\`\`\n結尾說明`;
        const chunks = sliceContent(text, 90);

        expect(chunks.length).toBeGreaterThan(1);
        for (const chunk of chunks) {
            expect(chunk.length).toBeLessThanOrEqual(90);
            const fenceCount = (chunk.match(/```/g) || []).length;
            expect(fenceCount % 2).toBe(0);
        }
        // Re-opened chunks should preserve the language tag
        const reopened = chunks.slice(1).filter((c) => c.startsWith("```ts\n"));
        expect(reopened.length).toBeGreaterThanOrEqual(1);
    });
});

describe("parseMarkdown and buildMessageChunks", () => {
    it("parses alternating text and fenced code block segments", () => {
        const md = "第一段\n```ts\nconst a = 1;\n```\n第二段";
        const segments = parseMarkdown(md);
        expect(segments).toEqual([
            {type: "text", content: "第一段"},
            {type: "code", content: "```ts\nconst a = 1;\n```"},
            {type: "text", content: "第二段"},
        ]);
    });

    it("splits short responses by double newlines while keeping code blocks intact", () => {
        const md = "先說結論\n\n這段程式這樣改就好\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```";
        const chunks = buildMessageChunks(md, 1900, Infinity);
        expect(chunks).toEqual([
            "先說結論",
            "這段程式這樣改就好",
            "```ts\nconst a = 1;\n\nconst b = 2;\n```",
        ]);
    });

    it("groups paragraphs and slices oversized code blocks when exceeding maxLength", () => {
        const codeLines = Array.from({length: 12}, (_, i) => `const value_${i} = ${i};`).join("\n");
        const md = `開頭說明\n\n\`\`\`ts\n${codeLines}\n\`\`\`\n\n結尾補充`;
        const chunks = buildMessageChunks(md, 90, Infinity);

        expect(chunks.length).toBeGreaterThan(2);
        for (const chunk of chunks) {
            expect(chunk.length).toBeLessThanOrEqual(90);
            const fenceCount = (chunk.match(/```/g) || []).length;
            expect(fenceCount % 2).toBe(0);
        }
    });

    it("distributes chunks evenly when exceeding a finite limit", () => {
        const md = "p1\n\np2\n\np3\n\np4\n\np5";
        const chunks = buildMessageChunks(md, 1900, 2);
        expect(chunks).toEqual([
            "p1\n\np2\n\np3",
            "p4\n\np5",
        ]);
    });
});

describe("formatRecentChannelMessages", () => {
    it("sorts chronologically, tags self replies, and respects maxChars by keeping newest", () => {
        const formatted = formatRecentChannelMessages([
            {
                authorName: "Dunya",
                isSelf: true,
                content: "我看一下",
                timestampMs: Date.UTC(2026, 11, 1, 10, 2),
            },
            {
                authorName: "Alice",
                content: "剛剛 Redis 掛了",
                timestampMs: Date.UTC(2026, 11, 1, 10, 1),
                attachments: ["log.txt"],
            },
        ], 3000);

        expect(formatted).toBe(
            "[10:01] Alice: 剛剛 Redis 掛了 [attachments: log.txt]\n" +
            "[10:02] Dunya (you): 我看一下",
        );

        // Tight budget keeps only the newest message
        const tight = formatRecentChannelMessages([
            {authorName: "Alice", content: "older message 123456", timestampMs: 1000},
            {authorName: "Bob", content: "latest", timestampMs: 2000},
        ], 25);
        expect(tight).toBe("[00:00] Bob: latest");
    });
});

describe("extractDiscordMessageLinks", () => {
    it("extracts deduplicated links across discord domains up to maxLinks", () => {
        const text = [
            "看一下 https://discord.com/channels/111/222/333",
            "重複 https://ptb.discord.com/channels/111/222/333",
            "另一則 https://canary.discordapp.com/channels/111/444/555",
            "第三則 https://discord.com/channels/111/666/777",
            "超過上限 https://discord.com/channels/111/888/999",
        ].join(" ");

        expect(extractDiscordMessageLinks(text, 3)).toEqual([
            {guildId: "111", channelId: "222", messageId: "333"},
            {guildId: "111", channelId: "444", messageId: "555"},
            {guildId: "111", channelId: "666", messageId: "777"},
        ]);
    });
});
