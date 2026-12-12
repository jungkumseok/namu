import { createHash, randomUUID } from 'node:crypto';
import { Ajv } from 'ajv';
import { MongoClient } from 'mongodb';
import { WEEKDAYS, canEverRun } from './schedule.js';

// Tree of Knowledge: a small ORM over MongoDB. Needs a replica set, because
// every write runs in a transaction (a single-node replica set is enough).
//
//   const tok = await TreeOfKnowledge({ uri });
//   await tok.types.define({ name: 'person', kind: 'entity', description: 'A human being' });
//   await tok.types.define({ name: 'topic', kind: 'entity', description: 'A subject of study' });
//   await tok.types.define({ name: 'knows', kind: 'relation', description: 'Has studied', from: ['person'], to: ['topic'] });
//
//   const session = tok.as({ client: 'telegram', id: '123' });
//   const ann = await session.entities.create({ type: 'person', summary: 'Ann, a programmer' });
//   const go = await session.entities.create({ type: 'topic', summary: 'The Go language', content: { body: '...' } });
//   await ann.relate('knows', go, { content: { level: 'expert' }, source: 'Ann said so in chat' });
//
//   await session.entities.search('programmer');   // [ann]
//   await ann.getRelated({ type: 'knows' });        // [{ relation, entity: go }]
//
// Entity    { type, key, hash, version, summary, content, parent, source, createdBy, updatedBy, createdAt, updatedAt }
// Relation  { type, key, hash, version, summary, content, from, to, source, createdBy, updatedBy, createdAt, updatedAt }
//
//   type       a name defined in tok.types. Can't change after creation.
//   key        a UUID generated on creation, unique across everything.
//   hash       SHA-256 checksum of the content.
//   version    starts at 1, and goes up by 1 on each actual change.
//   summary    a short description, returned by listings. Optional on relations.
//   content    any JSON, checked against the type's schema if it has one.
//              Listings leave it out unless called with `withContent: true`.
//   parent     the key of the parent entity, or null for a root.
//   from, to   the keys of the entities a relation connects. Can't change.
//   source     where the latest write's information came from, or null.
//   createdBy, updatedBy   the { client, id } from tok.as(), or null.
//
// Child entities are documents of their own, so relations can point at them and
// a large subtree can't hit MongoDB's 16MB document limit. They are nested on
// the way in (create with `children`) and on the way out (get with `depth`).
//
// Every overwritten or removed version is kept in a history collection, so
// nothing is lost: see restore() and tok.removals. History isn't pruned.
//
// agent_memory is a reserved entity type for what the agent knows about the tree
// itself. There's exactly one root agent_memory, created on first startup with
// the fixed key "root_memory" and returned by entities.getRootMemory(). Its
// contents can be edited like any entity, but it can't be removed or moved, and
// other agent_memory entities must have a parent.
//
// Every tree reserves agent_memory and agent_skill. Namu's also reserves
// TASK_TYPES (the default), and a Namutgaji's reserves JOB_TYPES instead.
//
// scheduled_task is a reserved entity type for jobs that task-loop.js runs. Its
// content is { instruction, hours, weekdays, monthDays, months, context }, where
// the optional lists say when it runs (see schedule.js), and context is the key of
// an agent_context, a reserved type whose { text } goes ahead of the instruction of
// every task that refers to it. Otherwise a task is an ordinary entity, and
// removing it stops it.
//
// agent_skill is a reserved entity type for skills the agent loads when it needs
// them, with content { name, description, instructions, files }. Names are unique
// and look like "write-report"; files maps a path to its text. Find one with
// entities.getSkill(name).
//
// task_run is the reserved type task-loop.js uses to
// record each run, and each task can have only one run per scheduled time.
// namutgaji_report records how a Namutgaji job a run started ended, since the
// run has usually ended by then (see task-jobs.js).
// job_run is the one a Namutgaji uses to record each job.
//
// Errors carry a `code`: NOT_FOUND, VERSION_CONFLICT, CYCLE, UNKNOWN_TYPE,
// INVALID_TYPE, INVALID_SCHEMA, INVALID_CONTENT, INVALID_RELATION, IN_USE,
// PROTECTED, DUPLICATE_RUN, DUPLICATE_SKILL or NO_REPLICA_SET.

const DEFAULT_LIMIT = 100;
const MAX_SUMMARY_LENGTH = 200;
const MAX_SCHEMA_LENGTH = 64 * 1024;
const TYPE_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
const MONGO_DUPLICATE_KEY = 11000;
const MEMORY_TYPE = 'agent_memory';
const ROOT_MEMORY_KEY = 'root_memory';
const TASK_TYPE = 'scheduled_task';
const TASK_RUN_TYPE = 'task_run';
const SKILL_TYPE = 'agent_skill';
const JOB_RUN_TYPE = 'job_run';
const NAMUTGAJI_REPORT_TYPE = 'namutgaji_report';
// Checked in code, because stored schemas can't use "pattern".
const SKILL_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// Every tree has these.
const CORE_TYPES = [
  {
    name: MEMORY_TYPE,
    description: 'What the agent knows about the Tree of Knowledge itself, such as its table of contents.',
    schema: null,
  },
  {
    name: SKILL_TYPE,
    description:
      'A skill the agent loads when it needs it. Its content is { name, description, instructions, files }, where name is unique and files maps a path to its text.',
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 64 },
        description: { type: 'string', minLength: 1, maxLength: 1024 },
        instructions: { type: 'string', minLength: 1 },
        files: { type: 'object', additionalProperties: { type: 'string' } },
      },
      required: ['name', 'description', 'instructions'],
    },
  },
];

