'use strict';
// Krypto von NetPurple Send, genutzt von der Download-Seite (send.js) und vom Gast-Upload (/files/).
// Beschreibung: siehe Kopf von purple_send.py; das Format der Chat-Dateien gleich in der App, send_crypto.dart.

const PurpleSend = (() => {
  const enc = new TextEncoder();

  function b64decode(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    s += '='.repeat((4 - (s.length % 4)) % 4);
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function b64encode(bytes) {
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  const random = (n) => crypto.getRandomValues(new Uint8Array(n));
  const b64url = (bytes) => b64encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  async function hmac(keyBytes, label) {
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(label)));
  }

  /** Ver- und Entschlüsseln sind bei CTR derselbe Vorgang. */
  async function aesCtr(keyBytes, iv, data) {
    const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-CTR', false, ['decrypt']);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CTR', counter: iv, length: 64 }, key, data));
  }

  /** Passwort -> {wrap, auth} (PBKDF2-HMAC-SHA512, 32 Byte, dann zwei HMAC-Ableitungen). */
  async function passwordKeys(password, saltB64, iterations) {
    const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const master = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-512', salt: b64decode(saltB64), iterations }, base, 256));
    return { wrap: await hmac(master, 'purple-send/wrap'), auth: await hmac(master, 'purple-send/auth') };
  }

  /**
   * Fragment -> Datei-Schlüssel k. Mit Passwort: "p" + base64url(k XOR wrap), also 44 Zeichen. Ohne Passwort sind es
   * 43 Zeichen, und auch die können mit "p" beginnen: darum zählt die Länge mit.
   */
  function fileKey(fragment, wrap) {
    fragment = fragment.replace(/=+$/, '');
    if (fragment.length === 44 && fragment.startsWith('p')) {
      if (!wrap) throw new Error('Passwort nötig');
      const wrapped = b64decode(fragment.slice(1));
      if (wrapped.length !== 32) throw new Error('Link unvollständig');
      return wrapped.map((b, i) => b ^ wrap[i]);
    }
    const k = b64decode(fragment);
    if (k.length !== 32) throw new Error('Link unvollständig');
    return k;
  }

  async function decryptMeta(k, metaB64, metaIvB64) {
    const metaKey = await hmac(k, 'purple-send/meta');
    const plain = await aesCtr(metaKey, b64decode(metaIvB64), b64decode(metaB64));
    return JSON.parse(new TextDecoder().decode(plain));
  }

  /** Chiffrat prüfen (SHA-256 aus dem Matrix-Event) und entschlüsseln. */
  async function decryptFile(k, meta, cipher) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', cipher));
    if (b64encode(hash).replace(/=+$/, '') !== meta.sha256.replace(/=+$/, '')) {
      throw new Error('Prüfsumme stimmt nicht – Datei beschädigt oder falscher Link');
    }
    return aesCtr(k, b64decode(meta.iv), cipher);
  }

  // --- Format v2 (Gast-Dateien): Stücke zu 8 MiB, jedes für sich mit AES-256-GCM verschlüsselt ---

  const CHUNK = 8 * 1024 * 1024;
  const TAG = 16;
  const chunkCount = (plainSize) => Math.max(1, Math.ceil(plainSize / CHUNK));
  const cipherSize = (plainSize) => plainSize + TAG * chunkCount(plainSize);

  async function chunkKey(k) {
    return crypto.subtle.importKey('raw', await hmac(k, 'purple-send/file-v2'), 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  /** Nummer und Gesamtzahl gehen in die Prüfung ein: vertauschte oder fehlende Stücke fallen auf. */
  function chunkParams(index, count) {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setUint32(8, index);
    const aad = new Uint8Array(8);
    new DataView(aad.buffer).setUint32(0, index);
    new DataView(aad.buffer).setUint32(4, count);
    return { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 };
  }

  const encryptChunk = async (key, index, count, plain) =>
    new Uint8Array(await crypto.subtle.encrypt(chunkParams(index, count), key, plain));

  async function decryptChunk(key, index, count, cipher) {
    try {
      return new Uint8Array(await crypto.subtle.decrypt(chunkParams(index, count), key, cipher));
    } catch (_) {
      throw new Error('Prüfung fehlgeschlagen – Datei beschädigt oder falscher Link');
    }
  }

  /** Metadaten verschlüsseln und den Schlüssel in den Link packen, mit Passwort zusätzlich eingewickelt. */
  async function sealSend(k, meta, password, iterations = 300000) {
    const metaIv = new Uint8Array(16);
    metaIv.set(random(8));
    const cipher = await aesCtr(await hmac(k, 'purple-send/meta'), metaIv, enc.encode(JSON.stringify(meta)));
    const sealed = { meta: b64encode(cipher), meta_iv: b64encode(metaIv), password: null };
    if (!password) return { sealed, fragment: b64url(k) };
    const salt = b64encode(random(16));
    const { wrap, auth } = await passwordKeys(password, salt, iterations);
    const hash = b64encode(new Uint8Array(await crypto.subtle.digest('SHA-256', auth)));
    return { sealed: { ...sealed, password: { salt, iterations, hash } }, fragment: `p${b64url(k.map((b, i) => b ^ wrap[i]))}` };
  }

  return {
    b64decode, b64encode, random, passwordKeys, fileKey, decryptMeta, decryptFile,
    CHUNK, TAG, chunkCount, cipherSize, chunkKey, encryptChunk, decryptChunk, sealSend,
  };
})();

if (typeof module !== 'undefined') module.exports = PurpleSend;
