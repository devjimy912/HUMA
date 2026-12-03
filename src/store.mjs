import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const locale = new Intl.Segmenter('ko', { granularity: 'word' });
const stopWords = new Set('the a an is are was were of for in at on to what where when how we i my you it about this that 다시 원래 어떤 무슨 우리 지금 그리고 뭐야 어디까지 정했지 알려줘 알려 주세요'.split(' '));

export function keyFor(value) {
  return value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join('') ?? '';
}

function searchTokens(text) {
  const tokens = new Set();
  for (const { segment, isWordLike } of locale.segment(text.normalize('NFKC').toLowerCase())) {
    if (!isWordLike || stopWords.has(segment)) continue;
    const word = keyFor(segment);
    if (!word) continue;
    tokens.add(word);
    // Bigrams preserve partial matches across Korean particles and verb endings.
    for (const chunk of word.match(/[가-힣]{3,}/g) ?? []) {
      for (let i = 0; i < chunk.length - 1; i++) tokens.add(chunk.slice(i, i + 2));
    }
  }
  return [...tokens];
}

function matchFor(text) {
  return searchTokens(text).slice(0, 48).map(word => `"${word}"`).join(' OR ');
}

function unpack(row) {
  if (!row) return undefined;
  return { ...row, sources: JSON.parse(row.sources) };
}