// The task loop's types: the default for TreeOfKnowledge.
export const TASK_TYPES = [
  {
    name: TASK_TYPE,
    description:
      'A job that runs until it is removed. Its content is { instruction, hours, weekdays, monthDays, months, context }. It runs when the local time matches every list it has: hours (0-23), weekdays ("monday"...), monthDays (1-31) and months (1-12). A list left out matches anything, so with none it runs every hour. context is the key of an agent_context to use.',
    schema: {
      type: 'object',
      properties: {
        instruction: { type: 'string', minLength: 1 },
        hours: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 23 }, minItems: 1 },
        weekdays: { type: 'array', items: { enum: WEEKDAYS }, minItems: 1 },
        monthDays: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 31 }, minItems: 1 },
        months: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 12 }, minItems: 1 },
        context: { type: 'string', minLength: 1 },
      },
      required: ['instruction'],
    },
  },
  {
    name: 'agent_context',
    description: 'Guidelines shared by scheduled tasks, included ahead of the instruction of each task that refers to it. Its content is { text }.',
    schema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1 } },
      required: ['text'],
    },
  },
  {
    name: TASK_RUN_TYPE,
    description: 'What happened when a scheduled_task ran: its status and result. One is recorded for every run.',
    schema: {
      type: 'object',
      properties: {
        task: { type: 'string', minLength: 1 },
        taskSummary: { type: 'string' },
        instruction: { type: 'string' },
        context: { type: 'string' },
        contextVersion: { type: 'integer' },
        scheduledFor: { type: 'string', minLength: 1 },
        status: { enum: ['running', 'succeeded', 'failed'] },
        result: { type: 'string' },
        error: { type: 'string' },
        startedAt: { type: 'string' },
        finishedAt: { type: 'string' },
        // The Namutgaji jobs this run started: { job, namutgaji, status, startedAt, finishedAt, report }.
        namutgajiJobs: { type: 'array', items: { type: 'object' } },
      },
      required: ['task', 'scheduledFor', 'status'],
    },
  },
  {
    name: NAMUTGAJI_REPORT_TYPE,
    description:
      'How a Namutgaji job that a scheduled run started ended. Its content is { job, namutgaji, instruction, status, result, error, data, remoteJob, startedAt, finishedAt, task, taskRun }.',
    schema: {
      type: 'object',
      properties: {
        job: { type: 'string', minLength: 1 },
        namutgaji: { type: 'string', minLength: 1 },
        instruction: { type: 'string' },
        status: { enum: ['succeeded', 'failed', 'timed_out', 'cancelled'] },
        result: { type: 'string' },
        error: { type: 'string' },
        data: { type: 'array' },
        remoteJob: { type: 'string' },
        startedAt: { type: 'string' },
        finishedAt: { type: 'string' },
        task: { type: 'string' },
        taskRun: { type: 'string', minLength: 1 },
      },
      required: ['job', 'namutgaji', 'status', 'startedAt', 'finishedAt', 'taskRun'],
    },
  },
];

// A Namutgaji's types: one job_run for each job it's given (see namutgaji.js).
export const JOB_TYPES = [
  {
    name: JOB_RUN_TYPE,
    description: 'A job another agent gave this Namutgaji: who sent it, its instruction, and how it went. One is recorded for every job.',
    schema: {
      type: 'object',
      properties: {
        caller: { type: 'string', minLength: 1 },
        instruction: { type: 'string' },
        status: { enum: ['running', 'succeeded', 'failed'] },
        result: { type: 'string' },
        error: { type: 'string' },
        startedAt: { type: 'string' },
        finishedAt: { type: 'string' },
      },
      required: ['caller', 'status'],
    },
  },
];

// Search looks at the summary and at searchText, which holds just the strings
// in the content. A text index over everything would also match metadata such
// as type names. MongoDB can't limit a wildcard text index to one field.
const TEXT_INDEX_SPEC = { summary: 'text', searchText: 'text' };
const TEXT_INDEX_OPTIONS = {
  name: 'search',
  weights: { summary: 10, searchText: 1 },
  default_language: 'english',
  // By default, a "language" field naming an unsupported language fails the write.
  language_override: '__language_override_unused__',
};

const TRANSACTION_OPTIONS = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

// Schemas can be written by the agent, so they mustn't be able to hang the
// process. A regex can take exponential time, and uniqueItems quadratic time.
const UNSAFE_SCHEMA_KEYWORDS = ['pattern', 'patternProperties', 'uniqueItems'];
const schemaChecker = new Ajv({ strict: false, logger: false });

function tokError(code, message) {
  return Object.assign(new Error(message), { code });
}

// A second agent_skill with the same name breaks the one_skill_per_name index.
function duplicateSkillError(err) {
  if (err.code !== MONGO_DUPLICATE_KEY || !err.keyPattern?.['content.name']) return err;
  return tokError('DUPLICATE_SKILL', `There's already a skill named ${stableStringify(err.keyValue?.['content.name'])}`);
}

function stableStringify(value) {
  return JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}

function hashContent(content) {
  return createHash('sha256').update(stableStringify(content)).digest('hex');
}

function collectStrings(value, strings = []) {
  if (typeof value === 'string') strings.push(value);
  else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, strings);
  }
  return strings;
}

function assertName(name, value) {
  if (typeof value !== 'string' || !value) {
    throw new TypeError(`${name} must be a non-empty string, got ${stableStringify(value)}`);
  }
}

function assertSummary(summary) {
  assertName('summary', summary);
  if (summary.length > MAX_SUMMARY_LENGTH) {
    throw new TypeError(`summary must be at most ${MAX_SUMMARY_LENGTH} characters, got ${summary.length}`);
  }
}

function assertSource(source) {
  if (source !== undefined && source !== null) assertName('source', source);
}

function assertExpectedVersion(doc, expectedVersion) {
  if (expectedVersion !== undefined && doc.version !== expectedVersion) {
    throw tokError('VERSION_CONFLICT', `${doc.key} is at version ${doc.version}, expected ${expectedVersion}`);
  }
}

// Accepts a key, or anything with a key such as an Entity.
function toKey(value) {
  const key = typeof value === 'string' ? value : value?.key;
  assertName('key', key);
  return key;
}

// Always { client, id } in that order: MongoDB's subdocument equality depends
// on field order.
function toActor(actor) {
  assertName('client', actor?.client);
  assertName('id', actor?.id);
  return { client: actor.client, id: actor.id };
}

// $eq keeps caller-supplied values from being read as query operators.
function buildFilter({ type, where = {}, createdBy, updatedBy }) {
  const filter = {};
  if (type !== undefined) {
    assertName('type', type);
    filter.type = type;
  }
  if (createdBy !== undefined) filter.createdBy = toActor(createdBy);
  if (updatedBy !== undefined) filter.updatedBy = toActor(updatedBy);
  for (const [path, value] of Object.entries(where)) {
    filter[`content.${path}`] = { $eq: value };
  }
  return filter;
}

const projection = (withContent) => (withContent ? { searchText: 0 } : { content: 0, searchText: 0 });

