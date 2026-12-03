import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { createProviders } from '../src/providers.mjs';

const filler = '연습 기록 ';
const sample = [
  '실내 화분에 물을 얼마나 줘야 할까?', '아침 산책할 길을 추천해 줘.', '영화 모임은 수요일 저녁에 열기로 했어.',
  '자전거 타는 자세를 연습하고 있어.', '새 수첩에 다음 달 예산을 쓰고 있어.', '사진 색을 보정하는 원리를 설명해 줘.',
  '토요일에 볼 전시 포스터를 스케치했어.', '캠핑 간식으로 뭐가 좋을까?', '피아노 왼손 연습이 조금 어려워.',
  '수영 모임에 수건을 두 장 가져갈 거야.', '저녁으로 호박 수프를 만들 거야.', '책 표지를 예쁘게 꾸미는 방법이 궁금해.',
];

async function seedServer() {
  const providers = createProviders();
  const server = await startServer({ providers: {
    ...providers,
    plan(instructions, input, schema) {
      if (!input.question.startsWith(filler)) return providers.plan(instructions, input, schema);
      return { search: null, localQuestion: null, profileOnly: false, terms: [], facts: [], topics: [] };
    },
    reply(instructions, input) {
      if (!input.question.startsWith(filler)) return providers.reply(instructions, input);
      return '네, 이야기해 주신 내용을 들었어요.';
    },
  } });
  console.log(`HUMA http://127.0.0.1:${server.address().port}`);
}

