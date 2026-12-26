'use strict';
// NetPurple Files: mit einem Gastpass-Code eine Datei hochladen und als Freigabe-Link teilen.
// Verschlüsselt wird hier (Format v2, /send/crypto.js), der Server bekommt nur das Chiffrat.

(() => {
  const $ = (id) => document.getElementById(id);
  const API = '/send/api/guest/';
  const MAX_TRIES = 8; // so viele Fehler hintereinander, dann geben wir auf
  const STALL = 45000; // so lange ohne jeden Fortschritt gilt die Verbindung als tot

  // Partikel wie auf den anderen Seiten: aus auf dem Handy und bei „Bewegung reduzieren“
  if (matchMedia('(max-width: 768px), (prefers-reduced-motion: reduce)').matches) {
    document.body.classList.add('low-power-mode');
  }

  let session = null; // Antwort von redeem: {session, max_size, chunk, lifetimes}
  let file = null;
  let abort = null; // läuft gerade ein Upload, bricht das hier ihn ab
  let leaveWarning = false; // Upload läuft oder der Link ist noch nicht kopiert

  const show = (step) => {
    for (const s of ['code', 'file', 'upload', 'done']) $(`step-${s}`).hidden = s !== step;
  };
  const error = (id, text) => {
    $(id).textContent = text || '';
    $(id).hidden = !text;
  };
  const size = (n) => {
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB'];
    let u = -1;
    do { n /= 1024; u++; } while (n >= 1024 && u < units.length - 1);
    return `${n.toLocaleString('de-DE', { maximumFractionDigits: n < 10 ? 1 : 0 })} ${units[u]}`;
  };
  const duration = (s) => {
    if (s < 86400) return s === 3600 ? '1 Stunde' : `${Math.round(s / 3600)} Stunden`;
    return s === 86400 ? '1 Tag' : `${Math.round(s / 86400)} Tage`;
  };

  class ApiError extends Error {
    constructor(status, data) {
      super(data.error || (status ? `Fehler ${status}` : 'Keine Verbindung zum Server'));
      this.status = status;
    }
    /** Netz weg, Server startet neu, Stück doppelt geschickt …: Stand abfragen und weitermachen. */
    get retry() { return this.status === 0 || this.status === 409 || this.status === 429 || (this.status >= 500 && this.status !== 507); }
  }

  /** XMLHttpRequest statt fetch, weil nur das den Fortschritt beim Hochladen meldet. */
  function request(method, path, body, { signal, onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const cancelled = () => reject(new DOMException('Abgebrochen', 'AbortError'));
      if (signal && signal.aborted) return cancelled();
      const xhr = new XMLHttpRequest();
      const onAbort = () => xhr.abort();
      // Keine feste Obergrenze: ein Stück darf bei langsamer Leitung dauern, solange sich etwas bewegt
      let timer;
      const alive = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { reject(new ApiError(0, {})); xhr.abort(); }, STALL);
      };
      xhr.open(method, API + path);
      if (session) xhr.setRequestHeader('Authorization', `Guest ${session.session}`);
      const binary = body instanceof Uint8Array;
      if (body !== undefined) xhr.setRequestHeader('Content-Type', binary ? 'application/octet-stream' : 'application/json');
      xhr.upload.onprogress = (e) => {
        alive();
        if (onProgress) onProgress(e.loaded);
      };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch (_) { /* z. B. Fehlerseite des Proxys */ }
        if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data);
        else reject(new ApiError(xhr.status < 300 ? 0 : xhr.status, data || {}));
      };
      xhr.onerror = () => reject(new ApiError(0, {}));
      xhr.onabort = cancelled;
      xhr.onloadend = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal) signal.addEventListener('abort', onAbort);
      alive();
      xhr.send(body === undefined ? null : binary ? body : JSON.stringify(body));
    });
  }

  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const cancelled = () => { clearTimeout(timer); reject(new DOMException('Abgebrochen', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancelled); resolve(); }, ms);
    if (signal.aborted) cancelled(); else signal.addEventListener('abort', cancelled, { once: true });
  });

  // --- 1. Code ---

  $('step-code').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const code = $('code').value.replace(/[\s-]/g, '').toUpperCase();
    if (code.length !== 5) return error('code-error', 'Der Code hat 5 Zeichen.');
    error('code-error');
    $('code-button').disabled = true;
    try {
      session = null;
      session = await request('POST', 'redeem', { code });
      $('lifetime').replaceChildren(...session.lifetimes.map((s) => new Option(duration(s), s)));
      $('lifetime').value = Math.max(...session.lifetimes);
      pick(null);
      show('file');
    } catch (e) {
      error('code-error', e.message);
      $('code').focus();
    } finally {
      $('code-button').disabled = false;
    }
  });

  /** Sitzung weg oder Pass gesperrt: zurück zum Code. */
  function backToCode(message) {
    session = null;
    show('code');
    error('code-error', message);
  }

  // --- 2. Datei und Optionen ---

  function pick(chosen) {
    file = chosen;
    const tooBig = file && file.size > session.max_size;
    $('file-name').textContent = file ? file.name : 'Datei auswählen oder hierher ziehen';
    $('file-info').textContent = file ? size(file.size) : `Höchstens ${size(session.max_size)}`;
    error('file-error', tooBig ? `Die Datei ist zu groß (höchstens ${size(session.max_size)}).` : '');
    if (tooBig) file = null;
    $('options').hidden = !file;
    $('upload-button').disabled = !file;
  }

  $('file').addEventListener('change', () => {
    if ($('file').files.length) pick($('file').files[0]);
    $('file').value = ''; // dieselbe Datei noch einmal wählen können
  });

  const canDrop = () => !$('step-file').hidden;
  addEventListener('dragover', (ev) => {
    ev.preventDefault();
    if (canDrop()) document.body.classList.add('dragging');
  });
  addEventListener('dragleave', (ev) => {
    if (!ev.relatedTarget) document.body.classList.remove('dragging');
  });
  addEventListener('drop', (ev) => {
    ev.preventDefault();
    document.body.classList.remove('dragging');
    const files = ev.dataTransfer ? ev.dataTransfer.files : [];
    if (!canDrop() || !files.length) return;
    pick(files[0]);
    if (files.length > 1) error('file-error', 'Der Code gilt für eine Datei. Packe mehrere vorher in ein ZIP.');
  });

  // --- 3. Hochladen ---

  function progress(bytes, total) {
    const percent = total ? Math.min(100, Math.floor((bytes / total) * 100)) : 100;
    $('bar').style.width = `${percent}%`;
    $('progress').setAttribute('aria-valuenow', percent);
    $('upload-status').textContent = `${size(Math.min(bytes, file.size))} von ${size(file.size)} · ${percent} %`;
  }

  /** Führt fn aus und wiederholt bei vorübergehenden Fehlern; vor jeder Wiederholung läuft recover. */
  async function retrying(fn, signal, recover) {
    for (let tries = 0; ;) {
      try {
        if (tries && recover) await recover();
        return await fn();
      } catch (e) {
        if (!(e instanceof ApiError) || !e.retry || ++tries >= MAX_TRIES) throw e;
        $('upload-status').textContent = 'Verbindung unterbrochen – es geht gleich weiter …';
        await sleep(Math.min(15000, 500 * 2 ** tries), signal);
      }
    }
  }

  async function upload(options, signal) {
    const { CHUNK, TAG } = PurpleSend;
    const k = PurpleSend.random(32);
    const key = await PurpleSend.chunkKey(k);
    const count = PurpleSend.chunkCount(file.size);
    const total = PurpleSend.cipherSize(file.size);
    await retrying(() => request('POST', 'start', { size: file.size }, { signal }), signal);

    let received = 0;
    const askServer = async () => { received = (await request('GET', 'status', undefined, { signal })).received; };
    while (received < total) {
      await retrying(async () => {
        if (received >= total) return; // die Antwort auf das letzte Stück war verloren gegangen
        const index = received / (CHUNK + TAG);
        let plain;
        try {
          plain = await file.slice(index * CHUNK, (index + 1) * CHUNK).arrayBuffer();
        } catch (_) {
          throw new Error('Die Datei lässt sich nicht lesen. Wurde sie verschoben oder geändert?');
        }
        const cipher = await PurpleSend.encryptChunk(key, index, count, plain);
        const at = received;
        const answer = await request('PUT', `chunk?offset=${at}`, cipher,
          { signal, onProgress: (loaded) => progress(at + loaded, total) });
        received = answer.received;
      }, signal, askServer);
      progress(received, total);
    }

    $('upload-status').textContent = 'Link wird erstellt …';
    const meta = { v: 2, name: file.name, mime: file.type || 'application/octet-stream', size: file.size };
    const { sealed, fragment } = await PurpleSend.sealSend(k, meta, options.password);
    const send = await retrying(() => request('POST', 'finish',
      { ...sealed, lifetime: options.lifetime, max_downloads: options.maxDownloads }, { signal }), signal);
    return { url: `${location.origin}/send/s/${send.id}#${fragment}`, expires: send.expires };
  }

  $('step-file').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!file || abort) return;
    const options = {
      lifetime: Number($('lifetime').value),
      maxDownloads: $('downloads').value ? Number($('downloads').value) : null,
      password: $('pw').value,
    };
    abort = new AbortController();
    leaveWarning = true;
    error('file-error');
    $('upload-name').textContent = file.name;
    progress(0, 1);
    $('cancel').disabled = false;
    show('upload');
    // Sonst schläft das Handy ein und der Upload steht
    const wakeLock = navigator.wakeLock ? await navigator.wakeLock.request('screen').catch(() => null) : null;
    try {
      done(await upload(options, abort.signal), options);
    } catch (e) {
      leaveWarning = false;
      if (e.status === 401 || e.status === 403) return backToCode(e.message);
      show('file');
      if (e.name !== 'AbortError') error('file-error', e.message);
    } finally {
      abort = null;
      if (wakeLock) wakeLock.release().catch(() => {});
    }
  });

  $('cancel').addEventListener('click', () => {
    $('cancel').disabled = true;
    if (abort) abort.abort();
  });

  // --- 4. Link ---

  function done({ url, expires }, options) {
    $('done-name').textContent = `${file.name} ist hochgeladen`;
    $('link').value = url;
    const bits = [`Verfügbar bis ${new Date(expires * 1000).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' })}`];
    if (options.maxDownloads) bits.push(options.maxDownloads === 1 ? '1 Download' : `${options.maxDownloads} Downloads`);
    if (options.password) bits.push('mit Passwort');
    $('done-info').textContent = bits.join(' · ');
    $('share').hidden = !navigator.share;
    history.replaceState(null, '', location.pathname); // der Code ist verbraucht
    show('done');
  }

  $('link').addEventListener('focus', () => $('link').select());
  $('copy').addEventListener('click', async () => {
    let copied = true;
    try {
      await navigator.clipboard.writeText($('link').value);
    } catch (_) { // z. B. im eingebauten Browser mancher Apps
      $('link').focus();
      $('link').select();
      copied = document.execCommand('copy');
    }
    if (!copied) return; // der Link ist markiert und lässt sich von Hand kopieren
    leaveWarning = false;
    $('copy').textContent = 'Kopiert';
    setTimeout(() => { $('copy').textContent = 'Link kopieren'; }, 2000);
  });
  $('link').addEventListener('copy', () => { leaveWarning = false; });
  $('share').addEventListener('click', async () => {
    try {
      await navigator.share({ url: $('link').value });
      leaveWarning = false;
    } catch (_) { /* Teilen abgebrochen */ }
  });

  addEventListener('beforeunload', (ev) => {
    if (leaveWarning) ev.preventDefault();
  });

  // --- Start ---

  if (!window.crypto || !crypto.subtle || typeof PurpleSend === 'undefined') {
    $('code-button').disabled = true;
    error('code-error', 'Dieser Browser kann die Datei nicht verschlüsseln. Nimm bitte einen aktuellen Browser.');
  } else {
    $('code').value = location.hash.slice(1, 13);
    $(($('code').value ? 'code-button' : 'code')).focus();
  }
})();