// Runs `work` in a transaction. MongoDB runs it again if it conflicts with
// another transaction, so `work` must have no effects outside the transaction.
function inTransaction(store, work) {
  return store.client.withSession((session) => session.withTransaction(work, TRANSACTION_OPTIONS));
}

// Returns the entity, or null, while writing to it. Transactions only conflict
// when they write the same document, so a transaction that relies on an entity
// must write to it. Otherwise it could add a child or relation to an entity
// that's being removed, or two moves could together form a cycle.
function lockEntity(store, key, session) {
  return store.entities.findOneAndUpdate(
    { key },
    { $inc: { lock: 1 } },
    { session, projection: { type: 1, parent: 1 } },
  );
}

// Saves past versions of documents. With `removal`, marks them as removed.
async function archive(store, collection, docs, session, removal) {
  if (docs.length === 0) return;
  const archivedAt = new Date();
  await store.history.insertMany(
    docs.map((doc) => ({
      key: doc.key,
      version: doc.version,
      collection,
      doc,
      archivedAt,
      ...(removal ? { removal } : {}),
    })),
    { session },
  );
}

class Record {
  constructor(doc) {
    this.type = doc.type;
    this.key = doc.key;
    this.hash = doc.hash;
    this.version = doc.version;
    this.summary = doc.summary;
    this.content = doc.content;
    this.source = doc.source;
    this.createdBy = doc.createdBy;
    this.updatedBy = doc.updatedBy;
    this.createdAt = doc.createdAt;
    this.updatedAt = doc.updatedAt;
  }
}

// A snapshot of a stored entity. Writes return a new snapshot, and fail with
// VERSION_CONFLICT if the stored entity has moved on from this one.
class Entity extends Record {
  #tok;

  constructor(tok, doc) {
    super(doc);
    this.#tok = tok;
    this.parent = doc.parent;
    // this.children is only set when children were loaded or written with it.
  }

  // Takes { summary, content, source }. Fields left out keep their values,
  // except source, which describes this write only.
  update({ summary, content, source } = {}) {
    return this.#tok.entities.update(this.key, { summary, content, source }, { expectedVersion: this.version });
  }

  // Moves this entity and its subtree under another entity, or to the root with null.
  moveTo(parent, { source } = {}) {
    return this.#tok.entities.update(this.key, { parent, source }, { expectedVersion: this.version });
  }

  // Makes a past version the content of a new version.
  restore(version) {
    return this.#tok.entities.restore(this.key, version, { expectedVersion: this.version });
  }

  addChild(child) {
    return this.#tok.entities.create({ ...child, parent: this.key });
  }

  relate(type, to, details = {}) {
    return this.#tok.relations.create({ ...details, type, from: this.key, to });
  }

  remove() {
    return this.#tok.entities.remove(this.key, { expectedVersion: this.version });
  }

  // Past versions, newest first.
  getHistory(options) {
    return this.#tok.entities.getHistory(this.key, options);
  }

  // The full entity, for a snapshot that came from a listing.
  load() {
    return this.#tok.entities.get(this.key);
  }

  getParent({ withContent = true } = {}) {
    return this.parent ? this.#tok.entities.get(this.parent, { withContent }) : null;
  }

  // Nearest first.
  async getAncestors({ withContent = false } = {}) {
    const ancestors = [];
    let next = await this.getParent({ withContent });
    while (next && !ancestors.some((ancestor) => ancestor.key === next.key)) {
      ancestors.push(next);
      next = await next.getParent({ withContent });
    }
    return ancestors;
  }

  // With depth > 1, each child comes back with its own `children` loaded.
  // `limit` applies per entity, not to the whole subtree.
  async getChildren({ type, depth = 1, limit, skip, withContent } = {}) {
    const children = await this.#tok.entities.find({ type, parent: this.key, limit, skip, withContent });
    if (depth > 1) {
      for (const child of children) {
        child.children = await child.getChildren({ depth: depth - 1, limit, withContent });
      }
    }
    return children;
  }

  // direction: 'out' (from this entity), 'in' (to this entity), or 'both'.
  async getRelations({ type, direction = 'both', limit, skip, withContent } = {}) {
    const end = { out: { from: this.key }, in: { to: this.key }, both: { touching: this.key } }[direction];
    if (!end) throw new TypeError(`Unknown direction: ${direction}`);
    return this.#tok.relations.find({ type, ...end, limit, skip, withContent });
  }

  // Follows relations, returning [{ relation, entity }] for the entity at the other end.
  async getRelated(options = {}) {
    const relations = await this.getRelations(options);
    const otherEnd = (relation) => (relation.from === this.key ? relation.to : relation.from);
    const entities = await this.#tok.entities.getMany(relations.map(otherEnd), { withContent: options.withContent });
    return relations.map((relation) => ({
      relation,
      entity: entities.find((entity) => entity.key === otherEnd(relation)) ?? null,
    }));
  }
}

class Relation extends Record {
  #tok;

  constructor(tok, doc) {
    super(doc);
    this.#tok = tok;
    this.from = doc.from;
    this.to = doc.to;
  }

  // Takes { summary, content, source }. Fields left out keep their values,
  // except source, which describes this write only.
  update(changes = {}) {
    return this.#tok.relations.update(this.key, changes, { expectedVersion: this.version });
  }

  // Makes a past version the content of a new version.
  restore(version) {
    return this.#tok.relations.restore(this.key, version, { expectedVersion: this.version });
  }

  remove() {
    return this.#tok.relations.remove(this.key, { expectedVersion: this.version });
  }

  // Past versions, newest first.
  getHistory(options) {
    return this.#tok.relations.getHistory(this.key, options);
  }

  // The full relation, for a snapshot that came from a listing.
  load() {
    return this.#tok.relations.get(this.key);
  }

  getFrom({ withContent = true } = {}) {
    return this.#tok.entities.get(this.from, { withContent });
  }

  getTo({ withContent = true } = {}) {
    return this.#tok.entities.get(this.to, { withContent });
  }
}

// What Entities and Relations have in common.
class Records {
  constructor(tok, store, actor, kind, collectionName) {
    this._tok = tok;
    this._guard = tok.guard;
    this._store = store;
    this._actor = actor;
    this._kind = kind;
    this._collectionName = collectionName;
    this._collection = store[collectionName];
  }

