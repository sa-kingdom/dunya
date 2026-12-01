import {describe, expect, it} from "bun:test";
import {tool} from "ai";
import {z} from "zod";
import {
    buildToolSet,
    ConversationStore,
    filterWebTools,
    stripReasoningContentFromMessages,
    webExcludedTools,
} from "../src/agents/helpers.ts";
import {createCurrentTimeTool} from "../src/agents/tools/currentDatetime.ts";
import {createCodeExecutionTool} from "../src/agents/tools/codeExecution.ts";

describe("stripReasoningContentFromMessages", () => {
    it("strips reasoning_content and reasoning from assistant messages", () => {
        const payload = {
            model: "sak-dunya",
            messages: [
                {role: "system", content: "You are Dunya"},
                {role: "user", content: "hi"},
                {
                    role: "assistant",
                    content: "",
                    reasoning_content: "internal thought",
                    reasoning: "hidden thought",
                    tool_calls: [{id: "call_1", type: "function", function: {name: "soul_read", arguments: "{}"}}],
                },
                {role: "tool", tool_call_id: "call_1", content: "soul text"},
            ],
        };

        const cleaned = stripReasoningContentFromMessages(payload);
        const messages = cleaned.messages as Record<string, unknown>[];

        expect(messages).toHaveLength(4);
        expect(messages[2]).toEqual({
            role: "assistant",
            content: "",
            tool_calls: [{id: "call_1", type: "function", function: {name: "soul_read", arguments: "{}"}}],
        });
        expect("reasoning_content" in messages[2]).toBe(false);
        expect("reasoning" in messages[2]).toBe(false);
        expect(messages[3]).toEqual({role: "tool", tool_call_id: "call_1", content: "soul text"});
    });

    it("returns payload unchanged when messages is not an array", () => {
        const payload = {model: "sak-dunya"};
        expect(stripReasoningContentFromMessages(payload)).toEqual(payload);
    });
});

describe("buildToolSet and filterWebTools", () => {
    const dummyTool = tool({
        description: "dummy",
        inputSchema: z.object({}),
        execute: async () => "ok",
    });

    it("drops null entries when building a ToolSet", () => {
        const toolSet = buildToolSet({
            current_time: dummyTool,
            browser_search: null,
            soul_read: dummyTool,
        });
        expect(Object.keys(toolSet)).toEqual(["current_time", "soul_read"]);
    });

    it("excludes discord and soul tools from anonymous web chat", () => {
        const allTools = buildToolSet({
            current_time: dummyTool,
            discord_get_guilds: dummyTool,
            soul_read: dummyTool,
            soul_write: dummyTool,
            discussion_search: dummyTool,
        });
        const webTools = filterWebTools(allTools);
        expect(Object.keys(webTools)).toEqual(["current_time", "discussion_search"]);
        for (const excluded of webExcludedTools) {
            expect(excluded in webTools).toBe(false);
        }
    });
});

describe("Vercel AI SDK migrated tools", () => {
    it("executes current_time tool with Zod v4 schema", async () => {
        const timeTool = createCurrentTimeTool();
        expect(typeof timeTool.execute).toBe("function");
        const output = await timeTool.execute!(
            {locale: "zh-TW", timeZone: "Asia/Taipei"},
            {toolCallId: "test_1", messages: []},
        );
        const parsed = JSON.parse(String(output));
        expect(parsed.timeZone).toBe("Asia/Taipei");
        expect(typeof parsed.iso).toBe("string");
    });

    it("executes code_execution tool in QuickJS sandbox", async () => {
        const codeTool = createCodeExecutionTool();
        const output = await codeTool.execute!(
            {code: "return 17 * 23;", timeoutMs: 5000},
            {toolCallId: "test_2", messages: []},
        );
        expect(String(output)).toContain("391");
    });
});

describe("ConversationStore", () => {
    it("evicts least-recently-used channels when exceeding maxChannels", () => {
        const store = new ConversationStore({maxChannels: 2, ttlMs: 60_000, maxTurnsPerEpoch: 5});

        store.prepareTurn("c1", 1000);
        store.commitMessages("c1", [{role: "user", content: "hi 1"}], 1000);

        store.prepareTurn("c2", 1001);
        store.commitMessages("c2", [{role: "user", content: "hi 2"}], 1001);

        // Touch c1 so c2 becomes the least-recently-used channel
        store.prepareTurn("c1", 1002);

        // Adding c3 should evict c2 while preserving c1 and c3
        store.prepareTurn("c3", 1003);
        store.commitMessages("c3", [{role: "user", content: "hi 3"}], 1003);

        expect(store.size).toBe(2);
        expect(store.getHistory("c1", 1004)).toHaveLength(1);
        expect(store.getHistory("c2", 1004)).toHaveLength(0);
        expect(store.getHistory("c3", 1004)).toHaveLength(1);
    });

    it("expires stale channels past ttlMs", () => {
        const store = new ConversationStore({maxChannels: 10, ttlMs: 1000, maxTurnsPerEpoch: 5});

        store.prepareTurn("c1", 1000);
        store.commitMessages("c1", [{role: "user", content: "old"}], 1000);

        expect(store.getHistory("c1", 1500)).toHaveLength(1);
        expect(store.getHistory("c1", 2500)).toHaveLength(0);
    });

    it("trims oldest turn batches smoothly via sliding window without cliff resets", () => {
        const store = new ConversationStore({
            maxChannels: 10,
            ttlMs: 60_000,
            maxTurns: 2,
            maxMessages: 6,
        });

        expect(store.prepareTurn("c1", 1000)).toEqual([]);
        store.commitTurn("c1", [
            {role: "user", content: "turn 1"},
            {role: "assistant", content: "reply 1"},
        ], 1000);

        expect(store.prepareTurn("c1", 1001)).toHaveLength(2);
        store.commitTurn("c1", [
            {role: "user", content: "turn 2"},
            {role: "assistant", content: "reply 2"},
        ], 1001);

        // 3rd turn drops turn 1 smoothly while preserving turn 2 and turn 3 intact
        store.prepareTurn("c1", 1002);
        store.commitTurn("c1", [
            {role: "user", content: "turn 3"},
            {role: "assistant", content: "reply 3"},
        ], 1002);

        const history = store.getHistory("c1", 1003);
        expect(history).toEqual([
            {role: "user", content: "turn 2"},
            {role: "assistant", content: "reply 2"},
            {role: "user", content: "turn 3"},
            {role: "assistant", content: "reply 3"},
        ]);
    });

    it("never splits a turn batch when enforcing maxMessages", () => {
        const store = new ConversationStore({
            maxChannels: 10,
            ttlMs: 60_000,
            maxTurns: 10,
            maxMessages: 4,
        });

        store.commitTurn("c1", [
            {role: "user", content: "q1"},
            {role: "assistant", content: "a1"},
        ], 1000);
        store.commitTurn("c1", [
            {role: "user", content: "q2"},
            {role: "assistant", content: "tool-step"},
            {role: "assistant", content: "a2"},
        ], 1001);

        // Total 5 > maxMessages 4 -> drops batch 1 cleanly, keeping batch 2 intact starting with user
        const history = store.getHistory("c1", 1002);
        expect(history).toHaveLength(3);
        expect(history[0]).toEqual({role: "user", content: "q2"});
    });
});
