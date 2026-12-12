// Records the Namutgaji jobs that scheduled runs start. A run has usually ended
// before a job's result comes, so the dispatcher tells recordJobs() how each job
// starts and ends (its onJob hook), and this keeps it in the tree:
//   - the task_run gets an entry in namutgajiJobs when the job starts, which is
//     updated when it ends;
//   - when it ends, however it ends, a namutgaji_report entity holds the outcome.
// Reports are kept like task_runs: until someone removes them.

const RUN_TYPE = 'task_run';
const REPORT_TYPE = 'namutgaji_report';
const SOURCE = 'The background task loop, from a Namutgaji job';
const MAX_SUMMARY_LENGTH = 200;
const MAX_ATTEMPTS = 10;

// Changes a run's content with change(content) => content, starting again from
// the latest version if something else changed it first. The run and its jobs'
// endings can both write to it at once.
export async function updateRun(tok, key, change, source) {
  for (let attempt = 1; ; attempt++) {
    const run = await tok.entities.get(key);
    if (!run) throw Object.assign(new Error(`No task_run ${key}`), { code: 'NOT_FOUND' });
    try {
      return await tok.entities.update(key, { content: change(run.content), source }, { expectedVersion: run.version });
    } catch (err) {
      if (err.code !== 'VERSION_CONFLICT' || attempt >= MAX_ATTEMPTS) throw err;
    }
  }
}

function setJob(jobs = [], entry) {
  return [...jobs.filter((job) => job.job !== entry.job), entry];
}

// The dispatcher's onJob hook for the task loop. Sessions of scheduled runs are
// { client: 'background', id: <task_run key> }.
export function recordJobs(tok) {
  return async (session, event) => {
    if (session.client !== 'background') return;
    const runKey = session.id;
    if (event.type === 'started') {
      const { job, namutgaji, startedAt } = event;
      await updateRun(tok, runKey, (content) => ({ ...content, namutgajiJobs: setJob(content.namutgajiJobs, { job, namutgaji, status: 'running', startedAt }) }), SOURCE);
      return;
    }

    const { type, ...outcome } = event;
    const run = await tok.entities.get(runKey);
    const firstLine = outcome.instruction.split('\n', 1)[0];
    const report = await tok.entities.create({
      type: REPORT_TYPE,
      summary: `Namutgaji job ${outcome.job} for ${outcome.namutgaji}, ${outcome.status.replace('_', ' ')}: ${firstLine}`.slice(0, MAX_SUMMARY_LENGTH),
      content: { ...outcome, ...(run?.content.task ? { task: run.content.task } : {}), taskRun: runKey },
      source: SOURCE,
    });
    if (!run) return;
    const { job, namutgaji, status, startedAt, finishedAt } = outcome;
    await updateRun(
      tok,
      runKey,
      (content) => ({ ...content, namutgajiJobs: setJob(content.namutgajiJobs, { job, namutgaji, status, startedAt, finishedAt, report: report.key }) }),
      SOURCE,
    );
  };
}