  // Returns the record, or null.
  async get(key, { withContent = true } = {}) {
    const doc = await this._collection.findOne({ key: toKey(key) }, { projection: projection(withContent) });
    return doc ? this._wrap(doc) : null;
  }

  // Finds words in the summary and the strings of the content, best matches
  // first. Words match whole, ignoring English word endings: "run" finds
  // "running", but "tree" doesn't find "treetop". Also takes { type }.
  async search(text, { type, limit = DEFAULT_LIMIT, skip = 0, withContent = false } = {}) {
    assertName('text', text);
    const docs = await this._collection
      .find({ ...buildFilter({ type }), $text: { $search: text } }, { projection: projection(withContent) })
      .sort({ score: { $meta: 'textScore' } })
      .skip(skip)
      .limit(limit)
      .toArray();
    return docs.map((doc) => this._wrap(doc));
  }

  // Past versions, newest first, including those of removed records. The
  // current version isn't among them: use get().
  async getHistory(key, { limit = DEFAULT_LIMIT, skip = 0 } = {}) {
    const entries = await this._store.history
      .find({ key: toKey(key), collection: this._collectionName })
      .sort({ version: -1 })
      .skip(skip)
      .limit(limit)
      .toArray();
    return entries.map((entry) => this._wrap(entry.doc));
  }

  // Makes a past version the content of a new version, so the history only
  // ever grows. Skips schema checks: a type's schema may have changed since,
  // and recovery shouldn't depend on that. For removed records, see tok.removals.
  async restore(key, version, { expectedVersion } = {}) {
    const recordKey = toKey(key);
    const doc = await inTransaction(this._store, async (session) => {
      const entry = await this._store.history.findOne(
        { key: recordKey, version, collection: this._collectionName, removal: { $exists: false } },
        { session },
      );
      if (!entry) {
        const current = await this._collection.findOne({ key: recordKey }, { session });
        if (current?.version === version) return current;
        throw tokError('NOT_FOUND', `No version ${version} of ${recordKey} to restore`);
      }
      const { summary, content, parent } = entry.doc;
      const links = this._kind === 'entity' ? { parent } : {};
      if (links.parent) await this._tok.entities.assertValidParent(recordKey, links.parent, session);
      return this._updateIn(
        session,
        recordKey,
        { summary, content, links, source: `Restored from version ${version}` },
        { expectedVersion, validate: false },
      );
    });
    return this._wrap(doc);
  }

  // Sorted oldest first, unless `newestFirst` is set. Use limit and skip to page
  // through the results.
  async _list(filter, { limit = DEFAULT_LIMIT, skip = 0, withContent = false, newestFirst = false }) {
    const docs = await this._collection
      .find(filter, { projection: projection(withContent) })
      .sort({ _id: newestFirst ? -1 : 1 })
      .skip(skip)
      .limit(limit)
      .toArray();
    return docs.map((doc) => this._wrap(doc));
  }

  _newDoc({ key = randomUUID(), type, summary, content, source, links }) {
    const now = new Date();
    return {
      type,
      key,
      hash: hashContent(content),
      version: 1,
      summary,
      content,
      searchText: collectStrings(content).join(' '),
      ...links,
      source: source ?? null,
      createdBy: this._actor,
      updatedBy: this._actor,
      createdAt: now,
      updatedAt: now,
    };
  }

  // `summary`, `content` and `links` left undefined keep their current values.
  // `expectedVersion` makes the write fail if the record has changed since it
  // was read.
  async _updateIn(session, key, { summary, content, source, links = {} }, { expectedVersion, validate = true } = {}) {
    assertSource(source);
    const current = await this._collection.findOne({ key }, { session });
    if (!current) throw tokError('NOT_FOUND', `No ${this._kind} ${key}`);
    this._guard?.({ kind: this._kind, type: current.type, action: 'change' });
    assertExpectedVersion(current, expectedVersion);
    if (content !== undefined && validate) {
      await this._tok.types.assertValidContent(this._kind, current.type, content);
    }

    const nextSummary = summary !== undefined ? summary : current.summary;
    const nextContent = content !== undefined ? content : current.content;
    const hash = hashContent(nextContent);
    const linksChanged = Object.entries(links).some(([field, value]) => current[field] !== value);
    if (current.hash === hash && current.summary === nextSummary && !linksChanged) return current;

    await archive(this._store, this._collectionName, [current], session);
    return this._collection.findOneAndUpdate(
      { key },
      {
        $set: {
          hash,
          summary: nextSummary,
          content: nextContent,
          searchText: collectStrings(nextContent).join(' '),
          ...links,
          source: source ?? null,
          updatedBy: this._actor,
          updatedAt: new Date(),
        },
        $inc: { version: 1 },
      },
      { session, returnDocument: 'after' },
    );
  }
}

class Entities extends Records {
  constructor(tok, store, actor) {
    super(tok, store, actor, 'entity', 'entities');
  }

  _wrap(doc) {
    return new Entity(this._tok, doc);
  }

  // Takes { type, summary, content, parent, source, children }. `summary` is
  // required, and `children` are created the same way under the new entity.
  // Either the whole tree is created or none of it is.
  async create({ parent = null, ...spec }) {
    const parentKey = parent === null ? null : toKey(parent);
    if (spec.type === MEMORY_TYPE && parentKey === null) {
      throw tokError('PROTECTED', `There is only one root ${MEMORY_TYPE}: give this one a parent`);
    }
    return inTransaction(this._store, async (session) => {
      if (parentKey && !(await lockEntity(this._store, parentKey, session))) {
        throw tokError('NOT_FOUND', `No entity ${parentKey}`);
      }
      return this.#insertTree(spec, parentKey, session);
    }).catch((err) => {
      if (err.code === MONGO_DUPLICATE_KEY && spec.type === TASK_RUN_TYPE) {
        throw tokError('DUPLICATE_RUN', `This task already has a run for ${spec.content?.scheduledFor}`);
      }
      throw duplicateSkillError(err);
    });
  }

