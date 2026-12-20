import { inferenceBudget } from "@repo/agent";
import type { CommandState } from "@repo/contracts/events";
import type { GenerationEvent } from "@repo/contracts/generations";
import { filterSecrets } from "@repo/policy";
import { backgroundKey } from "@repo/session";
import type { Controller } from "../commands/registry.ts";
import { generationError } from "../render/command.ts";
import { safeText } from "./editor.ts";
import { generationOutput } from "./generation.ts";

type Job = ReturnType<Controller["listJobs"]>[number];
type Running = { abort: AbortController; done: Promise<void> };

function describe(job: Job) {
  return safeText(
    `${job.id} · ${job.status} · ${job.calls} model ${job.calls === 1 ? "call" : "calls"} · ${job.title}`,
  );
}

async function drain(stream: AsyncGenerator<GenerationEvent>) {
  for await (const event of stream) {
    if (event.type === "finish") return "complete";
    if (event.type === "error") return event.code;
  }
  return "interrupted";
}

export function terminalJobs(controller: Controller, notify: (text: string) => void) {
  const running = new Map<string, Running>();

  async function launch(prompt: string, parent: CommandState) {
    if (!prompt || /^(\/|@history:)/.test(prompt))
      return "Use /background <question> with plain text. Each job starts with empty history.";
    if (!controller.inference()?.withContext)
      return "Start Harness with a provider and --context to use /background.";
    if (running.size >= 2) return "Two jobs already running. Use /jobs to inspect or cancel one.";
    const id = crypto.randomUUID();
    const abort = new AbortController();
    const stream = controller.generate(
      prompt,
      backgroundKey(id),
      { conversationId: id, modelId: parent.modelId, mode: "ask" },
      abort.signal,
      inferenceBudget(),
      parent,
    );
    const first = await stream.next();
    if (first.done || first.value.type !== "start") {
      await stream.return(undefined);
      return generationError(first.value?.type === "error" ? first.value.code : "uncertain");
    }
    const short = id.slice(0, 8);
    const done = drain(stream)
      .catch(() => "interrupted")
      .then((status) => notify(`Job ${short} · ${status} · /jobs show ${short}`))
      .finally(() => running.delete(id));
    running.set(id, { abort, done });
    return `Started read-only job ${id}. Use /jobs show ${short}. Exiting cancels running jobs.`;
  }

  return {
    async execute(input: string, state: CommandState) {
      const text = input.trim();
      if (text.startsWith("/background"))
        return launch(text.slice("/background".length).trim(), state);
      if (text === "/jobs") {
        const jobs = controller.listJobs();
        return jobs.length
          ? [
              "Recent background jobs · /jobs show|cancel <id> · First 8 characters accepted",
              ...jobs.map(describe),
            ].join("\n")
          : "No background jobs in this project.";
      }
      const match = /^\/jobs\s+(show|cancel)\s+([a-f0-9-]{8,36})$/.exec(text);
      if (!match?.[2]) return "Use /jobs, /jobs show <id> or /jobs cancel <id>.";
      const job = controller.readJob(match[2]);
      if (!job) return "No unique job matches that ID. Check /jobs.";
      if (match[1] === "cancel") {
        const live = running.get(job.id);
        if (job.status !== "running") return describe(job);
        if (!live) return "Cancel this job in the terminal that started it.";
        live.abort.abort();
        return `Cancellation requested for ${job.id}.`;
      }
      const output = generationOutput();
      let answer = "";
      if (job.stale) answer = "Sources changed. Inspect the saved conversation or start a new job.";
      else
        for (const event of job.result?.events ?? []) {
          answer = output(
            event.type === "text" ? { ...event, text: filterSecrets(event.text) } : event,
          );
        }
      return [describe(job), answer, `Conversation · /open ${job.id}`].filter(Boolean).join("\n");
    },
    async close() {
      const active = [...running.values()];
      for (const job of active) job.abort.abort();
      await Promise.allSettled(active.map((job) => job.done));
    },
  };
}
