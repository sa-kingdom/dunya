import schedule, {type Job} from "node-schedule";
import {nanoid} from "nanoid";
import ScheduledJob from "../models/scheduledJob.ts";
import {useClient} from "./discord.ts";
import {sliceContent} from "../utils/text.ts";

/**
 * Scheduler core: persistent cron jobs that prompt the agent and send the
 * reply to a Discord channel. Scheduling is powered by node-schedule;
 * jobs are persisted in MySQL via the ScheduledJob model and reloaded on
 * startup. The agent entry point is imported lazily at execution time to
 * avoid a module cycle with the agent tool definitions.
 */

export interface ScheduledJobInfo {
    id: string;
    name: string;
    channelId: string;
    prompt: string;
    cron: string;
    runOnce: boolean;
    enabled: boolean;
    nextRun: string;
    lastRunAt: string;
    lastError: string | null;
}

const jobHandles = new Map<string, Job>();

/**
 * Validate a 5 or 6 field cron expression by attempting to parse it.
 * node-schedule supports both standard 5-field and 6-field (with seconds)
 * expressions, matching noire's accepted formats. Expressions are
 * interpreted in server-local time.
 * @param cron - Cron expression to validate.
 * @returns True when the expression parses into a valid schedule.
 */
function isValidCron(cron: string): boolean {
    const parts = cron.trim().split(/\s+/);
    if (parts.length !== 5 && parts.length !== 6) {
        return false;
    }
    try {
        const job = schedule.scheduleJob(cron, () => {});
        if (!job) {
            return false;
        }
        job.cancel();
        return true;
    } catch {
        return false;
    }
}

/**
 * Execute a scheduled job: prompt the agent with the stored instruction
 * and send the reply to the target Discord channel.
 * @param jobId - Scheduled job ID.
 */
async function runJob(jobId: string): Promise<void> {
    const job = await ScheduledJob.findByPk(jobId);
    if (!job || !job.enabled) {
        return;
    }

    try {
        const client = useClient();
        const channel = await client.channels.fetch(job.channelId);
        if (!channel || !("send" in channel)) {
            throw new Error(`Channel ${job.channelId} not found or not messageable`);
        }

        // Lazy import to avoid a module cycle: chat.ts registers the
        // scheduler tools which import this module.
        const {chatWithAI} = await import("../agents/chat.ts");

        const fullPrompt =
            "Background scheduled task:\n" +
            "Please generate the final message to be sent based on the instructions. " +
            "Output plain text only, do not include any extra content.\n" +
            `Instruction: ${job.prompt}`;

        const reply = await chatWithAI(
            {
                channelId: job.channelId,
                channelName: "name" in channel ? channel.name : undefined,
            },
            fullPrompt,
        );

        const snippets = sliceContent(reply, 1900);
        if (snippets.length === 0) {
            throw new Error("Agent returned an empty response");
        }
        for (const snippet of snippets) {
            await (channel as {send: (c: string) => Promise<unknown>}).send(snippet);
        }

        await job.update({lastRunAt: new Date(), lastError: null});

        if (job.runOnce) {
            await disableJob(jobId);
        }
    } catch (error) {
        console.error(`[scheduler] Job ${jobId} failed:`, error);
        await job.update({
            lastRunAt: new Date(),
            lastError: error instanceof Error ? error.message : String(error),
        });
    }
}

/**
 * Register a job with node-schedule.
 * @param job - ScheduledJob model instance.
 */
function scheduleJob(job: ScheduledJob): void {
    const handle = schedule.scheduleJob(job.cron, () => {
        void runJob(job.id);
    });
    if (!handle) {
        throw new Error(`Invalid cron expression: ${job.cron}`);
    }
    jobHandles.set(job.id, handle);
}

/**
 * Remove a job's active schedule handle if present.
 * @param jobId - Scheduled job ID.
 */
function unscheduleJob(jobId: string): void {
    const handle = jobHandles.get(jobId);
    if (handle) {
        handle.cancel();
        jobHandles.delete(jobId);
    }
}

/**
 * Load all enabled jobs from the database and register them.
 */
export async function startScheduler(): Promise<void> {
    const jobs = await ScheduledJob.findAll({where: {enabled: true}});
    for (const job of jobs) {
        try {
            scheduleJob(job);
        } catch (error) {
            console.error(`[scheduler] Failed to schedule job ${job.id}:`, error);
        }
    }
    console.info(`[scheduler] Started with ${jobHandles.size} active job(s).`);
}