  // Takes { summary, content, parent, source }. Fields left out keep their
  // values, except source, which describes this write only. Content is
  // replaced, not merged.
  async update(key, { summary, content, parent, source }, { expectedVersion } = {}) {
    const entityKey = toKey(key);
    if (summary !== undefined) assertSummary(summary);
    const links = {};
    if (parent !== undefined) links.parent = parent === null ? null : toKey(parent);

    const doc = await inTransaction(this._store, async (session) => {
      if (parent !== undefined) await this.#assertMemoryKeepsPlace(entityKey, links.parent, session);
      if (links.parent) await this.assertValidParent(entityKey, links.parent, session);
      return this._updateIn(session, entityKey, { summary, content, source, links }, { expectedVersion });
    }).catch((err) => {
      throw duplicateSkillError(err);
    });
    return this._wrap(doc);
  }

  // Returns the agent_skill with this name, or null.
  async getSkill(name) {
    const [skill] = await this.find({ type: SKILL_TYPE, where: { name }, limit: 1, withContent: true });
    return skill ?? null;
  }

  // Returns the single root agent_memory.
  async getRootMemory() {
    const root = await this.get(ROOT_MEMORY_KEY);
    if (!root) throw tokError('NOT_FOUND', `No root ${MEMORY_TYPE}`);
    return root;
  }

  // Returns the entity, or null. With depth > 0, nested children are loaded
  // too, without their content unless `withChildContent` is set.
  async get(key, { depth = 0, withContent = true, withChildContent = false } = {}) {
    const entity = await super.get(key, { withContent });
    if (entity && depth > 0) {
      entity.children = await entity.getChildren({ depth, withContent: withChildContent });
    }
    return entity;
  }

  async getMany(keys, { withContent = false } = {}) {
    if (keys.length === 0) return [];
    const docs = await this._collection
      .find({ key: { $in: keys.map(toKey) } }, { projection: projection(withContent) })
      .toArray();
    return docs.map((doc) => this._wrap(doc));
  }

  // All filters are optional:
  //   type
  //   parent                 a key for its children, or null for roots
  //   where                  exact content matches by path, e.g. { 'address.city': 'Seoul' }
  //   createdBy, updatedBy   a { client, id }
  // Content is left out unless `withContent` is set.
  async find({ type, parent, where, createdBy, updatedBy, limit, skip, withContent, newestFirst } = {}) {
    const filter = buildFilter({ type, where, createdBy, updatedBy });
    if (parent !== undefined) filter.parent = parent === null ? null : toKey(parent);
    return this._list(filter, { limit, skip, withContent, newestFirst });
  }

  // Removes the entity, its whole subtree, and every relation touching any of
  // them. Returns { removalId, entities, relations }; pass the removalId to
  // tok.removals.restore() to undo it.
  async remove(key, { expectedVersion } = {}) {
    const entityKey = toKey(key);
    return inTransaction(this._store, async (session) => {
      const root = await this._collection.findOne({ key: entityKey }, { session });
      if (!root) throw tokError('NOT_FOUND', `No entity ${entityKey}`);
      if (root.key === ROOT_MEMORY_KEY) {
        throw tokError('PROTECTED', `The root ${MEMORY_TYPE} can't be removed`);
      }
      assertExpectedVersion(root, expectedVersion);

      const docs = [root];
      const keys = [root.key];
      for (let level = [root.key]; level.length > 0; ) {
        const children = await this._collection
          .find({ parent: { $in: level }, key: { $nin: keys } }, { session })
          .toArray();
        docs.push(...children);
        level = children.map((child) => child.key);
        keys.push(...level);
      }
      const relations = await this._store.relations
        .find({ $or: [{ from: { $in: keys } }, { to: { $in: keys } }] }, { session })
        .toArray();

      const removal = {
        id: randomUUID(),
        root: root.key,
        summary: root.summary,
        at: new Date(),
        by: this._actor,
      };
      await archive(this._store, 'entities', docs, session, removal);
      await archive(this._store, 'relations', relations, session, removal);

      await this._store.relations.deleteMany({ key: { $in: relations.map(({ key: k }) => k) } }, { session });
      await this._collection.deleteMany({ key: { $in: keys } }, { session });
      return { removalId: removal.id, entities: docs.length, relations: relations.length };
    });
  }

  // Checks that `key` can go under `parent`. Locks the parent's whole chain,
  // because two moves that would form a cycle always share an entity there.
  // Records.restore() uses this too, to check a parent from a past version.
  async assertValidParent(key, parent, session) {
    const seen = [];
    for (let next = parent; next; ) {
      if (next === key) {
        throw tokError('CYCLE', `${key} can't be placed under ${parent}: it would contain itself`);
      }
      const doc = await lockEntity(this._store, next, session);
      if (!doc) throw tokError('NOT_FOUND', `No entity ${next}`);
      seen.push(next);
      next = doc.parent && !seen.includes(doc.parent) ? doc.parent : null;
    }
  }

  async #assertMemoryKeepsPlace(key, parent, session) {
    const doc = await this._collection.findOne({ key }, { session, projection: { type: 1, parent: 1 } });
    if (doc?.type !== MEMORY_TYPE || (doc.parent === null) === (parent === null)) return;
    throw tokError(
      'PROTECTED',
      doc.parent === null
        ? `The root ${MEMORY_TYPE} can't be moved`
        : `There is only one root ${MEMORY_TYPE}: this one needs a parent`,
    );
  }

  async #insertTree({ type, summary, content = {}, source, children = [] }, parentKey, session) {
    this._guard?.({ kind: 'entity', type, action: 'create' });
    assertSummary(summary);
    assertSource(source);
    await this._tok.types.assertValidContent('entity', type, content);

    const doc = this._newDoc({ type, summary, content, source, links: { parent: parentKey } });
    await this._collection.insertOne(doc, { session });
    const entity = this._wrap(doc);

    if (children.length > 0) {
      entity.children = [];
      for (const child of children) {
        entity.children.push(await this.#insertTree(child, doc.key, session));
      }
    }
    return entity;
  }
}

class Relations extends Records {
  constructor(tok, store, actor) {
    super(tok, store, actor, 'relation', 'relations');
  }

  _wrap(doc) {
    return new Relation(this._tok, doc);
  }