async function boot(dbPath, seed = false, apiKey = process.env.OPENAI_API_KEY) {
  const main = fileURLToPath(new URL(seed ? './verify.mjs' : '../server.mjs', import.meta.url));
  const child = spawn(process.execPath, seed ? [main, '--seed-server'] : [main], {
    env: { ...process.env, HUMA_DB: dbPath, HUMA_PORT: '0', OPENAI_API_KEY: apiKey ?? '' },
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const stop = async () => {
    child.kill();
    await closed;
  };
  try {
    const base = await Promise.race([
      (async () => {
        for await (const line of lines) if (line.startsWith('HUMA ')) return line.slice(5);
        throw new Error('휴마 서버가 시작되기 전에 종료됐어요.');
      })(),
      closed.then(([code]) => { throw new Error(`휴마 서버가 종료됐어요 (${code}).`); }),
    ]);
    let nextId = 0;
    async function request(path, body) {
      const response = await fetch(`${base}/api${path}`, body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await response.json();
      assert.ok(response.ok, `${response.status} ${data.error ?? ''}`);
      return data;
    }
    return {
      stop, request, pid: child.pid,
      async newConversation() { return (await request('/conversations', {})).conversation.id; },
      async say(id, text, options = {}) {
        return request(`/conversations/${id}/turns`, { text, mode: 'text', requestId: `verify-${++nextId}`, ...options });
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

function inspect(path, query) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(query).all(); } finally { db.close(); }
}

async function verify() {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'huma-verify-')), 'huma.sqlite');
  console.log(`검증 DB ${dbPath}`);
  let server = await boot(dbPath, true);
  try {
    const firstProcess = server.pid;
    const initial = await server.newConversation();
    const events = new Map([
      [5, '제 이름은 서윤이고 관심사는 천체 사진이에요. 기억해 주세요.'],
      [12, '책 모임은 토요일에 하기로 정했어.'],
      [1500, '책 모임은 일요일로 옮기고 장소는 다음에 정하자.'],
    ]);
    let session = initial;
    for (let i = 1; i <= 3000; i++) {
      if (i === 1001 || i === 2001) session = await server.newConversation();
      const text = events.get(i) ?? (i === 2350
        ? `${filler}${i}. 도예 작업실 선반에 붙인 표시는 연두별이야.`
        : `${filler}${i}. ${sample[i % sample.length]}`);
      const { turn } = await server.say(session, text);
      assert.equal(turn.id, i);
    }
    const [count] = inspect(dbPath, 'SELECT count(*) AS total FROM turns');
    const [indexed] = inspect(dbPath, 'SELECT count(*) AS total FROM turn_search');
    assert.equal(count.total, 3000);
    assert.equal(indexed.total, 3000);
    const timeline = inspect(dbPath, `
      SELECT turn_id, status, value FROM topic_events JOIN topics ON topics.id = topic_id
      WHERE name = '책 모임' ORDER BY turn_id
    `);
    assert.ok(timeline.some(event => event.turn_id === 12 && event.status === 'decided' && event.value.includes('토요일')),
      `최초 결정 누락: ${JSON.stringify(timeline)}`);
    assert.ok(timeline.some(event => event.turn_id === 1500 && event.status === 'decided' && event.value.includes('일요일')),
      `요일 변경 누락: ${JSON.stringify(timeline)}`);
    assert.ok(timeline.some(event => event.turn_id === 1500 && event.status === 'pending'),
      `장소 보류 누락: ${JSON.stringify(timeline)}`);
    console.log('통과 · 일반 대화 API를 거쳐 3,000턴과 책 모임의 결정 및 보류를 저장했어요.');

    await server.stop();
    server = await boot(dbPath);
    assert.notEqual(server.pid, firstProcess);
    const resumed = await server.newConversation();
    assert.ok(resumed > session);
    const current = (await server.say(resumed, '책 모임 어디까지 정했지?')).turn;
    assert.match(current.answer, /일요일/);
    assert.match(current.answer, /장소.{0,38}(미정|보류|정하지|정해지지|다음|아직|미뤘)/s);
    const original = (await server.say(resumed, '원래는 무슨 요일이었지?')).turn;
    assert.match(original.answer, /토요일/);
    assert.equal(original.topic_id, current.topic_id);
    assert.deepEqual(inspect(dbPath, `SELECT turn_id, status, value FROM topic_events JOIN topics ON topics.id = topic_id WHERE name = '책 모임' ORDER BY turn_id`), timeline);
    console.log(`통과 · 재시작 후 새 대화\n  현재 — ${current.answer}\n  최초 — ${original.answer}`);

    const past = (await server.say(resumed, '도예 작업실 선반 표시가 뭐였지?')).turn;
    assert.match(past.answer, /연두\s*별/);
    console.log(`통과 · 별도 결정으로 저장하지 않은 과거 발언도 검색했어요. ${past.answer}`);

    const profile = await server.newConversation();
    const remembered = (await server.say(profile, '내 이름이랑 관심사를 기억해?')).turn.answer;
    assert.match(remembered, /서윤/);
    assert.match(remembered, /천체\s*사진/);
    const corrected = await server.say(profile, '정정할게요. 제 이름은 하린이에요. 제 관심사는 천체 사진에서 목공으로 바뀌었어요.');
    assert.ok(corrected.profile.some(fact => fact.label === '이름' && fact.value === '하린'));
    assert.ok(corrected.profile.some(fact => fact.label === '관심사' && fact.value.includes('목공') && !fact.value.includes('천체')));
    const later = await server.newConversation();
    const correctedAnswer = (await server.say(later, '지금 기억하는 내 이름과 관심사를 알려 줘.')).turn.answer;
    assert.match(correctedAnswer, /하린/);
    assert.match(correctedAnswer, /목공/);
    assert.doesNotMatch(correctedAnswer, /서윤|천체/);
    assert.doesNotMatch(correctedAnswer, /저는\s*하린|제\s*이름은\s*하린|저의\s*이름은\s*하린/);
    console.log(`통과 · 새 대화의 사용자 기억과 정정\n  이전 — ${remembered}\n  정정 후 — ${correctedAnswer}`);

    await server.say(later, '여행에서 가져갈 우산 색은 보라색으로 정했어.');
    const voice = { mode: 'voice', requestId: 'verify-mic' };
    const audio = (await server.say(later, '아까 가져가기로 한 우산은 무슨 색이었지?', voice)).turn;
    const repeat = (await server.say(later, '아까 가져가기로 한 우산은 무슨 색이었지?', voice)).turn;
    assert.match(audio.answer, /보라/);
    assert.equal(audio.mode, 'voice');
    assert.equal(repeat.id, audio.id);
    console.log(`통과 · 텍스트 입력을 음성 전사와 같은 API 경로에서 이어 물었어요. ${audio.answer}`);

    if (process.env.OPENAI_API_KEY?.trim()) {
      const webChat = await server.newConversation();
      const web = (await server.say(webChat, 'NASA 공식 사이트 science.nasa.gov에서 확인할 수 있는 허블 우주망원경의 정확한 발사 날짜는 언제야?')).turn;
      assert.equal(web.web_status, 'verified', web.answer);
      assert.match(web.answer, /1990/);
      assert.match(web.answer, /4\s*월\s*24\s*일|1990-04-24/);
      assert.ok(web.sources.length > 0 && web.sources.every(source => /^https?:\/\//.test(source.url)));
      assert.ok(web.sources.some(source => /(^|\.)nasa\.gov$/.test(new URL(source.url).hostname)), JSON.stringify(web.sources));
      console.log(`통과 · 실제 웹 조회와 공식 출처\n  ${web.answer}\n  ${web.sources.map(source => source.url).join('\n  ')}`);
    } else {
      console.log('건너뜀 · OPENAI_API_KEY가 없어 실제 웹 조회를 실행하지 않았어요.');
    }

    await server.stop();
    server = await boot(dbPath, false, '');
    const failure = (await server.say(await server.newConversation(), '프랑스 최신 뉴스를 웹에서 확인해 줘.', { web: true })).turn;
    assert.equal(failure.web_status, 'failed');
    assert.match(failure.answer, /확인하지 못했어요/);
    assert.deepEqual(failure.sources, []);
    console.log(`통과 · 검색 실패를 알렸어요. ${failure.answer}`);
  } finally {
    await server.stop();
  }
}

if (process.argv.includes('--seed-server')) await seedServer();
else await verify();