/**
 * Cancel all active job handles.
 */
export function stopScheduler(): void {
    for (const handle of jobHandles.values()) {
        handle.cancel();
    }
    jobHandles.clear();
}

/**
 * Create a new scheduled job and register it.
 * @param input - Job fields.
 * @returns The created job ID.
 */
export async function createJob(input: {
    channelId: string;
    prompt: string;
    cron: string;
    name?: string;
    runOnce?: boolean;
}): Promise<string> {
    if (!isValidCron(input.cron)) {
        throw new Error(
            `Invalid cron expression: "${input.cron}". ` +
            "Expected 5 or 6 fields, e.g. \"0 9 * * *\" (daily at 09:00 local time) " +
            "or \"*/5 * * * *\" (every 5 minutes).",
        );
    }

    const job = await ScheduledJob.create({
        id: nanoid(),
        name: input.name ?? "",
        channelId: input.channelId,
        prompt: input.prompt,
        cron: input.cron,
        runOnce: input.runOnce ?? false,
        enabled: true,
    });

    try {
        scheduleJob(job);
    } catch (error) {
        await job.destroy();
        throw error;
    }
    return job.id;
}

/**
 * List all scheduled jobs with their next run time.
 * @returns Job info list.
 */
export async function listJobs(): Promise<ScheduledJobInfo[]> {
    const jobs = await ScheduledJob.findAll({order: [["createdAt", "ASC"]]});
    return jobs.map((job) => {
        const handle = jobHandles.get(job.id);
        const nextInvoke = handle?.nextInvocation();
        return {
            id: job.id,
            name: job.name,
            channelId: job.channelId,
            prompt: job.prompt,
            cron: job.cron,
            runOnce: job.runOnce,
            enabled: job.enabled,
            nextRun: job.enabled && nextInvoke ? nextInvoke.toISOString() : "none",
            lastRunAt: job.lastRunAt ? job.lastRunAt.toISOString() : "none",
            lastError: job.lastError,
        };
    });
}

/**
 * Update a scheduled job's fields and refresh its active schedule.
 * @param jobId - Scheduled job ID.
 * @param updates - Fields to update.
 * @returns True when the job exists.
 */
export async function updateJob(
    jobId: string,
    updates: {
        channelId?: string;
        prompt?: string;
        cron?: string;
        name?: string;
        runOnce?: boolean;
        enabled?: boolean;
    },
): Promise<boolean> {
    const job = await ScheduledJob.findByPk(jobId);
    if (!job) {
        return false;
    }

    if (updates.cron !== undefined && !isValidCron(updates.cron)) {
        throw new Error(`Invalid cron expression: "${updates.cron}"`);
    }

    await job.update(updates);

    if (job.enabled) {
        try {
            unscheduleJob(jobId);
            scheduleJob(job);
        } catch (error) {
            console.error(`[scheduler] Failed to reschedule job ${jobId}:`, error);
            await job.update({enabled: false});
            unscheduleJob(jobId);
            throw error;
        }
    } else {
        unscheduleJob(jobId);
    }
    return true;
}

/**
 * Disable a job and remove its active schedule.
 * @param jobId - Scheduled job ID.
 * @returns True when the job exists.
 */
export async function disableJob(jobId: string): Promise<boolean> {
    const job = await ScheduledJob.findByPk(jobId);
    if (!job) {
        return false;
    }
    await job.update({enabled: false});
    unscheduleJob(jobId);
    return true;
}

/**
 * Enable a job and register its schedule.
 * @param jobId - Scheduled job ID.
 * @returns True when the job exists.
 */
export async function enableJob(jobId: string): Promise<boolean> {
    const job = await ScheduledJob.findByPk(jobId);
    if (!job) {
        return false;
    }
    await job.update({enabled: true});
    try {
        unscheduleJob(jobId);
        scheduleJob(job);
    } catch (error) {
        await job.update({enabled: false});
        throw error;
    }
    return true;
}

/**
 * Delete a job and remove its active schedule.
 * @param jobId - Scheduled job ID.
 * @returns True when the job exists.
 */
export async function deleteJob(jobId: string): Promise<boolean> {
    const job = await ScheduledJob.findByPk(jobId);
    if (!job) {
        return false;
    }
    unscheduleJob(jobId);
    await job.destroy();
    return true;
}