  // Takes { type, from, to, summary, content, source }, and fails if either end
  // doesn't exist. There's one relation of a type between two entities in a
  // direction: if it already exists, this updates it instead. With
  // { expectedVersion: 0 }, it fails with VERSION_CONFLICT instead.
  async create({ type, from, to, summary, content, source }, { expectedVersion } = {}) {
    const fromKey = toKey(from);
    const toEntityKey = toKey(to);
    if (summary !== undefined && summary !== null) assertSummary(summary);
    assertSource(source);

    const doc = await inTransaction(this._store, async (session) => {
      const typeDoc = await this._tok.types.assertKnown('relation', type);
      await this.#assertEnds(typeDoc, fromKey, toEntityKey, session);

      const existing = await this._collection.findOne({ from: fromKey, type, to: toEntityKey }, { session });
      if (existing) {
        assertExpectedVersion(existing, expectedVersion);
        return this._updateIn(session, existing.key, { summary, content, source });
      }

      await this._tok.types.assertValidContent('relation', type, content ?? {});
      const newDoc = this._newDoc({
        type,
        summary: summary ?? null,
        content: content ?? {},
        source,
        links: { from: fromKey, to: toEntityKey },
      });
      await this._collection.insertOne(newDoc, { session });
      return newDoc;
    });
    return this._wrap(doc);
  }

  // Takes { summary, content, source }. Fields left out keep their values,
  // except source, which describes this write only. Content is replaced, not
  // merged. To change the ends, remove this relation and create another.
  async update(key, { summary, content, source }, { expectedVersion } = {}) {
    const relationKey = toKey(key);
    if (summary !== undefined && summary !== null) assertSummary(summary);
    const doc = await inTransaction(this._store, (session) =>
      this._updateIn(session, relationKey, { summary, content, source }, { expectedVersion }),
    );
    return this._wrap(doc);
  }

  // All filters are optional:
  //   type
  //   from, to               a key for that end
  //   touching               a key for either end
  //   where                  exact content matches by path, e.g. { level: 'expert' }
  //   createdBy, updatedBy   a { client, id }
  // Content is left out unless `withContent` is set.
  async find({ type, from, to, touching, where, createdBy, updatedBy, limit, skip, withContent } = {}) {
    const filter = buildFilter({ type, where, createdBy, updatedBy });
    if (from !== undefined) filter.from = toKey(from);
    if (to !== undefined) filter.to = toKey(to);
    if (touching !== undefined) {
      const key = toKey(touching);
      filter.$or = [{ from: key }, { to: key }];
    }
    return this._list(filter, { limit, skip, withContent });
  }

  // Returns { removalId, entities: 0, relations: 1 }; pass the removalId to
  // tok.removals.restore() to undo it.
  async remove(key, { expectedVersion } = {}) {
    const relationKey = toKey(key);
    return inTransaction(this._store, async (session) => {
      const doc = await this._collection.findOne({ key: relationKey }, { session });
      if (!doc) throw tokError('NOT_FOUND', `No relation ${relationKey}`);
      assertExpectedVersion(doc, expectedVersion);

      const removal = {
        id: randomUUID(),
        root: doc.key,
        summary: doc.summary ?? doc.type,
        at: new Date(),
        by: this._actor,
      };
      await archive(this._store, 'relations', [doc], session, removal);
      await this._collection.deleteOne({ key: relationKey }, { session });
      return { removalId: removal.id, entities: 0, relations: 1 };
    });
  }

  async #assertEnds(typeDoc, fromKey, toEntityKey, session) {
    const ends = [
      { key: fromKey, allowed: typeDoc.from, label: 'from' },
      { key: toEntityKey, allowed: typeDoc.to, label: 'to' },
    ];
    for (const { key, allowed, label } of ends) {
      const entity = await lockEntity(this._store, key, session);
      if (!entity) throw tokError('NOT_FOUND', `No entity ${key}`);
      if (allowed && !allowed.includes(entity.type)) {
        throw tokError(
          'INVALID_RELATION',
          `"${typeDoc.name}" can't go ${label} a "${entity.type}". Allowed: ${allowed.join(', ')}`,
        );
      }
    }
  }
}

// The registry of entity and relation types. Records can only use defined
// types, which stops synonyms like "person" and "Person" from splitting the
// graph, and lets the agent see what the tree holds with list().
class Types {
  #tok;
  #store;
  #actor;

  constructor(tok, store, actor) {
    this.#tok = tok;
    this.#store = store;
    this.#actor = actor;
  }

