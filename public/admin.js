import { Room, RoomEvent, Track, VideoQuality } from '/vendor/livekit-client.esm.mjs';

const el = (id) => document.getElementById(id);
const grid = el('grid');
const emptyBox = el('empty');
const linkBox = el('linkBox');
const toastEl = el('toast');

let room = null;
let currentRoom = '';
let selected = null;
const tiles = new Map(); // identity -> {root, video, audio}

function toast(text) {
  toastEl.textContent = text;
  toastEl.classList.add('show');
  setTimeout(() => toastEl.classList.remove('show'), 3000);
}

function setErr(id, text) {
  el(id).textContent = text || '';
}

async function api(path, body) {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'حصل خطأ');
  return data;
}

/* ---------- الدخول ---------- */

async function checkLogin() {
  const r = await fetch('/api/admin/me');
  const d = await r.json();
  if (d.admin) {
    el('loginCard').classList.add('hidden');
    el('panel').classList.remove('hidden');
    const saved = localStorage.getItem('jz_room');
    if (saved) {
      el('roomInput').value = saved;
      currentRoom = saved;
      showLink(location.origin + '/w/' + saved);
    }
  } else {
    el('loginCard').classList.remove('hidden');
    el('panel').classList.add('hidden');
  }
}

el('loginBtn').addEventListener('click', async () => {
  setErr('loginErr', '');
  try {
    await api('/api/admin/login', { password: el('pass').value });
    el('pass').value = '';
    await async function pollStats() {
  if (!currentRoom) return;
  try {
    const r = await fetch('/api/admin/stats?room=' + encodeURIComponent(currentRoom));
    if (!r.ok) return;
    const d = await r.json();
    const n = Number(d.entries || 0);
    el('entries').textContent = String(n);
    el('entries').classList.toggle('on', n > 0);
  } catch {
    /* ignore */
  }
}

setInterval(pollStats, 10000);

checkLogin().then(pollStats);
  } catch (e) {
    setErr('loginErr', e.message);
  }
});

el('pass').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el('loginBtn').click();
});

/* ---------- اللينك ---------- */

function showLink(link) {
  linkBox.textContent = link;
  linkBox.classList.remove('hidden');
}

el('newLinkBtn').addEventListener('click', async () => {
  try {
    const want = (el('roomInput').value || '').trim();
    const d = await api('/api/admin/link', { room: want });
    currentRoom = d.room;
    el('roomInput').value = d.room;
    localStorage.setItem('jz_room', d.room);
    showLink(d.link);
    toast('اللينك جاهز');
  } catch (e) {
    toast(e.message);
  }
});

el('copyBtn').addEventListener('click', async () => {
  const text = linkBox.textContent || '';
  if (!text) {
    toast('اعمل لينك الأول');
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast('اللينك اتنسخ');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('اللينك اتنسخ');
  }
});

/* ---------- الغرفة ---------- */

function updateCount() {
  const n = room ? room.remoteParticipants.size : 0;
  el('count').textContent = String(n);
  el('count').classList.toggle('on', n > 0);
  emptyBox.classList.toggle('hidden', n > 0);
}

function makeTile(participant) {
  const root = document.createElement('div');
  root.className = 'tile';
  root.dataset.identity = participant.identity;

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true; // الصوت بيتشغل من عنصر تاني

  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = participant.name || participant.identity;

  root.appendChild(video);
  root.appendChild(name);

  root.addEventListener('click', () => {
    select(participant.identity);
  });

  grid.appendChild(root);
  tiles.set(participant.identity, { root, video, audio: null });
  updateCount();
  return tiles.get(participant.identity);
}

function removeTile(identity) {
  const t = tiles.get(identity);
  if (!t) return;
  if (t.audio) {
    try {
      t.audio.remove();
    } catch {
      /* */
    }
  }
  t.root.remove();
  tiles.delete(identity);
  if (selected === identity) select(null);
  updateCount();
}

function select(identity) {
  selected = identity;
  for (const [id, t] of tiles) t.root.classList.toggle('selected', id === identity);
  const note = el('targetNote');
  if (!identity) {
    note.textContent = 'مفيش حد محدد. الرسالة هتتبعت للكل.';
  } else {
    const t = tiles.get(identity);
    const label = t ? t.root.querySelector('.name').textContent : identity;
    note.textContent = 'المحدد: ' + label;
  }
}

