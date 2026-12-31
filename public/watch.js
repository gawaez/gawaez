import { Room, RoomEvent } from '/vendor/livekit-client.esm.mjs';

const roomName = decodeURIComponent(location.pathname.replace(/^\/w\//, '').split('/')[0] || '');
const STORE_KEY = 'jz_entry_' + roomName;

const el = (id) => document.getElementById(id);
const sections = {
  entry: el('entry'),
  entered: el('entered'),
  camOffer: el('camOffer'),
  live: el('live'),
  stopped: el('stopped'),
};
const errBox = el('err');
const timerEl = el('timer');
const messagesEl = el('messages');
const toastEl = el('toast');
const camBtn = el('camBtn');

const CAM_LABEL = 'Agree, turn on camera and microphone';

const ERRORS = {
  bad_link: 'This link is incomplete. Ask the organiser to send it again.',
  not_configured: 'This page is not set up yet. Tell the organiser.',
  server_error: 'Something went wrong on the server. Try again in a moment.',
  permission:
    'Your browser blocked the camera. Allow camera and microphone from the settings next to the address bar, then tap again.',
  no_device: 'No camera or microphone was found on this device.',
  busy: 'The camera is in use by another app. Close it and try again.',
  generic: 'Something went wrong. Try reloading the page.',
};

let room = null;
let es = null;
let tick = null;
let startedAt = 0;
let myName = '';

function show(which) {
  for (const [key, node] of Object.entries(sections)) {
    node.classList.toggle('hidden', key !== which);
  }
}

function toast(text) {
  toastEl.textContent = text;
  toastEl.classList.add('show');
  setTimeout(() => toastEl.classList.remove('show'), 4000);
}

function fmt(ms) {
  const total = Math.floor(ms / 1000);
  const m = String(Math.floor(total / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return m + ':' + s;
}

function addMessage(text) {
  const d = document.createElement('div');
  d.className = 'msg';
  const t = document.createElement('span');
  t.className = 'time';
  const now = new Date();
  t.textContent = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  d.textContent = text;
  d.appendChild(t);
  messagesEl.appendChild(d);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function classify(message) {
  if (/Permission|NotAllowed|denied/i.test(message)) return ERRORS.permission;
  if (/NotFound|Devices/i.test(message)) return ERRORS.no_device;
  if (/NotReadable|TrackStart|in use/i.test(message)) return ERRORS.busy;
  return ERRORS.generic;
}

/* ---------- بيانات السحب (بتتضبط من إعدادات السيرفر) ---------- */

async function loadDraw() {
  try {
    const r = await fetch('/api/draw?room=' + encodeURIComponent(roomName));
    const d = await r.json();
    if (!r.ok) return;
    if (d.prize) el('prizeVal').textContent = d.prize;
    if (d.dateText) el('drawDate').textContent = d.dateText;
    if (d.winnersText) el('winnersInfo').textContent = d.winnersText;
  } catch {
    /* keep the defaults already on the page */
  }
}

/* ---------- الخطوة الأولى: الدخول في السحب ---------- */

async function enter() {
  el('entryErr').textContent = '';
  const name = (el('entryName').value || '').trim();
  if (!name) {
    el('entryErr').textContent = 'Write your name first.';
    return;
  }
  el('enterBtn').disabled = true;
  try {
    const r = await fetch('/api/enter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: roomName, name }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(d.error || 'failed');
      e.code = d.code;
      throw e;
    }
    myName = name;
    try {
      localStorage.setItem(STORE_KEY, name);
    } catch {
      /* ignore */
    }
    el('enteredNote').textContent = 'Your entry number: ' + String(d.entryNo || '');
    showEntered();
  } catch (e) {
    el('entryErr').textContent = (e.code && ERRORS[e.code]) || 'Could not save your entry. Try again.';
  } finally {
    el('enterBtn').disabled = false;
  }
}

/* ---------- الخطوة التانية: الكاميرا (اختيارية) ---------- */

async function startCamera() {
  errBox.textContent = '';
  camBtn.disabled = true;
  camBtn.textContent = 'Starting the camera...';

  if (!roomName) {
    errBox.textContent = ERRORS.bad_link;
    camBtn.disabled = false;
    camBtn.textContent = CAM_LABEL;
    return;
  }

  try {
    const r = await fetch('/api/join?room=' + encodeURIComponent(roomName) + '&name=' + encodeURIComponent(myName));
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(data.error || 'join failed');
      e.code = data.code;
      throw e;
    }

    room = new Room({ adaptiveStream: false, dynacast: false });

    room.on(RoomEvent.Disconnected, () => {
      if (sections.stopped.classList.contains('hidden') === false) return;
      stopTimer();
      show('stopped');
      toast('Connection lost');
    });

    room.on(RoomEvent.Reconnecting, () => {
      el('liveNote').textContent = 'Weak connection. Trying to reconnect...';
    });
    room.on(RoomEvent.Reconnected, () => {
      el('liveNote').textContent = 'The organiser can see and hear you now.';
    });

    await room.connect(data.wsUrl, data.token, { autoSubscribe: false });

    // 640x360 is plenty for someone watching a grid of people.
    await room.localParticipant.setCameraEnabled(true, {
      resolution: { width: 640, height: 360, frameRate: 15 },
      facingMode: 'user',
    });

    let micOk = true;
    try {
      await room.localParticipant.setMicrophoneEnabled(true);
    } catch {
      micOk = false;
    }

    // Deliberate: there is no video element showing your own camera anywhere on this page.

    startedAt = Date.now();
    timerEl.textContent = '00:00';
    tick = setInterval(() => {
      timerEl.textContent = fmt(Date.now() - startedAt);
    }, 1000);

    el('liveNote').textContent = micOk
      ? 'The organiser can see and hear you now.'
      : 'Camera is on. The microphone was not allowed, you can allow it in your browser settings.';

    messagesEl.innerHTML = '';
    show('live');

    es = new EventSource('/api/events?sid=' + encodeURIComponent(data.joinId));
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (!msg.text) return;
        addMessage(msg.text);
        toast(msg.text);
      } catch {
        /* ignore */
      }
    };
  } catch (e) {
    let text;
    if (e && e.code && ERRORS[e.code]) text = ERRORS[e.code];
    else text = classify(String(e && e.message ? e.message : e));
    errBox.textContent = text;
    if (room) {
      try {
        room.disconnect();
      } catch {
        /* ignore */
      }
      room = null;
    }
    show('camOffer');
  } finally {
    camBtn.disabled = false;
    camBtn.textContent = CAM_LABEL;
  }
}

function stopTimer() {
  if (tick) clearInterval(tick);
  tick = null;
}

function stop() {
  stopTimer();
  if (es) {
    es.close();
    es = null;
  }
  if (room) {
    try {
      room.localParticipant.setCameraEnabled(false);
      room.localParticipant.setMicrophoneEnabled(false);
    } catch {
      /* ignore */
    }
    try {
      room.disconnect();
    } catch {
      /* ignore */
    }
    room = null;
  }
  show('stopped');
}

el('enterBtn').addEventListener('click', enter);
el('entryName').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') enter();
});
camBtn.addEventListener('click', startCamera);
el('skipBtn').addEventListener('click', () => {
  sections.camOffer.classList.add('hidden');
  toast('You are still in the draw.');
});
el('stopBtn').addEventListener('click', stop);
function showEntered() {
  show('entered');
  sections.camOffer.classList.remove('hidden');
}
el('againBtn').addEventListener('click', showEntered);

window.addEventListener('pagehide', () => {
  if (room) {
    try {
      room.disconnect();
    } catch {
      /* ignore */
    }
  }
});

/* ---------- البداية ---------- */

loadDraw();

let saved = '';
try {
  saved = localStorage.getItem(STORE_KEY) || '';
} catch {
  /* ignore */
}
if (saved) {
  myName = saved;
  el('entryName').value = saved;
  showEntered();
} else {
  show('entry');
}
