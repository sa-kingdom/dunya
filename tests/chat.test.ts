import {describe, expect, it} from "bun:test";
import {tool} from "ai";
import {z} from "zod";
import {
    buildToolSet,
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
