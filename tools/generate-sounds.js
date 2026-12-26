'use strict';

// Regenerates the three tiny in-app notification tones in public/sounds/.
// The shapes are the original Relay tones, baked to mono 16-bit PCM WAV at
// 44.1 kHz and peak-normalised to their documented dBFS levels.

const fs = require('node:fs');
const path = require('node:path');

const SAMPLE_RATE = 44100;
const OUT_DIR = path.join(__dirname, '..', 'public', 'sounds');

function dbToAmp(db) {
  return Math.pow(10, db / 20);
}

const MASTER = 0.9;

function sendSignal(t) {
  const peak = 0.45 / 1.25;
  const firstLength = 0.09;
  const secondLength = 0.17;
  let value = 0;
  if (t < firstLength) {
    const envelope = Math.pow(Math.max(0, Math.sin((Math.PI * t) / firstLength)), 0.7) * peak;
    value = envelope * (Math.sin(2 * Math.PI * 740 * t) + 0.25 * Math.sin(2 * Math.PI * 1480 * t));
  } else if (t < firstLength + secondLength) {
    const u = t - firstLength;
    const fadeIn = Math.min(1, u / 0.004);
    const fadeOut = Math.max(0, Math.min(1, (secondLength - u) / 0.012));
    const envelope = Math.exp(-14 * u) * fadeIn * fadeOut * peak;
    value = envelope * (Math.sin(2 * Math.PI * 1108.7 * u) + 0.25 * Math.sin(2 * Math.PI * 2217.4 * u));
  }
  return value * MASTER;
}

function receivedSignal(t) {
  const peak = 0.32 / 1.47;
  const duration = 0.34;
  const attack = 1 - Math.exp(-300 * t);
  const fadeOut = Math.max(0, Math.min(1, (duration - t) / 0.012));
  const envelope = Math.exp(-11 * t) * attack * fadeOut * peak;
  return (
    envelope *
    (Math.sin(2 * Math.PI * 1568 * t) +
      0.35 * Math.sin(2 * Math.PI * 3136 * t) +
      0.12 * Math.sin(2 * Math.PI * 4704 * t)) *
    MASTER
  );
}

function reactionSignal(t) {
  const duration = 0.06;
  const attack = Math.min(1, t / 0.002);
  const fadeOut = Math.max(0, Math.min(1, (duration - t) / 0.008));
  const envelope = Math.exp(-38 * t) * attack * fadeOut * MASTER;
  return envelope * (Math.sin(2 * Math.PI * 2200 * t) + 0.15 * Math.sin(2 * Math.PI * 4400 * t));
}

const SOUNDS = [
  { name: 'send', duration: 0.26, dbfs: -7.9, signal: sendSignal },
  { name: 'received', duration: 0.34, dbfs: -10.8, signal: receivedSignal },
  { name: 'reaction', duration: 0.06, dbfs: -12.0, signal: reactionSignal },
];

function wavBuffer(samples) {
  const dataBytes = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    buffer.writeInt16LE(samples[i], 44 + i * 2);
  }
  return buffer;
}

function renderSound({ duration, dbfs, signal }) {
  const count = Math.round(SAMPLE_RATE * duration);
  const raw = new Float32Array(count);
  let max = 0;
  for (let i = 0; i < count; i += 1) {
    const value = signal(i / SAMPLE_RATE);
    raw[i] = value;
    if (Math.abs(value) > max) max = Math.abs(value);
  }
  const targetAmp = dbToAmp(dbfs);
  const scaled = new Int16Array(count);
  for (let i = 0; i < count; i += 1) {
    scaled[i] = Math.round((raw[i] / max) * targetAmp * 32767);
  }
  return wavBuffer(scaled);
}

if (require.main === module) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let total = 0;
  for (const sound of SOUNDS) {
    const buffer = renderSound(sound);
    const file = path.join(OUT_DIR, sound.name + '.wav');
    fs.writeFileSync(file, buffer);
    total += buffer.length;
    console.log(`${sound.name}.wav: ${buffer.length} bytes, ${sound.dbfs} dBFS target`);
  }
  console.log(`total: ${total} bytes`);
}

module.exports = { SAMPLE_RATE, SOUNDS, renderSound, dbToAmp };
