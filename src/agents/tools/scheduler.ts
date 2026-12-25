import {tool} from "ai";
import {z} from "zod";
import {
    createJob,
    listJobs,
    updateJob,
    disableJob,
    enableJob,
    deleteJob,
} from "../../init/scheduler.ts";
import {getCurrentChannelId} from "../../utils/toolContext.ts";

const cronDescription =
    "Cron expression with 5 or 6 fields, in server-local time. " +
    "Examples: \"0 9 * * *\" daily at 09:00, \"*/5 * * * *\" every 5 minutes, " +
    "\"0 9 * * 1\" every Monday at 09:00. " +
    "6-field format includes seconds first: \"0 0 9 * * *\".";

/**
 * Tool for listing all scheduled jobs.
 */
export function createScheduleListJobsTool() {
    return tool({
        description: "List all scheduled jobs with their schedule, status, and last run result.",
        inputSchema: z.object({}),
        execute: async () => {
            console.info("[tool] schedule_list_jobs");
            try {
                const jobs = await listJobs();
                if (jobs.length === 0) {
                    return "No scheduled jobs.";
                }
                const lines = [`count=${jobs.length}`];
                for (const j of jobs) {
                    lines.push(
                        "--- job ---",
                        `id=${j.id}`,
                        `name=${j.name || "none"}`,
                        `channel_id=${j.channelId}`,
                        `cron=${j.cron}`,
                        `run_once=${j.runOnce}`,
                        `enabled=${j.enabled}`,
                        `next_run=${j.nextRun}`,
                        `last_run=${j.lastRunAt}`,
                        `last_error=${j.lastError || "none"}`,
                        `prompt=${j.prompt}`,
                    );
                }
                return lines.join("\n");
            } catch (error) {
                console.error("[tool] schedule_list_jobs failed:", error);
                return `Failed to list scheduled jobs: ${
                    error instanceof Error ? error.message : String(error)
                }`;
            }
        },
    });
}

/**
 * Tool for creating a scheduled job.
 */
export function createScheduleCreateJobTool() {
    return tool({
        description:
            "Create a scheduled job. When the cron schedule fires, the agent is " +
            "prompted with the given instruction and the reply is sent to the " +
            "target Discord channel. Use this when the user asks for reminders, " +
            "recurring reports, or any future/periodic action.",
        inputSchema: z.object({
            cronExpression: z.string().describe(cronDescription),
            prompt: z.string().describe("Instruction for the agent when the job triggers."),
            channelId: z
                .string()
                .optional()
                .describe("Discord channel ID to send the reply to. Defaults to the current channel."),
            name: z.string().optional().describe("Optional descriptive name for the job."),
            runOnce: z
                .boolean()
                .optional()
                .describe("Whether to run the job only once, then auto-disable it."),
        }),
        execute: async ({cronExpression, prompt, channelId, name, runOnce}) => {
            console.info("[tool] schedule_create_job", {cronExpression, name, runOnce});
            const targetChannelId = channelId ?? getCurrentChannelId();
            if (!targetChannelId) {
                return "Failed to create scheduled job: channelId is required in this context.";
            }
            try {
                const jobId = await createJob({
                    channelId: targetChannelId,
                    prompt,
                    cron: cronExpression,
                    name,
                    runOnce,
                });
                return `Successfully created scheduled job with ID: ${jobId}`;
            } catch (error) {
                console.error("[tool] schedule_create_job failed:", error);
                return `Failed to create scheduled job: ${
                    error instanceof Error ? error.message : String(error)
                }`;
            }
        },
    });
}

/**
 * Tool for updating a scheduled job.
 */
export function createScheduleUpdateJobTool() {
    return tool({
        description: "Update an existing scheduled job's configuration.",
        inputSchema: z.object({
            jobId: z.string().describe("The ID of the job to update."),
            cronExpression: z.string().optional().describe(cronDescription),
            prompt: z.string().optional().describe("New instruction for the agent."),
            channelId: z.string().optional().describe("New Discord channel ID."),
            name: z.string().optional().describe("New descriptive name."),
            runOnce: z.boolean().optional().describe("New run-once setting."),
            enabled: z.boolean().optional().describe("New enabled setting."),
        }),
        execute: async ({jobId, cronExpression, prompt, channelId, name, runOnce, enabled}) => {
            console.info("[tool] schedule_update_job", {jobId});
            try {
                const updated = await updateJob(jobId, {
                    cron: cronExpression,
                    prompt,
                    channelId,
                    name,
                    runOnce,
                    enabled,
                });
                return updated ?
                    `Successfully updated scheduled job ${jobId}.` :
                    `Job ${jobId} not found.`;
            } catch (error) {
                console.error("[tool] schedule_update_job failed:", error);
                return `Failed to update scheduled job: ${
                    error instanceof Error ? error.message : String(error)
                }`;
            }
        },
    });
}

/**
 * Tool for disabling a scheduled job.
 */
export function createScheduleDisableJobTool() {
    return tool({
        description: "Disable a scheduled job by its ID. The job is kept but will not run.",
        inputSchema: z.object({
            jobId: z.string().describe("The ID of the job to disable."),
        }),
        execute: async ({jobId}) => {
            console.info("[tool] schedule_disable_job", {jobId});
            try {
                const ok = await disableJob(jobId);
                return ok ?
                    `Successfully disabled job ${jobId}.` :
                    `Job ${jobId} not found.`;
            } catch (error) {
                console.error("[tool] schedule_disable_job failed:", error);
                return `Failed to disable scheduled job: ${
                    error instanceof Error ? error.message : String(error)
                }`;
            }
        },
    });
}

/**
 * Tool for enabling a scheduled job.
 */
export function createScheduleEnableJobTool() {
    return tool({
        description: "Enable a previously disabled scheduled job by its ID.",
        inputSchema: z.object({
            jobId: z.string().describe("The ID of the job to enable."),
        }),
        execute: async ({jobId}) => {
            console.info("[tool] schedule_enable_job", {jobId});
            try {
                const ok = await enableJob(jobId);
                return ok ?
                    `Successfully enabled job ${jobId}.` :
                    `Job ${jobId} not found.`;
            } catch (error) {
                console.error("[tool] schedule_enable_job failed:", error);
                return `Failed to enable scheduled job: ${
                    error instanceof Error ? error.message : String(error)
                }`;
            }
        },
    });
}

/**
 * Tool for deleting a scheduled job.
 */
export function createScheduleDeleteJobTool() {
    return tool({
        description: "Permanently delete a scheduled job by its ID.",
        inputSchema: z.object({
            jobId: z.string().describe("The ID of the job to delete."),
        }),
        execute: async ({jobId}) => {
            console.info("[tool] schedule_delete_job", {jobId});
            try {
                const ok = await deleteJob(jobId);
                return ok ?
                    `Successfully deleted job ${jobId}.` :
                    `Job ${jobId} not found.`;
            } catch (error) {
                console.error("[tool] schedule_delete_job failed:", error);
                return `Failed to delete scheduled job: ${
                    error instanceof Error ? error.message : String(error)
                }`;
            }
        },
    });
}
