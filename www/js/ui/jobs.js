// Long jobs (transcribing, writing notes) keep running when the person looks at another screen. This small
// registry remembers each running job so a screen that is opened again can show its progress and cancel it.
import { Emitter } from '../core/events.js';

const jobs = new Map();

/** The running job for a key such as 'stt:<recId>', or null. */
export const getJob = (key) => jobs.get(key) || null;

/**
 * run({ signal, onProgress }) does the work. Returns the job:
 *   job.progress   the latest progress payload (or null)
 *   job.on('progress' | 'done', fn)   'done' carries { error } where error is null on success
 *   job.cancel()
 */
export function startJob(key, run) {
  const existing = jobs.get(key);
  if (existing) return existing;
  const controller = new AbortController();
  const job = new Emitter();
  job.progress = null;
  job.cancel = () => controller.abort();
  jobs.set(key, job);
  const onProgress = (p) => { job.progress = p; job.emit('progress', p); };
  job.promise = Promise.resolve()
    .then(() => run({ signal: controller.signal, onProgress }))
    .then(() => null, (err) => err)
    .then((error) => { jobs.delete(key); job.emit('done', { error }); return error; });
  return job;
}

export const isAbort = (err) => err?.name === 'AbortError';
