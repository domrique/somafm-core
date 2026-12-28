// Run with node --test scripts/test-playback.js. No live radio or browser needed.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const player = new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);

function setup() {
  let now = 0;
  const timers = new Map();
  const requests = [];
  const audio = Object.assign(new EventTarget(), {
    currentTime: 0, paused: true, readyState: 3,
    play() {
      this.paused = false;
      return new Promise((resolve, reject) => requests.push({ url: this.src, reject }));
    },
    pause() { this.paused = true; },
    removeAttribute() {},
    load() {},
  });
  const document = new EventTarget();
  document.getElementById = id => id === "audio-player" ? audio : new EventTarget();
  const context = vm.createContext({
    window: { location: { search: "" } }, URLSearchParams, navigator: {}, document, performance: { now: () => now },
    setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  player.runInContext(context);
  const run = code => vm.runInContext(code, context);
  run(`
    audioCtx = { state: "running" };
    updatePathDisplay = refreshStationHighlight = updateStatus = print = clearTvFocus =
      startIcyMetadata = stopMetadata = drawVisualizer = () => {};
    stations = ["first", "second"].map(id => ({
      id, name: id, source: "external", streamUrl: "https://test.invalid/" + id
    }));
  `);
  function tick(ms) {
    now += ms;
    run("checkPlaybackProgress()");
    for (const [fn, due] of timers) {
      if (due > now) continue;
      timers.delete(fn);
      fn();
    }
  }
  return { audio, requests, run, tick, emit: name => audio.dispatchEvent(new Event(name)) };
}

test("keep playing buffered data, reconnect once when the playback clock stops", async () => {
  const { audio, requests, run, tick, emit } = setup();
  await run("playStation(0)");
  emit("playing");
  emit("stalled");
  audio.currentTime = 5;
  tick(5000);
  assert.equal(requests.length, 1);
  audio.readyState = 2;
  emit("waiting");
  tick(3000);
  emit("stalled");
  tick(1000);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, requests[0].url);
  emit("playing");
  audio.currentTime = 1;
  tick(1000);
  assert.equal(run("streamState"), "ONLINE");
});

test("a suspended audio output never discards the connected station or buffer", async () => {
  const { audio, requests, run, tick, emit } = setup();
  await run("playStation(0)");
  emit("playing");
  run('audioCtx.state = "suspended"');
  tick(5000);
  tick(8000);
  assert.equal(run("visibleStreamState()"), "AUDIO HOLD");
  assert.equal(requests.length, 1);
  run('audioCtx.resume = async () => { audioCtx.state = "running"; }; wakeActiveOutput()');
  assert.equal(run("audioCtx.state"), "running");
  audio.currentTime = 1;
  tick(1000);
  assert.equal(run("visibleStreamState()"), "ONLINE");
});

test("a frozen clock with playable data gets a soft resume before a new connection", async () => {
  const { requests, run, tick, emit } = setup();
  await run("playStation(0)");
  emit("playing");
  const original = run("playAttempt");
  tick(4000);
  assert.equal(requests.length, 2);
  assert.equal(run("playAttempt"), original);
  emit("playing");
  tick(4000);
  assert.notEqual(run("playAttempt"), original);
});

test("incoming data during a short buffer underrun prevents a needless restart", async () => {
  const { audio, requests, run, tick, emit } = setup();
  await run("playStation(0)");
  emit("playing");
  audio.readyState = 2;
  emit("waiting");
  for (let i = 0; i < 7; i++) {
    emit("progress");
    tick(1000);
  }
  audio.readyState = 4;
  audio.currentTime = 1;
  emit("playing");
  tick(1000);
  assert.equal(requests.length, 1);
  assert.equal(run("streamState"), "ONLINE");
});

test("a trickle of bytes cannot keep an empty player waiting indefinitely", async () => {
  const { audio, requests, run, tick, emit } = setup();
  await run("playStation(0)");
  emit("playing");
  audio.readyState = 2;
  emit("waiting");
  for (let i = 0; i < 12; i++) {
    emit("progress");
    tick(1000);
  }
  assert.equal(requests.length, 2);
});

test("a pending connection times out and tries the backup; old rejections are harmless", async () => {
  const { requests, run, tick, emit } = setup();
  await run('stations[0].fallbackUrls = ["https://test.invalid/backup"]; playStation(0)');
  tick(7000);
  assert.equal(requests.length, 1);
  tick(1000);
  assert.equal(requests[1].url, "https://test.invalid/backup");
  await run("playStation(1)");
  emit("playing");
  requests[0].reject(new Error("old primary"));
  requests[1].reject(new Error("old backup"));
  await Promise.resolve();
  tick(2000);
  assert.equal(requests.length, 3);
  assert.equal(run("currentStreamUrl"), "https://test.invalid/second");
});

test("manual pause and stop cancel retries even during a connection failure", async () => {
  for (const command of ["pause", "stop"]) {
    const { audio, requests, run, tick, emit } = setup();
    await run("playStation(0)");
    audio.error = { code: 2 };
    audio.paused = true;
    emit("error");
    run(`handleCommand("${command}", false)`);
    tick(20000);
    assert.equal(requests.length, 1);
    assert.equal(run("streamState"), command === "pause" ? "PAUSED" : "OFFLINE");
  }
});

test("after a failed backup, wait before retrying the original station", async () => {
  const { audio, requests, run, tick, emit } = setup();
  await run('stations[0].fallbackUrls = ["https://test.invalid/backup"]; playStation(0)');
  audio.error = { code: 4 };
  emit("error");
  tick(0);
  assert.equal(requests[1].url, "https://test.invalid/backup");
  emit("error");
  tick(0);
  assert.equal(requests.length, 2);
  tick(3000);
  assert.equal(requests[2].url, requests[0].url);
});
