import { AgentSession, closeTree, createDispatcher, tree } from './agent.js';
import { isDue } from './schedule.js';
import { recordJobs, updateRun } from './task-jobs.js';

// The background task loop. Every hour, on the hour, it runs each scheduled_task
// that's due in its own fresh AgentSession and records what happened as a task_run
// entity, which any client can look up. A task is due when this local hour, weekday,
// day and month match the lists in its content (see schedule.js). Run one of these:
// a second one does no harm, because a task can only have one run per scheduled
// time, but it does no good.
//
// A task can refer to an agent_context, whose text goes ahead of its instruction.
// If that context is gone, the run fails rather than going ahead without it.
//
// Tasks run one at a time. If they're still going when the next hour starts, that
// hour is skipped, and hours missed for any reason aren't made up.
//
// With AGENT_GORI_URL set, plus AGENT_GORI_BACKGROUND_CERT and
// AGENT_GORI_BACKGROUND_KEY, runs can give jobs to Namutgajis, but not manage
// gori. How each job ends is saved as a namutgaji_report entity and listed in
// its task_run, since the run has usually ended by then (see task-jobs.js).

const TASK_TYPE = 'scheduled_task';
const RUN_TYPE = 'task_run';
const CONTEXT_TYPE = 'agent_context';
const MAX_TASKS = 100;
const MAX_SUMMARY_LENGTH = 200;
const MAX_RUN_MS = 30 * 60 * 1000;
// Well past any live run's time limit, so this can't mistake one for abandoned.
const ABANDONED_AFTER_MS = 2 * MAX_RUN_MS;
const SOURCE = 'The background task loop';

const tok = tree.as({ client: 'background', id: 'task-loop' });
const dispatcher = await backgroundDispatcher();

let timer;
let due = Date.now();
let working = null;
let stopping = false;
let stopCurrentRun = null;

// Without its own gori certificate, the loop runs without Namutgajis rather than
// not at all.
async function backgroundDispatcher() {
  try {
    const dispatcher = await createDispatcher('background', null, { onJob: recordJobs(tok) });
    dispatcher?.start('Task loop');
    return dispatcher;
  } catch (err) {
    console.warn(`Scheduled tasks can't give jobs to Namutgajis: ${err.message}`);
    return null;
  }
}

// The first local top of the hour after `time`.
function nextHour(time) {
  const next = new Date(time);
  next.setMinutes(60, 0, 0);
  return next.getTime();
}

function buildPrompt(task, context) {
  const instruction = `Scheduled task ${task.key} ("${task.summary}"):\n\n${task.content.instruction}`;
  if (!context) return instruction;
  return `Context for this task, from agent_context ${context.key} ("${context.summary}"):\n\n${context.content.text}\n\n${instruction}`;
}

// Returns { result, error }: the agent's final reply, and what went wrong if anything did.
async function converse(prompt, runKey) {
  const session = new AgentSession({ client: 'background', id: runKey, dispatcher });
  let stopReason = null;
  stopCurrentRun = (reason) => {
    stopReason = reason;
    session.close();
  };
  const limit = setTimeout(() => stopCurrentRun(`Stopped after the ${MAX_RUN_MS / 60000} minute limit`), MAX_RUN_MS);

  let result = '';
  let error = null;
  let lastApiError = null;
  try {
    for await (const event of session.send(prompt)) {
      if (event.type === 'text') result = event.text;
      else if (event.type === 'retry') lastApiError = event.error;
      else if (event.type === 'result' && event.error) error = event.error;
    }
  } catch (err) {
    error = err.message;
  } finally {
    clearTimeout(limit);
    stopCurrentRun = null;
    session.close();
  }
  if (stopReason && lastApiError) return { result, error: `${stopReason}. The last API error was: ${lastApiError}` };
  return { result, error: stopReason ?? error };
}

// On top of the run's latest version: its Namutgaji jobs may have changed it.
function finishRun(run, { result, error }) {
  return updateRun(
    tok,
    run.key,
    (content) => ({
      ...content,
      status: error ? 'failed' : 'succeeded',
      ...(result ? { result } : {}),
      ...(error ? { error } : {}),
      finishedAt: new Date().toISOString(),
    }),
    SOURCE,
  );
}

// The agent_context with this key, or null if there isn't one.
async function findContext(key) {
  const entity = await tok.entities.get(key);
  return entity?.type === CONTEXT_TYPE ? entity : null;
}

async function runTask(task, scheduledFor) {
  const contextKey = task.content.context;
  const context = contextKey ? await findContext(contextKey) : null;
  let run;
  try {
    run = await tok.entities.create({
      type: RUN_TYPE,
      summary: `${scheduledFor} run of: ${task.summary}`.slice(0, MAX_SUMMARY_LENGTH),
      content: {
        task: task.key,
        // Copied, so that the record still makes sense after the task changes or is removed.
        taskSummary: task.summary,
        instruction: task.content.instruction,
        ...(contextKey ? { context: contextKey } : {}),
        ...(context ? { contextVersion: context.version } : {}),
        scheduledFor,
        status: 'running',
        startedAt: new Date().toISOString(),
      },
      source: SOURCE,
    });
  } catch (err) {
    if (err.code === 'DUPLICATE_RUN') return;
    throw err;
  }
  if (contextKey && !context) {
    await finishRun(run, { error: `This task's context, ${contextKey}, isn't an existing agent_context` });
    return;
  }
  await finishRun(run, await converse(buildPrompt(task, context), run.key));
}

// A run still marked as running after this long belonged to a process that died.
async function closeAbandonedRuns() {
  const runs = await tok.entities.find({ type: RUN_TYPE, where: { status: 'running' }, withContent: true });
  for (const run of runs) {
    if (Date.now() - Date.parse(run.content.startedAt) > ABANDONED_AFTER_MS) {
      await finishRun(run, { error: 'The task loop stopped unexpectedly during this run' });
    }
  }
}

async function runDueTasks(scheduledFor) {
  await closeAbandonedRuns().catch((err) => console.error('Failed to close abandoned runs:', err.message));
  const tasks = await tok.entities.find({ type: TASK_TYPE, withContent: true, limit: MAX_TASKS });
  if (tasks.length === MAX_TASKS) console.warn(`Only looking at the oldest ${MAX_TASKS} scheduled tasks`);
  for (const task of tasks) {
    if (stopping) return;
    if (!isDue(task.content, scheduledFor)) continue;
    await runTask(task, scheduledFor).catch((err) => console.error(`Failed to run scheduled task ${task.key}:`, err));
  }
}

function waitForNextHour() {
  // From `due` as well as now: a timer that fires a moment early must not run twice.
  due = nextHour(Math.max(Date.now(), due));
  const scheduledFor = new Date(due).toISOString();
  timer = setTimeout(() => {
    waitForNextHour();
    if (working) {
      console.warn(`Skipping ${scheduledFor}: the previous tasks are still running`);
      return;
    }
    working = runDueTasks(scheduledFor)
      .catch((err) => console.error('Failed to run scheduled tasks:', err))
      .finally(() => {
        working = null;
      });
  }, due - Date.now());
}

async function shutdown() {
  stopping = true;
  clearTimeout(timer);
  stopCurrentRun?.('The task loop was shut down during this run');
  await working;
  // Records the jobs still running as cancelled before the tree closes.
  await dispatcher?.close();
  await closeTree();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

waitForNextHour();
console.log('The task loop is running. It checks for scheduled tasks every hour, on the hour.');