function attachTrack(track, publication, participant) {
  let t = tiles.get(participant.identity);
  if (!t) t = makeTile(participant);

  if (track.kind === Track.Kind.Video) {
    track.attach(t.video);
    try {
      publication.setVideoQuality(VideoQuality.LOW);
    } catch {
      /* */
    }
  } else if (track.kind === Track.Kind.Audio) {
    const a = track.attach();
    a.autoplay = true;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.play().catch(() => {});
    t.audio = a;
  }
}

async function join() {
  const roomName = (el('roomInput').value || '').trim();
  if (!roomName) {
    toast('اكتب اسم الغرفة أو اعمل لينك جديد');
    return;
  }
  if (room) return;

  el('joinBtn').disabled = true;
  try {
    const d = await api('/api/admin/token', { room: roomName });
    currentRoom = d.room;
    localStorage.setItem('jz_room', d.room);

    room = new Room({ adaptiveStream: true, dynacast: true });

    room.on(RoomEvent.ParticipantConnected, (p) => {
      makeTile(p);
    });
    room.on(RoomEvent.ParticipantDisconnected, (p) => {
      removeTile(p.identity);
    });
    room.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
      attachTrack(track, pub, participant);
    });
    room.on(RoomEvent.TrackUnsubscribed, (track, pub, participant) => {
      const t = tiles.get(participant.identity);
      if (!t) return;
      if (track.kind === Track.Kind.Video) {
        try {
          track.detach(t.video);
        } catch {
          /* */
        }
        t.video.srcObject = null;
      }
    });
    room.on(RoomEvent.Disconnected, () => {
      el('connState').textContent = 'مش متصل';
      el('connState').classList.remove('on');
      el('joinBtn').disabled = false;
      el('joinBtn').classList.remove('hidden');
      el('leaveBtn').classList.add('hidden');
      room = null;
      for (const id of Array.from(tiles.keys())) removeTile(id);
      updateCount();
    });

    await room.connect(d.wsUrl, d.token);

    el('connState').textContent = 'متصل';
    el('connState').classList.add('on');
    el('joinBtn').classList.add('hidden');
    el('leaveBtn').classList.remove('hidden');
    el('joinBtn').disabled = false;

    room.remoteParticipants.forEach((p) => makeTile(p));
    updateCount();
  } catch (e) {
    toast(e.message);
    el('joinBtn').disabled = false;
  }
}

function leave() {
  if (!room) return;
  for (const id of Array.from(tiles.keys())) removeTile(id);
  try {
    room.disconnect();
  } catch {
    /* */
  }
}

el('joinBtn').addEventListener('click', join);
el('leaveBtn').addEventListener('click', leave);

/* ---------- الرسايل ---------- */

async function send(target) {
  setErr('msgErr', '');
  const text = (el('msgInput').value || '').trim();
  if (!text) {
    setErr('msgErr', 'اكتب رسالة الأول');
    return;
  }
  if (!currentRoom) {
    setErr('msgErr', 'اعمل لينك الأول');
    return;
  }
  if (target && !selected) {
    setErr('msgErr', 'اختار حد من الشاشات الأول');
    return;
  }
  try {
    const d = await api('/api/admin/message', { room: currentRoom, text, target: target || null });
    el('msgInput').value = '';
    toast(d.sent ? 'الرسالة اتبعتت لـ ' + d.sent : 'مفيش حد متصل دلوقتي');
  } catch (e) {
    setErr('msgErr', e.message);
  }
}

el('sendAllBtn').addEventListener('click', () => send(null));
el('sendOneBtn').addEventListener('click', () => send(selected));
el('clearSelBtn').addEventListener('click', () => select(null));

window.addEventListener('pagehide', () => {
  if (room) {
    try {
      room.disconnect();
    } catch {
      /* */
    }
  }
});

async function pollStats() {
  if (!currentRoom) return;
  try {
    const r = await fetch('/api/admin/stats?room=' + encodeURIComponent(currentRoom));
    if (!r.ok) return;
    const d = await r.json();
    const n = Number(d.entries || 0);
    el('entries').textContent = String(n);
    el('entries').classList.toggle('on', n > 0);
  } catch {
    /* ignore */
  }
}

setInterval(pollStats, 10000);

checkLogin().then(pollStats);
