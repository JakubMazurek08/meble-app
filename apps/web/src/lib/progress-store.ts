import type { ProgressEvent, ProgressStage } from "@meble/shared";
import { ProgressEventSchema } from "@meble/shared";

export type { ProgressEvent, ProgressStage };

type Listener = (evt: ProgressEvent) => void;

type JobState = {
  last?: ProgressEvent;
  listeners: Set<Listener>;
};

const jobs = new Map<string, JobState>();

function getJob(jobId: string): JobState {
  let state = jobs.get(jobId);
  if (!state) {
    state = { listeners: new Set() };
    jobs.set(jobId, state);
  }
  return state;
}

export function publishProgress(evt: ProgressEvent): void {
  // Validate once at publish time so every subscriber can trust the shape.
  const parsed = ProgressEventSchema.parse(evt);
  const job = getJob(parsed.jobId);
  job.last = parsed;
  for (const listener of job.listeners) listener(parsed);
}

export function subscribeProgress(jobId: string, listener: Listener): () => void {
  const job = getJob(jobId);
  job.listeners.add(listener);
  if (job.last) listener(job.last);
  return () => {
    job.listeners.delete(listener);
  };
}