export function openStore(filename) {
  mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS topics (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, topic_key TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY,
      conversation_id INTEGER NOT NULL REFERENCES conversations(id),
      request_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('text', 'voice')),
      user_text TEXT NOT NULL, answer TEXT NOT NULL, sources TEXT NOT NULL,
      web_status TEXT NOT NULL CHECK(web_status IN ('unused', 'verified', 'failed')),
      topic_id INTEGER REFERENCES topics(id), created_at TEXT NOT NULL,
      UNIQUE(conversation_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS turns_by_conversation ON turns(conversation_id, id);
    CREATE TABLE IF NOT EXISTS profile (
      fact_key TEXT PRIMARY KEY, label TEXT NOT NULL, value TEXT NOT NULL,
      turn_id INTEGER NOT NULL REFERENCES turns(id)
    );
    CREATE TABLE IF NOT EXISTS topic_events (
      id INTEGER PRIMARY KEY, topic_id INTEGER NOT NULL REFERENCES topics(id),
      turn_id INTEGER NOT NULL REFERENCES turns(id),
      field_key TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('decided', 'pending'))
    );
    CREATE INDEX IF NOT EXISTS topic_fields ON topic_events(topic_id, field_key, id);
    CREATE INDEX IF NOT EXISTS topic_timeline ON topic_events(topic_id, id);
    CREATE VIRTUAL TABLE IF NOT EXISTS turn_search USING fts5(terms);
    CREATE VIRTUAL TABLE IF NOT EXISTS topic_search USING fts5(terms);
  `);

  const statements = new Map();
  function sql(query) {
    if (!statements.has(query)) statements.set(query, db.prepare(query));
    return statements.get(query);
  }

  function findTopic(name) {
    return sql('SELECT id, name FROM topics WHERE topic_key = ?').get(keyFor(name));
  }

  function ensureTopic(name) {
    const existing = findTopic(name);
    if (existing) return existing.id;
    const { lastInsertRowid: id } = sql('INSERT INTO topics(name, topic_key) VALUES (?, ?)').run(name, keyFor(name));
    sql('INSERT INTO topic_search(rowid, terms) VALUES (?, ?)').run(id, searchTokens(name).join(' '));
    return id;
  }

  function saveEvents(topicId, turnId, changes) {
    for (const { field, value, status } of changes) {
      const fieldKey = keyFor(field);
      const previous = sql(`
        SELECT field, value, status FROM topic_events
        WHERE topic_id = ? AND field_key = ? ORDER BY id DESC LIMIT 1
      `).get(topicId, fieldKey);
      if (previous?.value === value && previous.status === status) continue;
      sql(`INSERT INTO topic_events(topic_id, turn_id, field_key, field, value, status) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(topicId, turnId, fieldKey, previous?.field ?? field, value, status);
    }
  }

  return {
    close: () => db.close(),

    newConversation() {
      return sql(`INSERT INTO conversations(title, updated_at) VALUES ('새 대화', ?) RETURNING *`)
        .get(new Date().toISOString());
    },

    conversation(id) {
      return sql('SELECT * FROM conversations WHERE id = ?').get(id);
    },

    conversations() {
      return sql('SELECT * FROM conversations ORDER BY updated_at DESC, id DESC').all();
    },

    profile() {
      return sql('SELECT fact_key AS key, label, value FROM profile ORDER BY turn_id DESC').all();
    },

    turnByRequest(conversationId, requestId) {
      return unpack(sql('SELECT * FROM turns WHERE conversation_id = ? AND request_id = ?').get(conversationId, requestId));
    },

    history(conversationId, before = Number.MAX_SAFE_INTEGER, limit = 40) {
      return sql(`
        SELECT t.*, p.name AS topic_name FROM turns t LEFT JOIN topics p ON p.id = t.topic_id
        WHERE t.conversation_id = ? AND t.id < ? ORDER BY t.id DESC LIMIT ?
      `).all(conversationId, before, limit).reverse().map(unpack);
    },

    findTopic,

    matchTopics(query) {
      const match = matchFor(query);
      if (!match) return [];
      return sql(`
        SELECT p.id, p.name FROM topic_search JOIN topics p ON p.id = topic_search.rowid
        WHERE topic_search MATCH ? ORDER BY topic_search.rank, p.id DESC LIMIT 8
      `).all(match);
    },

    recall(query, conversationId, recentStart, limit = 7) {
      const match = matchFor(query);
      if (!match) return [];
      return sql(`
        SELECT t.id, t.created_at, t.user_text, t.answer, t.topic_id, p.name AS topic_name
        FROM turn_search JOIN turns t ON t.id = turn_search.rowid
        LEFT JOIN topics p ON p.id = t.topic_id
        WHERE turn_search MATCH ? AND (t.conversation_id <> ? OR t.id < ?)
        ORDER BY turn_search.rank, t.id DESC LIMIT ?
      `).all(match, conversationId, recentStart, limit);
    },

    fields(topicId) {
      return sql(`
        WITH ends AS (
          SELECT min(CASE WHEN status = 'decided' THEN id END) AS first_id, max(id) AS last_id
          FROM topic_events WHERE topic_id = ? GROUP BY field_key
        )
        SELECT n.field, n.status, n.value, n.turn_id, o.value AS first_value, o.turn_id AS first_turn
        FROM ends JOIN topic_events n ON n.id = last_id LEFT JOIN topic_events o ON o.id = first_id
        ORDER BY n.id DESC LIMIT 18
      `).all(topicId);
    },

    timeline(topicId) {
      return sql(`
        SELECT turn_id, field, status, value FROM topic_events
        WHERE topic_id = ? ORDER BY id DESC LIMIT 12
      `).all(topicId).reverse();
    },

    record({ conversationId, requestId, mode, userText, reply, facts, topics }) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const topicIds = topics.map(topic => topic.id ?? ensureTopic(topic.name));
        const now = new Date().toISOString();
        const row = sql(`
          INSERT INTO turns(conversation_id, request_id, mode, user_text, answer, sources, web_status, topic_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
        `).get(conversationId, requestId, mode, userText, reply.text, JSON.stringify(reply.sources ?? []),
          reply.webStatus ?? 'unused', topicIds[0] ?? null, now);
        sql('INSERT INTO turn_search(rowid, terms) VALUES (?, ?)')
          .run(row.id, searchTokens(`${topics.map(topic => topic.name).join(' ')} ${userText}`).join(' '));
        const title = userText.replace(/\s+/g, ' ').slice(0, 40);
        sql(`
          UPDATE conversations SET updated_at = ?, title = CASE WHEN NOT EXISTS (
            SELECT 1 FROM turns WHERE conversation_id = conversations.id AND id < ?
          ) THEN ? ELSE title END WHERE id = ?
        `).run(now, row.id, title, conversationId);
        for (const { key, label, value } of facts) {
          if (value === null) {
            sql('DELETE FROM profile WHERE fact_key = ?').run(key);
          } else {
            sql(`INSERT INTO profile(fact_key, label, value, turn_id) VALUES (?, ?, ?, ?)
              ON CONFLICT(fact_key) DO UPDATE SET label = excluded.label, value = excluded.value, turn_id = excluded.turn_id`)
              .run(key, label, value, row.id);
          }
        }
        for (let i = 0; i < topics.length; i++) saveEvents(topicIds[i], row.id, topics[i].changes);
        db.exec('COMMIT');
        return unpack(row);
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
