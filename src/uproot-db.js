import { BSON } from 'mongodb';

// Copying a MongoDB database into an uproot archive and back.

const BATCH = 1000;

// The whole database, read as one snapshot so its collections agree with each
// other, as { name, collections }. A database that doesn't exist has none.
export async function dumpDatabase(client, name) {
  const db = client.db(name);
  const infos = (await db.listCollections({}, { nameOnly: false }).toArray()).filter(
    (info) => info.type === 'collection' && !info.name.startsWith('system.'),
  );
  const session = client.startSession({ snapshot: true });
  try {
    const collections = [];
    for (const info of infos) {
      const collection = db.collection(info.name);
      const documents = await collection.find({}, { session }).toArray();
      collections.push({
        name: info.name,
        options: BSON.EJSON.stringify(info.options ?? {}, { relaxed: false }),
        indexes: BSON.EJSON.stringify(await collection.indexes(), { relaxed: false }),
        count: documents.length,
        documents: BSON.EJSON.stringify(documents, { relaxed: false }),
      });
    }
    return { name, collections };
  } finally {
    await session.endSession();
  }
}

// MongoDB lists a text index's key as { _fts: 'text', _ftsx: 1 }, but creating
// one takes the fields themselves, which its weights name.
function indexKey(key, weights) {
  if (!('_fts' in key)) return key;
  const spec = {};
  for (const [field, kind] of Object.entries(key)) {
    if (field === '_fts') for (const text of Object.keys(weights ?? {})) spec[text] = 'text';
    else if (field !== '_ftsx') spec[field] = kind;
  }
  return spec;
}

// Restores a dump into the database `name` (the dump's own name by default),
// which should be empty: with `replace`, it's dropped first.
export async function restoreDatabase(client, dump, { name = dump.name, replace = false } = {}) {
  const target = client.db(name);
  if (replace) await target.dropDatabase();
  for (const collection of dump.collections) {
    const options = BSON.EJSON.parse(collection.options, { relaxed: false });
    await target.createCollection(collection.name, options);
    const documents = BSON.EJSON.parse(collection.documents, { relaxed: false });
    for (let i = 0; i < documents.length; i += BATCH) await target.collection(collection.name).insertMany(documents.slice(i, i + BATCH), { ordered: true });
    for (const { key, name: indexName, v, ns, ...rest } of BSON.EJSON.parse(collection.indexes, { relaxed: false })) {
      if (indexName === '_id_') continue;
      await target.collection(collection.name).createIndex(indexKey(key, rest.weights), { name: indexName, ...rest });
    }
    const count = await target.collection(collection.name).countDocuments();
    if (count !== collection.count) throw new Error(`${name}.${collection.name} has ${count} documents, not ${collection.count}`);
  }
  return `${name} (${dump.collections.map((c) => `${c.name} ${c.count}`).join(', ') || 'empty'})`;
}

// Whether the database has any collections.
export async function databaseInUse(client, name) {
  return (await client.db(name).listCollections({}, { nameOnly: true }).toArray()).length > 0;
}
