import { createVoice } from './voice.js';

const byId = id => document.getElementById(id);
const prompt = byId('prompt');
const messages = byId('messages');
const scrollback = byId('scrollback');
const notice = byId('notice');
const status = byId('status');
const voiceToggle = byId('voice-toggle');
const webToggle = byId('web');
const historyToggle = byId('history-toggle');
const older = byId('older');
let name = '휴마';
let conversation;
let conversations = [];
let busy = false;
let navigating = false;
let retry;
let before;

const voice = createVoice({
  onTranscript: text => submit(text, 'voice'),
  onStatus: text => { status.textContent = text; },
  onError: text => { showNotice(text); updateControls(); },
});

async function request(path, data) {
  const response = await fetch(`/api${path}`, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function showNotice(text = '') {
  notice.textContent = text;
  notice.hidden = !text;
}

function updateControls() {
  const waiting = busy || navigating;
  byId('new-chat').disabled = waiting;
  byId('send').disabled = waiting || !conversation;
  prompt.disabled = waiting || !conversation;
  webToggle.disabled = waiting || !conversation;
  older.disabled = waiting;
  for (const button of byId('conversations').children) button.disabled = waiting;
  voiceToggle.disabled = !conversation || navigating || (busy && !voice.active);
  voiceToggle.setAttribute('aria-pressed', String(voice.active));
  voiceToggle.textContent = voice.active ? '음성 끄기' : '음성 대화';
}

function setSidebar(open) {
  document.body.classList.toggle('show-sidebar', open);
  historyToggle.setAttribute('aria-expanded', String(open));
}

function renderConversations() {
  const list = byId('conversations');
  list.replaceChildren();
  for (const item of conversations) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = item.title;
    button.title = item.title;
    if (conversation?.id === item.id) button.setAttribute('aria-current', 'page');
    button.addEventListener('click', () => navigate(async () => load(item.id)));
    list.append(button);
  }
}

function renderProfile(profile) {
  const list = byId('profile');
  list.replaceChildren();
  if (!profile.length) {
    const item = document.createElement('dd');
    item.textContent = '아직 기억한 정보가 없어요.';
    list.append(item);
    return;
  }
  for (const { label, value } of profile) {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    list.append(term, description);
  }
}

function sourceLink(source, label) {
  const link = document.createElement('a');
  link.href = source.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = label;
  link.title = source.title;
  return link;
}

function message(text, kind, sources = [], mode = 'text') {
  const article = document.createElement('article');
  article.className = `message ${kind}`;
  const speaker = document.createElement('p');
  speaker.className = kind === 'assistant' ? 'speaker' : 'sr-only';
  speaker.textContent = kind === 'assistant' ? name : mode === 'voice' ? '나 · 음성' : '나';
  const body = document.createElement('p');
  body.className = 'message-text';
  for (const part of text.split(/(\[\d+\])/)) {
    const index = /^\[(\d+)\]$/.exec(part)?.[1];
    const source = sources[Number(index) - 1];
    body.append(source ? sourceLink(source, part) : part);
  }
  article.append(speaker, body);
  if (sources.length) {
    const links = document.createElement('ol');
    links.className = 'sources';
    links.setAttribute('aria-label', '웹 출처');
    for (const source of sources) {
      const item = document.createElement('li');
      item.append(sourceLink(source, source.title));
      links.append(item);
    }
    article.append(links);
  }
  return article;
}

function turnMessages(turn) {
  return [message(turn.user_text, 'user', [], turn.mode), message(turn.answer, 'assistant', turn.sources)];
}

async function load(id) {
  const { conversation: selected, turns, hasMore } = await request(`/conversations/${id}`);
  conversation = selected;
  localStorage.setItem('huma.conversation', String(id));
  byId('title').textContent = conversation.title;
  messages.replaceChildren(...turns.flatMap(turnMessages));
  before = turns[0]?.id;
  older.hidden = !hasMore;
  byId('welcome').hidden = turns.length > 0;
  prompt.value = '';
  retry = undefined;
  webToggle.checked = false;
  renderConversations();
  scrollback.scrollTop = scrollback.scrollHeight;
  setSidebar(false);
}

async function createConversation() {
  const { conversation: created } = await request('/conversations', {});
  conversations.unshift(created);
  await load(created.id);
}

async function navigate(task) {
  if (busy || navigating) return;
  navigating = true;
  voice.stop();
  updateControls();
  showNotice();
  try { await task(); } catch (error) { showNotice(error.message); } finally {
    navigating = false;
    updateControls();
  }
}

async function submit(raw, mode) {
  const text = raw.trim();
  if (!text || busy || navigating || !conversation) return;
  const web = webToggle.checked;
  const attempt = retry?.text === text && retry.web === web
    ? retry : { text, requestId: crypto.randomUUID(), mode, web };
  retry = attempt;
  busy = true;
  voice.pause();
  updateControls();
  showNotice();
  status.textContent = web ? '웹에서 확인하고 있어요.' : '휴마가 답을 준비하고 있어요.';
  const pending = message(text, 'user', [], attempt.mode);
  pending.classList.add('pending');
  byId('welcome').hidden = true;
  messages.append(pending);
  scrollback.scrollTop = scrollback.scrollHeight;

  try {
    const result = await request(`/conversations/${conversation.id}/turns`, attempt);
    pending.replaceWith(...turnMessages(result.turn));
    conversation = result.conversation;
    conversations = [conversation, ...conversations.filter(item => item.id !== conversation.id)];
    byId('title').textContent = conversation.title;
    if (attempt.mode === 'text' || prompt.value.trim() === text) prompt.value = '';
    retry = undefined;
    webToggle.checked = false;
    renderConversations();
    renderProfile(result.profile);
    updateControls();
    scrollback.scrollTop = scrollback.scrollHeight;
    await voice.speak(result.turn.answer);
  } catch (error) {
    pending.remove();
    byId('welcome').hidden = messages.childElementCount > 0;
    prompt.value = text;
    voice.stop();
    showNotice(error.message);
  } finally {
    busy = false;
    if (!voice.active) status.textContent = '';
    voice.resume();
    updateControls();
  }
}

byId('new-chat').addEventListener('click', () => navigate(createConversation));
historyToggle.addEventListener('click', () => setSidebar(!document.body.classList.contains('show-sidebar')));
voiceToggle.addEventListener('click', () => {
  showNotice();
  if (voice.active) voice.stop();
  else voice.start();
  updateControls();
});
older.addEventListener('click', async () => {
  if (!before || busy || navigating) return;
  navigating = true;
  voice.stop();
  updateControls();
  showNotice();
  try {
    const { turns, hasMore } = await request(`/conversations/${conversation.id}?before=${before}`);
    const height = scrollback.scrollHeight;
    messages.prepend(...turns.flatMap(turnMessages));
    before = turns[0]?.id;
    older.hidden = !hasMore;
    scrollback.scrollTop += scrollback.scrollHeight - height;
  } catch (error) {
    showNotice(error.message);
  } finally {
    navigating = false;
    updateControls();
  }
});
byId('compose').addEventListener('submit', event => {
  event.preventDefault();
  submit(prompt.value, 'text');
});
prompt.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  byId('compose').requestSubmit();
});

await navigate(async () => {
  const state = await request('/state');
  name = state.name;
  byId('name').textContent = name;
  byId('greeting').textContent = state.welcome;
  renderProfile(state.profile);
  conversations = state.conversations;
  const last = Number(localStorage.getItem('huma.conversation'));
  const selected = conversations.find(item => item.id === last) ?? conversations[0];
  if (selected) await load(selected.id);
  else await createConversation();
});
