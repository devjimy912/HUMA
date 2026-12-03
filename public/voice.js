const errorMessages = {
  'not-allowed': '브라우저에서 마이크 사용을 허용해 주세요.',
  'service-not-allowed': '브라우저가 음성 인식을 차단했어요. Chrome에서 마이크 권한을 확인해 주세요.',
  'audio-capture': '마이크를 찾지 못했어요. 입력 장치를 확인해 주세요.',
  network: '음성 인식 서비스에 연결하지 못했어요. Chrome과 인터넷 연결을 확인해 주세요.',
  'language-not-supported': '브라우저에서 한국어 음성 인식을 사용할 수 없어요.',
};

export function createVoice({ onTranscript, onStatus, onError }) {
  const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
  const synthesis = window.speechSynthesis;
  const supported = Boolean(Recognition && synthesis && window.SpeechSynthesisUtterance);
  let enabled = false;
  let paused = false;
  let recognition;
  let timer;
  let finishPlayback;

  function clearListening() {
    clearTimeout(timer);
    if (recognition) {
      const active = recognition;
      recognition = undefined;
      active.abort();
    }
  }

  function schedule(delay = 0) {
    clearTimeout(timer);
    if (enabled && !paused && !recognition) timer = setTimeout(listen, delay);
  }

  function stop() {
    enabled = false;
    clearListening();
    finishPlayback?.();
    synthesis?.cancel();
    onStatus('');
  }

  function listen() {
    if (!enabled || paused || recognition) return;
    const active = new Recognition();
    recognition = active;
    active.lang = 'ko-KR';
    active.interimResults = true;
    active.continuous = false;
    let transcript = '';
    let interim = '';
    let speechEnded = false;
    active.onstart = () => {
      if (recognition === active) onStatus('듣고 있어요. 말씀해 주세요.');
    };
    active.onresult = event => {
      if (recognition !== active) return;
      const results = Array.from(event.results);
      transcript = results.filter(result => result.isFinal).map(result => result[0].transcript).join(' ').trim();
      interim = results.filter(result => !result.isFinal).map(result => result[0].transcript.trim()).join(' ').trim();
      if (interim) onStatus(`듣는 중 · ${interim}`);
    };
    active.onspeechend = () => { speechEnded = true; };
    active.onerror = event => {
      if (recognition !== active) return;
      if (['no-speech', 'aborted'].includes(event.error)) {
        speechEnded = false;
        return;
      }
      stop();
      onError(errorMessages[event.error] ?? '음성 인식을 시작할 수 없어요. 마이크를 확인해 주세요.');
    };
    active.onend = () => {
      if (recognition !== active) return;
      recognition = undefined;
      // Some recognizers end a spoken turn without promoting its last preview to a final result.
      const spoken = transcript || (speechEnded && interim.length >= 3 ? interim : '');
      if (spoken) onTranscript(spoken);
      else schedule(350);
    };
    try {
      onStatus('마이크를 준비하고 있어요.');
      active.start();
    } catch {
      stop();
      onError('마이크를 시작할 수 없어요. 브라우저 권한을 확인해 주세요.');
    }
  }

  return {
    get active() { return enabled; },
    start() {
      if (!supported) return onError('이 브라우저에서는 음성 대화를 사용할 수 없어요. Chrome에서 열어 주세요.');
      enabled = true;
      listen();
    },
    stop,
    pause() {
      paused = true;
      clearListening();
    },
    resume() {
      paused = false;
      schedule(120);
    },
    async speak(answer) {
      const plain = answer.replace(/\[\d+\]|[*#`]/g, '').replace(/https?:\/\/\S+/g, '').trim();
      if (!enabled || !plain) return;
      const koreanVoice = synthesis.getVoices().find(voice => voice.lang.toLowerCase().startsWith('ko'));
      onStatus('휴마가 답을 읽고 있어요.');
      // Short utterances avoid browser time limits on a single synthesis request.
      const words = plain.split(/\s+/);
      const chunks = [];
      let chunk = '';
      for (const word of words) {
        if (chunk.length + word.length > 110 && chunk) {
          chunks.push(chunk);
          chunk = '';
        }
        chunk += `${word} `;
      }
      if (chunk) chunks.push(chunk);
      for (const text of chunks) {
        if (!enabled) break;
        const heard = await new Promise(resolve => {
          const utterance = new SpeechSynthesisUtterance(text);
          utterance.lang = 'ko-KR';
          if (koreanVoice) utterance.voice = koreanVoice;
          utterance.rate = .99;
          const watchdog = setTimeout(() => {
            complete(false);
            synthesis.cancel();
          }, 25_000);
          function complete(ok) {
            if (finishPlayback !== complete) return;
            finishPlayback = undefined;
            clearTimeout(watchdog);
            resolve(ok);
          }
          finishPlayback = complete;
          utterance.onend = () => complete(true);
          utterance.onerror = () => complete(false);
          try { synthesis.speak(utterance); } catch { complete(false); }
        });
        if (!heard) {
          if (enabled) onError('답변을 소리로 재생하지 못했어요. 시스템의 한국어 음성을 확인해 주세요.');
          break;
        }
      }
    },
  };
}
