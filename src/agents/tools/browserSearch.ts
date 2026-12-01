import {tool} from "ai";
import {z} from "zod";

import {
    tavily,
} from "@tavily/core";

/**
 * Factory that creates a Tavily search tool if the API key is present.
 * @param apiKey - The Tavily API key.
 * @returns The configured tool when possible.
 */
export function createBrowserSearchTool(apiKey?: string) {
    if (!apiKey) {
        return null;
    }

    const tvly = tavily({apiKey});

    return tool({
        description: "Search the web for real-time information and news using Tavily.",
        inputSchema: z.object({
            query: z.string().describe("The search query"),
        }),
        execute: async ({query}) => {
            console.info("[tool] browser_search", {query});
            try {
                const searchResponse = await tvly.search(query, {
                    searchDepth: "advanced",
                    includeAnswer: true,
                    maxResults: 5,
                });

                if (searchResponse.answer) {
                    return `Answer: ${searchResponse.answer}\n\nSources:\n${searchResponse.results.map((r) => `- ${r.title}: ${r.url}`).join("\n")}`;
                }

                return searchResponse.results
                    .map((r) => `Title: ${r.title}\nURL: ${r.url}\nContent: ${r.content}`)
                    .join("\n\n");
            } catch (error: unknown) {
                console.error("browser_search failed:", error);
                return `Search failed: ${error instanceof Error ? error.message : String(error)}`;
            }
        },
    });
}
