import {describe, expect, it} from "bun:test";
import {extractTextFromMessageContent, sliceContent} from "../src/utils/text.ts";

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

describe("extractTextFromMessageContent", () => {
    it("returns plain string content directly", () => {
        expect(extractTextFromMessageContent("嘿 迪火")).toBe("嘿 迪火");
    });

    it("extracts text blocks and ignores thinking/reasoning blocks", () => {
        const blocks = [
            {type: "thinking", thinking: "internal reasoning"},
            {type: "reasoning", text: "hidden"},
            {type: "text", text: "嘿 迪火\n怎樣 今天忙完啦"},
        ];
        expect(extractTextFromMessageContent(blocks)).toBe("嘿 迪火\n怎樣 今天忙完啦");
    });

    it("returns empty string for thinking-only or unsupported content", () => {
        expect(extractTextFromMessageContent([{type: "thinking"}])).toBe("");
        expect(extractTextFromMessageContent(null)).toBe("");
    });
});