  // Creates a type, or replaces its definition. `name` is lower snake_case, and
  // a type's kind can't change. Optional:
  //   schema     a JSON Schema for content, without pattern, patternProperties,
  //              uniqueItems or $async. A changed schema applies to later
  //              writes, and existing records aren't rechecked.
  //   from, to   for relations, the entity types allowed at each end.
  async define({ name, kind, description, schema, from, to }) {
    if (typeof name !== 'string' || !TYPE_NAME_PATTERN.test(name)) {
      throw tokError('INVALID_TYPE', `Type name must be lower snake_case, got ${stableStringify(name)}`);
    }
    if (kind !== 'entity' && kind !== 'relation') {
      throw tokError('INVALID_TYPE', `Type kind must be "entity" or "relation", got ${stableStringify(kind)}`);
    }
    if (this.#store.reservedTypes.some((reserved) => reserved.name === name)) {
      throw tokError('INVALID_TYPE', `"${name}" is reserved and can't be redefined`);
    }
    assertName('description', description);
    if (kind === 'entity' && (from || to)) {
      throw tokError('INVALID_TYPE', 'Only relation types can have "from" and "to"');
    }
    if (schema !== undefined) this.#compile(schema);
    for (const allowed of [from, to]) {
      for (const entityType of allowed ?? []) await this.assertKnown('entity', entityType);
    }

    const existing = await this.#store.types.findOne({ name });
    if (existing && existing.kind !== kind) {
      throw tokError('INVALID_TYPE', `"${name}" is already a type of ${existing.kind}`);
    }
    const now = new Date();
    return this.#toPlain(
      await this.#store.types.findOneAndUpdate(
        { name },
        {
          $set: {
            kind,
            description,
            schema: schema ?? null,
            from: from ?? null,
            to: to ?? null,
            updatedBy: this.#actor,
            updatedAt: now,
          },
          $setOnInsert: { createdBy: this.#actor, createdAt: now },
          $inc: { version: 1 },
        },
        { upsert: true, returnDocument: 'after' },
      ),
    );
  }

  // Returns the type, or null.
  async get(name) {
    assertName('name', name);
    const doc = await this.#store.types.findOne({ name });
    return doc && this.#toPlain(doc);
  }

  // Every type, with `count`: how many records of that type exist.
  async list({ kind } = {}) {
    const filter = kind === undefined ? {} : { kind: { $eq: kind } };
    const docs = await this.#store.types.find(filter).sort({ name: 1 }).toArray();
    return Promise.all(
      docs.map(async (doc) => ({
        ...this.#toPlain(doc),
        count: await this.#collectionFor(doc.kind).countDocuments({ type: doc.name }),
      })),
    );
  }

  // Fails if any record uses the type, or a relation type allows it at an end.
  async remove(name) {
    assertName('name', name);
    const doc = await this.#store.types.findOne({ name });
    if (!doc) throw tokError('NOT_FOUND', `No type ${name}`);
    const count = await this.#collectionFor(doc.kind).countDocuments({ type: name });
    if (count > 0) throw tokError('IN_USE', `Type "${name}" is used by ${count} ${doc.kind} records`);
    const referencedBy = await this.#store.types.findOne({ $or: [{ from: name }, { to: name }] });
    if (referencedBy) throw tokError('IN_USE', `Type "${name}" is an allowed end of "${referencedBy.name}"`);
    await this.#store.types.deleteOne({ name });
  }

  async assertKnown(kind, type) {
    assertName('type', type);
    const doc = await this.#store.types.findOne({ name: type, kind });
    if (doc) return doc;
    const known = await this.#store.types.find({ kind }).sort({ name: 1 }).toArray();
    const names = known.map((knownType) => knownType.name).join(', ') || 'none yet';
    throw tokError('UNKNOWN_TYPE', `No ${kind} type "${type}". Defined: ${names}`);
  }

  async assertValidContent(kind, type, content) {
    const doc = await this.assertKnown(kind, type);
    if (!doc.schema) return;
    const cacheKey = `${doc.name}@${doc.version}`;
    let validate = this.#store.validators.get(cacheKey);
    if (!validate) {
      validate = this.#compile(doc.schema);
      this.#store.validators.set(cacheKey, validate);
    }
    // Validate what the hash covers: JSON, with dates as strings.
    if (!validate(JSON.parse(stableStringify(content)))) {
      const [problem] = validate.errors;
      throw tokError(
        'INVALID_CONTENT',
        `Content doesn't match type "${type}": ${problem.instancePath || 'content'} ${problem.message}`,
      );
    }
    if (doc.name === SKILL_TYPE && !SKILL_NAME_PATTERN.test(content.name)) {
      throw tokError(
        'INVALID_CONTENT',
        `A skill name uses lowercase letters, digits and single hyphens, like "write-report", got ${stableStringify(content.name)}`,
      );
    }
    if (doc.name === TASK_TYPE && !canEverRun(content)) {
      throw tokError('INVALID_CONTENT', 'This task would never run: none of its months has any of its monthDays');
    }
  }

  // A new Ajv each time, because it rejects a second schema with the same $id.
  // meta: false because the standard meta-schema uses the keywords blocked here,
  // so schemaChecker does that check first.
  #compile(schema) {
    try {
      const { length } = stableStringify(schema);
      if (length > MAX_SCHEMA_LENGTH) throw new Error(`it is ${length} characters, over ${MAX_SCHEMA_LENGTH}`);
      if (!schemaChecker.validateSchema(schema)) throw new Error(schemaChecker.errorsText(schemaChecker.errors));
      if (schema?.$async) throw new Error('"$async" is not allowed');

      const ajv = new Ajv({ strict: false, logger: false, meta: false, validateSchema: false });
      for (const keyword of UNSAFE_SCHEMA_KEYWORDS) {
        ajv.removeKeyword(keyword);
        ajv.addKeyword({
          keyword,
          compile() {
            throw new Error(`"${keyword}" is not allowed`);
          },
        });
      }
      return ajv.compile(schema);
    } catch (err) {
      throw tokError('INVALID_SCHEMA', `Invalid JSON Schema: ${err.message}`);
    }
  }

  #collectionFor(kind) {
    return kind === 'entity' ? this.#store.entities : this.#store.relations;
  }

  #toPlain({ _id, ...doc }) {
    return doc;
  }
}

// Undoing removals.
class Removals {
  #store;
  #guard;

  constructor(store, guard) {
    this.#store = store;
    this.#guard = guard;
  }

  // Removals that can still be restored, newest first, as
  // { id, root, summary, at, by, entities, relations }.
  async list({ limit = DEFAULT_LIMIT, skip = 0 } = {}) {
    return this.#store.history
      .aggregate([
        { $match: { 'removal.id': { $exists: true } } },
        {
          $group: {
            _id: '$removal.id',
            root: { $first: '$removal.root' },
            summary: { $first: '$removal.summary' },
            at: { $first: '$removal.at' },
            by: { $first: '$removal.by' },
            entities: { $sum: { $cond: [{ $eq: ['$collection', 'entities'] }, 1, 0] } },
            relations: { $sum: { $cond: [{ $eq: ['$collection', 'relations'] }, 1, 0] } },
          },
        },
        { $sort: { at: -1, _id: 1 } },
        { $skip: skip },
        { $limit: limit },
        { $project: { _id: 0, id: '$_id', root: 1, summary: 1, at: 1, by: 1, entities: 1, relations: 1 } },
      ])
      .toArray();
  }

