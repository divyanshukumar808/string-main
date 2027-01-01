import { WIDTH, NOTES, HandTracker, Instrument } from './instrument.js';
import { Synth } from './synth.js';
import { Renderer } from './render.js';
import { RUNAWAY, layout } from './songs.js';

const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const $ = id => document.getElementById(id);
const canvas = $('stage');
const renderer = new Renderer(canvas);
const instrument = new Instrument();
const tracker = new HandTracker();
const synth = new Synth();

let video = null, landmarker = null, cursor = null;
let freeScale = NOTES; // what hand-drawn strings snap to outside a song preset
let guide = null; // { steps, at } while a song's play-along is running
let lastVideoTime = -1, busy = false, frames = 0, fpsSince = 0;
document.fonts.load('italic 300 26px Fraunces').catch(() => {}); // for the canvas labels

const name = string => instrument.sounding(string).note.name;

function handle(events, t) {
  for (const e of events) {
    switch (e.type) {
      case 'string': renderer.say(`${name(e.string)} string`); break;
      case 'too-short': renderer.say('Too short to hold'); break;
      case 'removed': renderer.say('Oldest string removed'); break;
      case 'range': renderer.say(`Range ${instrument.range.join(' to ')}`); break;
      case 'bend': synth.bend(instrument.sounding(e.string)); break;
      case 'grab': case 'retune': renderer.say(`${name(e.string)} string`); break;
      case 'pluck':
      {
        // A guide step can say what its string plays this time (the octave drop).
        const step = guide?.steps[guide.at], hit = step && e.string.label === step.label;
        const played = { ...e, string: instrument.sounding(hit && step.note ? { ...e.string, note: step.note } : e.string) };
        synth.pluck(played, WIDTH);
        renderer.pluck(played, t);
        if (hit) {
          guide.at = (guide.at + 1) % guide.steps.length;
          renderer.next = guide.steps[guide.at].label;
        }
      }
        break;
    }
  }
}

// Send the newest camera frame to the tracker, one at a time: if it falls
// behind, frames are skipped rather than queued.
async function track(t) {
  if (busy || video.readyState < 2 || video.currentTime === lastVideoTime) return;
  busy = true;
  lastVideoTime = video.currentTime;
  try {
    const frame = await createImageBitmap(video);
    landmarker.postMessage({ frame, t }, [frame]);
  } catch (err) { busy = false; console.warn('Camera frame skipped', err); }
}

function tracked({ data: { landmarks, t } }) {
  busy = false;
  if (!landmarks) return;
  frames++;
  // The only place where mirroring happens.
  const hands = landmarks.map(lm => lm.map(p => ({ x: (1 - p.x) * WIDTH, y: p.y * renderer.height })));
  handle(tracker.update(hands, t), t);
  handle(instrument.update(tracker.hands, t), t);
}

function loop() {
  requestAnimationFrame(loop); // first, so an error in one frame can't freeze the app
  const t = performance.now();
  if (video) track(t);
  else frames++;
  if (t - fpsSince > 1000) {
    renderer.fps = Math.round((frames * 1000) / (t - fpsSince));
    frames = 0;
    fpsSince = t;
  }
  renderer.draw({ video, hands: tracker.hands, instrument, cursor, t });
}

const aspect = () => (video ? video.videoWidth / video.videoHeight : 16 / 9);

function begin() {
  synth.loadPiano().then(() => renderer.say('Piano ready'), err => {
    console.warn('Piano recordings did not load', err);
    renderer.say('Piano unavailable, using plucked strings');
  });
  document.body.classList.add('playing');
  renderer.resize(aspect());
  fpsSince = performance.now();
  requestAnimationFrame(loop);
}

function loadTracker() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./tracker-worker.js', import.meta.url));
    worker.onerror = e => reject(new Error(e.message || 'the hand tracker did not load.'));
    worker.onmessage = ({ data }) => {
      if (data.failed) { worker.terminate(); return reject(new Error(data.failed)); }
      worker.onmessage = tracked;
      worker.onerror = e => { busy = false; console.error('Hand tracker error', e.message); };
      resolve(worker);
    };
    worker.postMessage({ init: { cdn: CDN, model: MODEL } });
  });
}

function explain(err) {
  if (err.name === 'NotAllowedError') return 'Camera access was blocked. Allow it for this page in your browser settings, then try again.';
  if (err.name === 'NotFoundError') return 'No camera found. Connect one, or play with the mouse.';
  if (err.name === 'NotReadableError') return 'The camera is in use by another app. Close that app, then try again.';
  return `Couldn’t start hand tracking: ${err.message}`;
}

