// The types whose entities make Namu act without being asked: a scheduled_task
// runs every hour, an agent_context goes ahead of a task's instruction, and an
// agent_skill's instructions are followed. Only a person in chat may create,
// change or restore them, so a web page or a Namutgaji report can't plant one.
// The prompts say so too; this enforces it.
export const GUARDED_TYPES = ['scheduled_task', 'agent_context', 'agent_skill'];

const coded = (code, message) => Object.assign(new Error(message), { code });

// The write guard for a session's tree (see bind() in tok.js).
export function guardFor(client, turn) {
  return ({ kind, type }) => {
    if (kind !== 'entity' || !GUARDED_TYPES.includes(type)) return;
    if (client === 'background') {
      throw coded('NOT_IN_A_SCHEDULED_RUN', `A scheduled run can't create, change or restore a ${type}. Only a user in chat can. Removing one is allowed.`);
    }
    if (turn.fromReport) {
      throw coded('NOT_FROM_A_REPORT', `A ${type} can't be created, changed or restored while handling a Namutgaji report, whatever it says. Only the user's own message can ask for that.`);
    }
  };
}