  // Puts back what a removal took, at the versions it had. Fails without
  // changing anything if a removed type or an outside parent is now missing.
  // Relations that can't come back, because their other end is gone or an equal
  // relation has been created since, are returned in `skippedRelations` and
  // stay restorable.
  async restore(removalId) {
    assertName('removalId', removalId);
    return inTransaction(this.#store, async (session) => {
      const entries = await this.#store.history.find({ 'removal.id': removalId }, { session }).toArray();
      if (entries.length === 0) throw tokError('NOT_FOUND', `No removal ${removalId} to restore`);

      const entities = entries.filter((entry) => entry.collection === 'entities');
      const relations = entries.filter((entry) => entry.collection === 'relations');

      for (const { doc, collection } of entries) {
        this.#guard?.({ kind: collection === 'entities' ? 'entity' : 'relation', type: doc.type, action: 'restore' });
        if (!(await this.#store.types.findOne({ name: doc.type }, { session }))) {
          throw tokError('UNKNOWN_TYPE', `Type "${doc.type}" no longer exists: define it again first`);
        }
      }

      const keys = new Set(entities.map(({ doc }) => doc.key));
      const restored = [];
      for (const entry of entities) {
        const { key, parent } = entry.doc;
        if (parent && !keys.has(parent) && !(await lockEntity(this.#store, parent, session))) {
          throw tokError('NOT_FOUND', `The parent ${parent} of ${key} no longer exists: restore it first`);
        }
        await this.#store.entities.insertOne(entry.doc, { session });
        restored.push(entry._id);
      }

      const skippedRelations = [];
      for (const entry of relations) {
        if (await this.#canRestoreRelation(entry.doc, session)) {
          await this.#store.relations.insertOne(entry.doc, { session });
          restored.push(entry._id);
        } else {
          skippedRelations.push(entry.doc.key);
        }
      }

      // These are current versions again, and the history only holds past ones.
      await this.#store.history.deleteMany({ _id: { $in: restored } }, { session });
      return { entities: entities.length, relations: relations.length - skippedRelations.length, skippedRelations };
    });
  }

  async #canRestoreRelation({ type, from, to }, session) {
    for (const end of [from, to]) {
      if (!(await lockEntity(this.#store, end, session))) return false;
    }
    return !(await this.#store.relations.findOne({ from, type, to }, { session, projection: { _id: 1 } }));
  }
}

// Creates the reserved types and the root memory if they don't exist yet, and
// brings existing reserved types up to date with the definitions above. If two
// processes start at once, the unique indexes let one of them win.
async function ensureReserved(store, entities) {
  const ignoreDuplicate = (err) => {
    if (err.code !== MONGO_DUPLICATE_KEY) throw err;
  };
  const now = new Date();
  for (const { name, description, schema } of store.reservedTypes) {
    await store.types
      .updateOne(
        { name },
        {
          $set: { description, schema },
          $setOnInsert: {
            kind: 'entity',
            from: null,
            to: null,
            version: 1,
            createdBy: null,
            updatedBy: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true },
      )
      .catch(ignoreDuplicate);
  }

  if (await store.entities.findOne({ key: ROOT_MEMORY_KEY }, { projection: { _id: 1 } })) return;
  const root = entities._newDoc({
    key: ROOT_MEMORY_KEY,
    type: MEMORY_TYPE,
    summary: 'Root agent memory: the table of contents of the Tree of Knowledge',
    content: { tableOfContents: [] },
    source: 'Created automatically on first startup',
    links: { parent: null },
  });
  await store.entities.insertOne(root).catch(ignoreDuplicate);
}

// guard({ kind, type, action }), if given, is asked before every write that
// creates, changes or brings back a record ('create', 'change', 'restore'), and
// throws to refuse it. Removing is never refused: it can be undone.
function bind(store, actor, guard) {
  const tok = {
    // A view of the tree whose writes are recorded as made by this
    // { client, id }, and any snapshots it returns do the same. With
    // { guard }, its writes are checked as above.
    as: (nextActor, { guard: nextGuard } = {}) => bind(store, toActor(nextActor), nextGuard),
    guard,
  };
  tok.types = new Types(tok, store, actor);
  tok.entities = new Entities(tok, store, actor);
  tok.relations = new Relations(tok, store, actor);
  tok.removals = new Removals(store, guard);
  return tok;
}

// Connects to MongoDB, makes sure the indexes exist, and returns
// { types, entities, relations, removals, as, close }. Call it once per process
// and share the result: it holds a connection pool. Give each session its own
// view with as(), which has everything but close().
//
// reservedTypes are the types this tree reserves besides agent_memory and
// agent_skill, as { name, description, schema } entity types: TASK_TYPES for
// Namu, JOB_TYPES for a Namutgaji, or your own.
export async function TreeOfKnowledge({ uri, dbName = 'namu', reservedTypes = TASK_TYPES }) {
  // ignoreUndefined: stored content must match what was hashed.
  const client = new MongoClient(uri, { ignoreUndefined: true });
  await client.connect();

  try {
    // Fail now rather than on the first write: a standalone server has no transactions.
    const hello = await client.db('admin').command({ hello: 1 });
    if (!hello.setName && hello.msg !== 'isdbgrid') {
      throw tokError(
        'NO_REPLICA_SET',
        'TreeOfKnowledge needs a MongoDB replica set for transactions, but this server is standalone. A single-node replica set is enough.',
      );
    }

    const db = client.db(dbName);
    const store = {
      client,
      types: db.collection('types'),
      entities: db.collection('entities'),
      relations: db.collection('relations'),
      history: db.collection('history'),
      validators: new Map(),
      reservedTypes: [...CORE_TYPES, ...reservedTypes],
    };

    await Promise.all([
      store.types.createIndex({ name: 1 }, { unique: true }),
      store.entities.createIndex({ key: 1 }, { unique: true }),
      store.entities.createIndex({ parent: 1, _id: 1 }),
      store.entities.createIndex(
        { type: 1 },
        { name: 'one_root_memory', unique: true, partialFilterExpression: { type: MEMORY_TYPE, parent: null } },
      ),
      store.entities.createIndex(
        { 'content.task': 1, 'content.scheduledFor': 1 },
        { name: 'one_run_per_schedule', unique: true, partialFilterExpression: { type: TASK_RUN_TYPE } },
      ),
      store.entities.createIndex(
        { 'content.name': 1 },
        { name: 'one_skill_per_name', unique: true, partialFilterExpression: { type: SKILL_TYPE } },
      ),
      store.relations.createIndex({ key: 1 }, { unique: true }),
      store.relations.createIndex({ from: 1, type: 1, to: 1 }, { unique: true }),
      store.relations.createIndex({ from: 1, _id: 1 }),
      store.relations.createIndex({ to: 1, _id: 1 }),
      ...[store.entities, store.relations].flatMap((collection) => [
        collection.createIndex({ type: 1, _id: 1 }),
        collection.createIndex({ createdBy: 1, _id: 1 }),
        collection.createIndex({ updatedBy: 1, _id: 1 }),
        collection.createIndex(TEXT_INDEX_SPEC, TEXT_INDEX_OPTIONS),
      ]),
      store.history.createIndex({ key: 1, version: 1 }, { unique: true }),
      store.history.createIndex({ 'removal.id': 1 }, { sparse: true }),
    ]);

    const tok = bind(store, null);
    await ensureReserved(store, tok.entities);
    return Object.assign(tok, { close: () => client.close() });
  } catch (err) {
    await client.close();
    throw err;
  }
}