async function startCamera() {
  const buttons = [$('camera'), $('mouse')];
  buttons.forEach(b => (b.disabled = true));
  let stream;
  try {
    const audio = synth.start(); // must begin inside the click
    if (!navigator.mediaDevices) throw new Error('open this page through http://localhost, not as a file.');
    $('status').textContent = 'Waiting for the camera…';
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 }, facingMode: 'user' },
    });
    $('status').textContent = 'Loading the hand tracker (first time is slower)…';
    const el = Object.assign(document.createElement('video'), { srcObject: stream, muted: true, playsInline: true });
    [landmarker] = await Promise.all([loadTracker(), el.play(), audio]);
    video = el;
    video.addEventListener('resize', () => renderer.resize(aspect()));
    pointerInput();
    begin();
  } catch (err) {
    console.error(err);
    stream?.getTracks().forEach(track => track.stop());
    $('status').textContent = explain(err);
    buttons.forEach(b => (b.disabled = false));
  }
}

// The mouse works alongside hands: drag to stretch a string, sweep across it to play.
function pointerInput() {
  let last = null, anchor = null, held = null, sliding = false;
  const at = e => {
    const r = canvas.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * WIDTH, y: ((e.clientY - r.top) / r.height) * renderer.height };
  };
  canvas.addEventListener('pointerdown', e => {
    const p = at(e);
    held = instrument.locked ? null : instrument.endNear(p, 28); // on a string end: drag it to retune
    sliding = !held && instrument.onSlider(p) && !instrument.slider.held;
    if (instrument.locked && !sliding) return;
    canvas.setPointerCapture(e.pointerId);
    if (sliding) return handle(instrument.slide(p.x));
    if (held) return handle([instrument.hold(held.string)]);
    anchor = p;
    instrument.stretch(anchor, anchor);
  });
  canvas.addEventListener('pointermove', e => {
    const t = performance.now();
    cursor = at(e);
    if (sliding) handle(instrument.slide(cursor.x));
    else if (held) handle(instrument.moveEnd(held.string, held.end, cursor), t);
    else if (anchor) instrument.stretch(anchor, cursor);
    else if (last) handle(instrument.sweep('mouse', last.p, cursor, t - last.t, t), t);
    last = { p: cursor, t };
  });
  const up = () => {
    if (sliding) { sliding = false; instrument.dropSlider(); return; }
    if (held) { handle(instrument.letGo(held.string, 'mouse', performance.now())); held = null; return; }
    if (!anchor) return;
    anchor = null;
    handle(instrument.release(performance.now()));
  };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('pointerleave', () => { cursor = last = null; });
}

async function startMouse() {
  pointerInput();
  await synth.start();
  begin();
}

const actions = {
  undo() { const s = instrument.undo(); if (s) renderer.say(`${name(s)} string removed`); },
  clear() { instrument.clear(); instrument.scale = freeScale; renderer.clear(); guide = renderer.next = null; renderer.say('Cleared'); },
  key() {
    freeScale = freeScale === NOTES ? RUNAWAY.scale : NOTES;
    if (!instrument.locked) instrument.scale = freeScale;
    renderer.say(freeScale === NOTES ? 'New strings: C D E♭ G A♭' : 'New strings: E major');
  },
  camera() { renderer.showCamera = !renderer.showCamera; },
  slider() {
    instrument.sliderShown = !instrument.sliderShown;
    renderer.say(instrument.sliderShown ? 'Slider shown' : `Slider hidden, range ${instrument.range.join(' to ')}`);
  },
  look() { renderer.nextLook(); },
  sound() {
    synth.sound = synth.sound === 'piano' ? 'string' : 'piano';
    renderer.say(synth.sound === 'string' ? 'Sound: plucked string' : synth.pianoReady ? 'Sound: piano' : 'Sound: piano (still loading)');
  },
  song() {
    instrument.clear();
    renderer.clear();
    for (const s of layout(RUNAWAY, renderer.height)) instrument.add(s.a, s.b, s.note);
    instrument.scale = RUNAWAY.scale;
    instrument.locked = true; // playing a song: pinching can't add strings by accident
    guide = { steps: RUNAWAY.guide, at: 0 };
    renderer.next = guide.steps[0].label;
    renderer.say(`${RUNAWAY.title}: play the string that pulses`);
  },
  save() {
    canvas.toBlob(blob => {
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: 'air-strings.png' });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      renderer.say('Picture saved');
    });
  },
};
for (const [id, name] of [['undo', 'undo'], ['clear', 'clear'], ['song', 'song'], ['key', 'key'], ['sound', 'sound'], ['look', 'look'], ['camera-toggle', 'camera'], ['slider-toggle', 'slider'], ['save', 'save']]) $(id).addEventListener('click', actions[name]);
const keys = { z: actions.undo, c: actions.clear, r: actions.song, k: actions.key, p: actions.sound, l: actions.look, v: actions.camera, h: actions.slider, s: actions.save, d() { renderer.debug = !renderer.debug; } };
addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey || !document.body.classList.contains('playing')) return;
  keys[e.key.toLowerCase()]?.();
});
addEventListener('resize', () => renderer.resize(aspect()));
$('camera').addEventListener('click', startCamera);
$('mouse').addEventListener('click', startMouse);
