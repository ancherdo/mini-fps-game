import * as THREE from "https://unpkg.com/three@0.160.0/build/three.module.js";


const socket = (() => {
  const handlers = {};
  let token = null;
  let roomCode = null;
  let connected = false;
  let pollTimer = null;
  let lastPing = null;

  function on(event, fn) { (handlers[event] ||= []).push(fn); }
  function emitLocal(event, data) { (handlers[event] || []).forEach(fn => { try { fn(data); } catch(e) { console.error(e); } }); }

  async function post(url, body) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
    return await res.json();
  }

  async function poll() {
    if (!token || !roomCode) return;
    try {
      const res = await post("/api/state", { token, code: roomCode, x: window.__netState?.x, z: window.__netState?.z, ry: window.__netState?.ry, pitch: window.__netState?.pitch });
      if (!res.ok) {
        if (res.error === "Игрок не найден." || res.error === "Комната не найдена.") {
          emitLocal("disconnect");
          stopPolling();
        }
        return;
      }
      connected = true;
      if (res.room) emitLocal("roomUpdate", res.room);
      if (res.state) emitLocal("gameState", res.state);
      if (Array.isArray(res.events)) {
        for (const ev of res.events) {
          if (ev.type) emitLocal(ev.type, ev);
        }
      }
    } catch (e) {
      // transient network error
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(poll, 50);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

  async function emit(name, data, cb) {
    try {
      if (name === "createRoom") {
        const res = await post("/api/create", data);
        if (res.ok) { token = res.playerId; roomCode = res.code; connected = true; startPolling(); }
        cb && cb(res);
        return;
      }
      if (name === "joinRoom") {
        const res = await post("/api/join", data);
        if (res.ok) { token = res.playerId; roomCode = res.code; connected = true; startPolling(); }
        cb && cb(res);
        return;
      }
      if (name === "state") {
        window.__netState = data || {};
        return;
      }
      if (name === "shoot") {
        if (!token || !roomCode) return;
        post("/api/shoot", { token, code: roomCode, dir: data.dir, origin: data.origin }).catch(() => {});
        return;
      }
      if (name === "pingCheck") {
        const t0 = performance.now();
        try {
          await fetch("/api/ping", { cache: "no-store" });
          cb && cb({ ok: true, t: Date.now(), rtt: Math.round(performance.now() - t0) });
        } catch (e) {
          cb && cb({ ok: false });
        }
        return;
      }
    } catch (e) {
      if (cb) cb({ ok: false, error: "Ошибка сети. Проверь, что сервер запущен." });
    }
  }

  window.addEventListener("beforeunload", () => {
    if (token && roomCode) {
      const blob = new Blob([JSON.stringify({ token, code: roomCode })], { type: "application/json" });
      navigator.sendBeacon("/api/leave", blob);
    }
  });

  return { on, emit };
})();


const lobby = document.getElementById("lobby");
const gameEl = document.getElementById("game");
const statusEl = document.getElementById("status");
const createBtn = document.getElementById("createBtn");
const joinBtn = document.getElementById("joinBtn");

const roomCodeTag = document.getElementById("roomCodeTag");
const playerCountEl = document.getElementById("playerCount");
const pingText = document.getElementById("pingText");
const scoreList = document.getElementById("scoreList");
const killFeed = document.getElementById("killFeed");
const hpFill = document.getElementById("hpFill");
const hpVal = document.getElementById("hpVal");
const centerMsg = document.getElementById("centerMsg");
const centerTitle = document.getElementById("centerTitle");
const centerText = document.getElementById("centerText");
const hitMarker = document.getElementById("hitMarker");
const damageFlash = document.getElementById("damageFlash");
const ammoVal = document.getElementById("ammoVal");

let myId = null;
let myRoomCode = null;
let latestState = null;
const playersMeta = new Map();
let audioCtx = null;

function ensureAudio() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) audioCtx = new AC();
  }
  if (audioCtx && audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
}

function playSound(type) {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  const out = audioCtx.createGain();
  out.connect(audioCtx.destination);

  if (type === "shot") {
    out.gain.setValueAtTime(0.22, t);
    out.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
    const osc = audioCtx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(140, t);
    osc.frequency.exponentialRampToValueAtTime(45, t + 0.08);
    const noise = makeNoiseBufferSource();
    const ng = audioCtx.createGain();
    ng.gain.setValueAtTime(0.35, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    noise.connect(ng).connect(out);
    osc.connect(out);
    osc.start(t); osc.stop(t + 0.18);
    noise.start(t); noise.stop(t + 0.13);
  } else if (type === "hit") {
    out.gain.setValueAtTime(0.18, t);
    out.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    const osc = audioCtx.createOscillator();
    osc.type = "square";
    osc.frequency.setValueAtTime(520, t);
    osc.frequency.exponentialRampToValueAtTime(220, t + 0.08);
    osc.connect(out);
    osc.start(t); osc.stop(t + 0.12);
  } else if (type === "kill") {
    out.gain.setValueAtTime(0.12, t);
    out.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
    const o1 = audioCtx.createOscillator();
    const o2 = audioCtx.createOscillator();
    o1.type = "triangle"; o2.type = "triangle";
    o1.frequency.setValueAtTime(520, t);
    o1.frequency.setValueAtTime(760, t + 0.08);
    o2.frequency.setValueAtTime(900, t + 0.1);
    o2.frequency.exponentialRampToValueAtTime(1200, t + 0.2);
    o1.connect(out); o2.connect(out);
    o1.start(t); o1.stop(t + 0.18);
    o2.start(t + 0.1); o2.stop(t + 0.32);
  } else if (type === "empty") {
    out.gain.setValueAtTime(0.12, t);
    out.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
    const osc = audioCtx.createOscillator();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(900, t);
    osc.connect(out);
    osc.start(t); osc.stop(t + 0.05);
  } else if (type === "reload") {
    out.gain.setValueAtTime(0.08, t);
    out.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
    const noise = makeNoiseBufferSource();
    const ng = audioCtx.createGain();
    ng.gain.setValueAtTime(0.2, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
    noise.connect(ng).connect(out);
    noise.start(t); noise.stop(t + 0.22);
  } else if (type === "step") {
    out.gain.setValueAtTime(0.04, t);
    out.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
    const noise = makeNoiseBufferSource();
    const ng = audioCtx.createGain();
    ng.gain.setValueAtTime(0.08, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
    noise.connect(ng).connect(out);
    noise.start(t); noise.stop(t + 0.07);
  }
}

function makeNoiseBufferSource() {
  const bufferSize = audioCtx.sampleRate * 0.2;
  const buffer = audioCtx.createBuffer(1, bufferSize, audioCtx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < bufferSize; i++) data[i] = Math.random() * 2 - 1;
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  return src;
}

function setStatus(msg, kind = "") {
  statusEl.textContent = msg;
  statusEl.className = "status " + kind;
}

function getCreatePayload() {
  return {
    name: document.getElementById("createName").value.trim() || "Player",
    password: document.getElementById("createPass").value,
  };
}
function getJoinPayload() {
  return {
    name: document.getElementById("joinName").value.trim() || "Player",
    code: document.getElementById("joinCode").value.trim().toUpperCase(),
    password: document.getElementById("joinPass").value,
  };
}

createBtn.addEventListener("click", () => {
  const payload = getCreatePayload();
  if (payload.password.trim().length < 3) return setStatus("Пароль должен быть минимум 3 символа.", "err");
  setStatus("Создаём комнату...");
  socket.emit("createRoom", payload, (res) => {
    if (!res || !res.ok) return setStatus((res && res.error) || "Ошибка создания комнаты.", "err");
    startGame(res);
  });
});

joinBtn.addEventListener("click", () => {
  const payload = getJoinPayload();
  if (!payload.code) return setStatus("Введи код комнаты.", "err");
  setStatus("Подключаемся...");
  socket.emit("joinRoom", payload, (res) => {
    if (!res || !res.ok) return setStatus((res && res.error) || "Ошибка входа.", "err");
    startGame(res);
  });
});

function startGame(res) {
  myId = res.playerId;
  myRoomCode = res.code;
  roomCodeTag.textContent = res.code;
  lobby.style.display = "none";
  gameEl.style.display = "block";
  centerTitle.textContent = "Комната " + res.code;
  centerText.textContent = isTouchMode
    ? "Управляй джойстиком слева и свайпом справа. Нажми ОГОНЬ, чтобы стрелять."
    : "Кликни по экрану или используй стрелки/мышь. Пробел — огонь, WASD — движение.";
  initThree();
  setupMobileControls();
  animate();
  setStatus("");
  try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch(e) {}
  window.focus();
  try { gameEl.focus(); } catch(e) {}
}

function setupMobileControls() {
  const mobile = document.getElementById("mobileControls");
  if (isTouchMode) mobile.style.display = "block";
  if (window.matchMedia("(max-width: 900px), (pointer: coarse)").matches) {
    mobile.style.display = "block";
    isTouchMode = true;
  }

  const joyZone = document.getElementById("joyZone");
  const joyBase = document.getElementById("joyBase");
  const joyStick = document.getElementById("joyStick");
  const lookZone = document.getElementById("lookZone");
  const btnFire = document.getElementById("btnFire");
  const btnAim = document.getElementById("btnAim");
  const btnReload = document.getElementById("btnReload");

  function resetJoy() {
    joyVec.x = 0; joyVec.y = 0;
    joyStick.style.transform = "translate(0px,0px)";
    joyTouchId = null;
  }
  joyZone.addEventListener("touchstart", (e) => {
    e.preventDefault(); ensureAudio(); started = true;
    const t = e.changedTouches[0];
    joyTouchId = t.identifier;
    const rect = joyBase.getBoundingClientRect();
    joyCenter = { x: rect.left + rect.width/2, y: rect.top + rect.height/2, r: rect.width/2 - 10 };
    updateJoy(t.clientX, t.clientY);
  }, { passive: false });
  joyZone.addEventListener("touchmove", (e) => {
    e.preventDefault();
    for (const t of e.changedTouches) {
      if (t.identifier === joyTouchId) updateJoy(t.clientX, t.clientY);
    }
  }, { passive: false });
  function endJoy(e){ for (const t of e.changedTouches) { if (t.identifier === joyTouchId) resetJoy(); } }
  joyZone.addEventListener("touchend", endJoy, { passive: false });
  joyZone.addEventListener("touchcancel", endJoy, { passive: false });
  function updateJoy(cx, cy) {
    const dx = cx - joyCenter.x;
    const dy = cy - joyCenter.y;
    const dist = Math.hypot(dx, dy);
    const max = joyCenter.r;
    const clamped = dist > max ? max / dist : 1;
    const jx = dx * clamped;
    const jy = dy * clamped;
    joyStick.style.transform = `translate(${jx}px, ${jy}px)`;
    joyVec.x = jx / max;
    joyVec.y = -(jy / max);
  }

  lookZone.addEventListener("touchstart", (e) => {
    e.preventDefault(); ensureAudio(); started = true; centerMsg.style.display = "none";
    const t = e.changedTouches[0];
    lookTouchId = t.identifier;
    lookLast = { x: t.clientX, y: t.clientY };
  }, { passive: false });
  lookZone.addEventListener("touchmove", (e) => {
    e.preventDefault();
    for (const t of e.changedTouches) {
      if (t.identifier === lookTouchId && lookLast) {
        const dx = t.clientX - lookLast.x;
        const dy = t.clientY - lookLast.y;
        lookLast = { x: t.clientX, y: t.clientY };
        const sens = 0.0042;
        yaw -= dx * sens;
        pitch -= dy * sens;
        const limit = Math.PI / 2 - 0.05;
        pitch = Math.max(-limit, Math.min(limit, pitch));
      }
    }
  }, { passive: false });
  function endLook(e){ for (const t of e.changedTouches) { if (t.identifier === lookTouchId) { lookTouchId = null; lookLast = null; } } }
  lookZone.addEventListener("touchend", endLook, { passive: false });
  lookZone.addEventListener("touchcancel", endLook, { passive: false });

  function bindHold(btn, onDown, onUp) {
    btn.addEventListener("touchstart", (e)=>{ e.preventDefault(); ensureAudio(); started=true; centerMsg.style.display="none"; onDown(); btn.classList.add("active"); }, {passive:false});
    btn.addEventListener("touchend", (e)=>{ e.preventDefault(); onUp(); btn.classList.remove("active"); }, {passive:false});
    btn.addEventListener("touchcancel", (e)=>{ e.preventDefault(); onUp(); btn.classList.remove("active"); }, {passive:false});
    btn.addEventListener("mousedown", (e)=>{ e.preventDefault(); onDown(); });
    btn.addEventListener("mouseup", (e)=>{ e.preventDefault(); onUp(); });
    btn.addEventListener("mouseleave", ()=>{ onUp(); btn.classList.remove("active"); });
  }

  bindHold(btnFire, ()=>{ fireHeld = true; tryShoot(); }, ()=>{ fireHeld = false; });
  bindHold(btnAim, ()=>{ aimHeld = true; ads = true; }, ()=>{ aimHeld = false; ads = false; });
  btnReload.addEventListener("touchstart", (e)=>{ e.preventDefault(); ensureAudio(); reload(); }, {passive:false});
  btnReload.addEventListener("click", (e)=>{ e.preventDefault(); reload(); });

  centerMsg.addEventListener("click", () => { ensureAudio(); started = true; if (isTouchMode) centerMsg.style.display = "none"; });
  centerMsg.addEventListener("touchstart", (e) => { ensureAudio(); started = true; if (isTouchMode) { e.preventDefault(); centerMsg.style.display = "none"; } }, {passive:false});
}

// ---------- Three.js / Game ----------
let scene, camera, renderer;
let yaw = 0;
let pitch = 0;
let pointerLocked = false;
const keys = new Set();
const clock = new THREE.Clock();
const world = { walls: [] };
const otherMeshes = new Map(); // id -> {group, targetPos, targetRy, lastSeen}
let muzzleFlash = null;
let gunGroup = null;
let recoil = 0;
let recoilVel = 0;
let bobTime = 0;
let ads = false;
let baseFov = 75;
let targetFov = 75;

const weapon = { ammo: 30, mag: 30, reserve: Infinity, reloading: false, nextFire: 0 };

const me = { x: 0, y: 1.6, z: 0, hp: 100, alive: true };

let isTouchMode = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);
let lookTouchId = null;
let lookLast = null;
let joyTouchId = null;
let joyCenter = null;
let joyVec = { x: 0, y: 0 }; // x: right, y: forward
let fireHeld = false;
let aimHeld = false;
let keyLookX = 0;
let keyLookY = 0;
let started = false;
let footstepTimer = 0;
let crosshairSpread = 0;
let spawnSynced = false;


function makeTexture(drawFn, size = 256) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d");
  drawFn(ctx, size);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function wallTexture() {
  return makeTexture((ctx, s) => {
    ctx.fillStyle = "#8f8a82";
    ctx.fillRect(0,0,s,s);
    for (let i=0;i<1200;i++){
      const v = 110 + Math.floor(Math.random()*50);
      ctx.fillStyle = `rgba(${v},${v-5},${v-10},0.25)`;
      ctx.fillRect(Math.random()*s, Math.random()*s, 2, 2);
    }
    // blocks
    ctx.strokeStyle = "rgba(40,35,30,0.25)";
    ctx.lineWidth = 6;
    for(let y=0;y<=s;y+=64){ ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(s,y); ctx.stroke(); }
    for(let row=0; row<s/64; row++){
      const offset = (row%2)*32;
      for(let x=-32;x<=s;x+=64){ ctx.beginPath(); ctx.moveTo(x+offset, row*64); ctx.lineTo(x+offset, row*64+64); ctx.stroke(); }
    }
  });
}

function crateTexture() {
  return makeTexture((ctx,s)=>{
    ctx.fillStyle = "#7a5a3f"; ctx.fillRect(0,0,s,s);
    for (let i=0;i<900;i++){
      const v = 90 + Math.floor(Math.random()*40);
      ctx.fillStyle = `rgba(${v},${v*0.7|0},${v*0.45|0},0.18)`;
      ctx.fillRect(Math.random()*s, Math.random()*s, 3, 2);
    }
    ctx.strokeStyle = "#4a3524"; ctx.lineWidth = 10;
    ctx.strokeRect(10,10,s-20,s-20);
    ctx.beginPath(); ctx.moveTo(10,10); ctx.lineTo(s-10,s-10); ctx.moveTo(s-10,10); ctx.lineTo(10,s-10); ctx.stroke();
    ctx.strokeStyle = "#9a7654"; ctx.lineWidth = 5;
    ctx.strokeRect(28,28,s-56,s-56);
  });
}

function floorTexture() {
  return makeTexture((ctx,s)=>{
    ctx.fillStyle = "#7a7a72"; ctx.fillRect(0,0,s,s);
    for(let i=0;i<2500;i++){
      const v = 90 + Math.floor(Math.random()*50);
      ctx.fillStyle = `rgba(${v},${v},${v-5},0.18)`;
      ctx.fillRect(Math.random()*s, Math.random()*s, 2, 2);
    }
    ctx.strokeStyle = "rgba(30,30,30,0.12)";
    for(let i=0;i<30;i++){
      ctx.beginPath();
      ctx.moveTo(Math.random()*s, Math.random()*s);
      ctx.lineTo(Math.random()*s, Math.random()*s);
      ctx.stroke();
    }
  });
}

function initThree() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x9fb2c7);
  scene.fog = new THREE.Fog(0x9fb2c7, 18, 85);

  camera = new THREE.PerspectiveCamera(baseFov, window.innerWidth / window.innerHeight, 0.08, 220);
  camera.position.set(0, 1.6, 0);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  gameEl.appendChild(renderer.domElement);

  const hemi = new THREE.HemisphereLight(0xddeeff, 0x6a6a55, 0.85);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xfff1d6, 1.1);
  sun.position.set(25, 40, 15);
  scene.add(sun);
  const fill = new THREE.DirectionalLight(0xbfd3ff, 0.25);
  fill.position.set(-20, 15, -10);
  scene.add(fill);

  // floor
  const fTex = floorTexture(); fTex.repeat.set(12,12);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(120, 120), new THREE.MeshStandardMaterial({ map: fTex, roughness: 1, metalness: 0.02 }));
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  const grid = new THREE.GridHelper(120, 60, 0x5a615a, 0x6a726a);
  grid.material.transparent = true; grid.material.opacity = 0.12;
  grid.position.y = 0.01;
  scene.add(grid);

  const wTex = wallTexture(); wTex.repeat.set(2,1);
  const cTex = crateTexture();

  // boundary walls
  addWall(0, 1.8, -25, 52, 3.6, 2, wTex, 2, 1);
  addWall(0, 1.8, 25, 52, 3.6, 2, wTex, 2, 1);
  addWall(-25, 1.8, 0, 2, 3.6, 52, wTex, 2, 1);
  addWall(25, 1.8, 0, 2, 3.6, 52, wTex, 2, 1);

  // map (more cover)
  addWall(0, 1.2, 0, 6, 2.4, 6, cTex, 1, 1);     // mid
  addWall(-10, 1.4, -8, 8, 2.8, 2, wTex, 2, 1);
  addWall(10, 1.4, 8, 8, 2.8, 2, wTex, 2, 1);
  addWall(-12, 1.4, 10, 2, 2.8, 8, wTex, 1, 2);
  addWall(12, 1.4, -10, 2, 2.8, 8, wTex, 1, 2);
  addWall(0, 1.4, -14, 10, 2.8, 2, wTex, 2, 1);
  addWall(0, 1.4, 14, 10, 2.8, 2, wTex, 2, 1);
  addWall(-18, 1.4, 0, 2, 2.8, 10, wTex, 1, 2);
  addWall(18, 1.4, 0, 2, 2.8, 10, wTex, 1, 2);
  addWall(-6, 1.0, 18, 4, 2.0, 4, cTex, 1, 1);
  addWall(6, 1.0, -18, 4, 2.0, 4, cTex, 1, 1);
  addWall(-16, 1.0, -16, 3, 2.0, 3, cTex, 1, 1);
  addWall(16, 1.0, 16, 3, 2.0, 3, cTex, 1, 1);
  addWall(0, 0.9, -5, 3, 1.8, 3, cTex, 1, 1);
  addWall(0, 0.9, 5, 3, 1.8, 3, cTex, 1, 1);

  buildWeapon();
  scene.add(camera);

  window.addEventListener("resize", onResize);
  document.addEventListener("mousemove", onMouseMove);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  gameEl.setAttribute('tabindex','0');
  gameEl.style.outline = 'none';
  gameEl.focus();
  gameEl.addEventListener('click', () => gameEl.focus());
  renderer.domElement.addEventListener("click", onCanvasClick);
  document.addEventListener("mousedown", onMouseDown);
  document.addEventListener("mouseup", onMouseUp);
  document.addEventListener("contextmenu", (e) => e.preventDefault());
  document.addEventListener("pointerlockchange", () => {
    pointerLocked = document.pointerLockElement === renderer.domElement;
    if (isTouchMode) { centerMsg.style.display = "none"; return; }
    if (pointerLocked) {
      centerMsg.style.display = "none";
    } else if (me.alive && started) {
      centerMsg.style.display = "block";
      centerTitle.textContent = "Пауза";
      centerText.textContent = "Кликни по экрану или используй стрелки/WASD. Esc — курсор.";
    } else if (me.alive) {
      centerMsg.style.display = "block";
    }
  });
}

function buildWeapon() {
  gunGroup = new THREE.Group();
  const matDark = new THREE.MeshStandardMaterial({ color: 0x2a2f35, roughness: 0.55, metalness: 0.35 });
  const matMetal = new THREE.MeshStandardMaterial({ color: 0x555b63, roughness: 0.35, metalness: 0.7 });
  const matWood = new THREE.MeshStandardMaterial({ color: 0x6b4a2f, roughness: 0.8, metalness: 0.05 });

  const body = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.14, 0.62), matDark);
  body.position.set(0.24, -0.27, -0.58);
  const top = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.06, 0.45), matDark);
  top.position.set(0.24, -0.18, -0.56);
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.03, 0.45, 10), matMetal);
  barrel.rotation.x = Math.PI / 2;
  barrel.position.set(0.24, -0.2, -1.02);
  const muzzle = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.025, 0.08, 10), matMetal);
  muzzle.rotation.x = Math.PI / 2;
  muzzle.position.set(0.24, -0.2, -1.26);
  const mag = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.28, 0.16), matDark);
  mag.position.set(0.24, -0.45, -0.52);
  mag.rotation.x = 0.25;
  const grip = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.2, 0.12), matWood);
  grip.position.set(0.24, -0.44, -0.35);
  grip.rotation.x = -0.2;
  const stock = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.14, 0.35), matWood);
  stock.position.set(0.24, -0.3, -0.18);
  const sight = new THREE.Mesh(new THREE.BoxGeometry(0.015, 0.04, 0.02), matMetal);
  sight.position.set(0.24, -0.14, -0.82);

  gunGroup.add(body, top, barrel, muzzle, mag, grip, stock, sight);

  // muzzle flash
  const flashGeo = new THREE.PlaneGeometry(0.22, 0.22);
  const flashMat = new THREE.MeshBasicMaterial({ color: 0xfff2a8, transparent: true, opacity: 0, depthWrite: false });
  muzzleFlash = new THREE.Mesh(flashGeo, flashMat);
  muzzleFlash.position.set(0.24, -0.2, -1.35);
  gunGroup.add(muzzleFlash);

  gunGroup.position.set(0, 0, 0);
  camera.add(gunGroup);
}

function addWall(x, y, z, w, h, d, tex, rx=1, ry=1) {
  const t = tex.clone();
  t.repeat.set(Math.max(1, (w+d)/6) * rx, Math.max(1, h/3) * ry);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.needsUpdate = true;
  const mat = new THREE.MeshStandardMaterial({ map: t, roughness: 0.95, metalness: 0.03 });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  mesh.position.set(x, y, z);
  scene.add(mesh);
  world.walls.push({ minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 });
}

function onResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
}

function normalizeCode(e) {
  const code = e.code || "";
  const k = (e.key || "").toLowerCase();
  if (code) return code;
  if (k === "w" || k === "?") return "KeyW";
  if (k === "a" || k === "?") return "KeyA";
  if (k === "s" || k === "?") return "KeyS";
  if (k === "d" || k === "?") return "KeyD";
  if (k === "r" || k === "?") return "KeyR";
  if (k === "e" || k === "?") return "KeyE";
  if (k === " ") return "Space";
  if (k === "arrowup") return "ArrowUp";
  if (k === "arrowdown") return "ArrowDown";
  if (k === "arrowleft") return "ArrowLeft";
  if (k === "arrowright") return "ArrowRight";
  return code;
}
function onKeyDown(e) {
  const code = normalizeCode(e);
  keys.add(code);
  ensureAudio();
  const moveKeys = ["KeyW","KeyA","KeyS","KeyD","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Space"];
  if (moveKeys.includes(code)) {
    started = true;
    if (!pointerLocked && !isTouchMode && me.alive) centerMsg.style.display = "none";
  }
  if (code === "KeyR" && !e.repeat) reload();
  if (code === "Space") { e.preventDefault(); if (!e.repeat) { fireHeld = true; tryShoot(); } else { fireHeld = true; } }
  if (code === "KeyE" && !e.repeat) { ads = !ads; aimHeld = ads; }
  if (["ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Space"].includes(code)) e.preventDefault();
}
function onKeyUp(e) {
  const code = normalizeCode(e);
  keys.delete(code);
  if (code === "Space") { fireHeld = false; }
}

function onMouseMove(e) {
  if (!pointerLocked || !me.alive) return;
  const sens = ads ? 0.0014 : 0.0022;
  yaw -= e.movementX * sens;
  pitch -= e.movementY * sens;
  const limit = Math.PI / 2 - 0.05;
  pitch = Math.max(-limit, Math.min(limit, pitch));
}

function onCanvasClick() {
  ensureAudio();
  started = true;
  if (isTouchMode) {
    centerMsg.style.display = "none";
    return;
  }
  if (!pointerLocked) {
    // try pointer lock (desktop mouse). If it fails or not needed, user can use arrows.
    try { renderer.domElement.requestPointerLock(); } catch (e) {}
    centerMsg.style.display = "none";
    return;
  }
  tryShoot();
}
function onMouseDown(e) {
  if (e.button === 2) ads = true;
}
function onMouseUp(e) {
  if (e.button === 2) ads = false;
}

function collides(x, z) {
  const r = 0.42;
  for (const w of world.walls) {
    if (x + r > w.minX && x - r < w.maxX && z + r > w.minZ && z - r < w.maxZ) return true;
  }
  return false;
}

function moveLocal(dt) {
  if (!me.alive) return;

  // Keyboard look (for laptop without mouse)
  const lookSpeed = 2.2 * dt;
  if (keys.has("ArrowLeft")) yaw += lookSpeed;
  if (keys.has("ArrowRight")) yaw -= lookSpeed;
  if (keys.has("ArrowUp")) pitch += lookSpeed * 0.8;
  if (keys.has("ArrowDown")) pitch -= lookSpeed * 0.8;
  const limit = Math.PI / 2 - 0.05;
  pitch = Math.max(-limit, Math.min(limit, pitch));

  const speed = (keys.has("ShiftLeft") || keys.has("ShiftRight")) ? 7.0 : (ads ? 3.2 : 4.6);
  let forward = 0, right = 0;
  if (keys.has("KeyW")) forward += 1;
  if (keys.has("KeyS")) forward -= 1;
  if (keys.has("KeyD")) right += 1;
  if (keys.has("KeyA")) right -= 1;
  // joystick
  forward += joyVec.y;
  right += joyVec.x;

  const len = Math.hypot(forward, right);
  const moving = len > 0.01;
  if (moving) {
    const k = len > 1 ? 1 / len : 1;
    forward *= k; right *= k;
  }
  const sin = Math.sin(yaw), cos = Math.cos(yaw);
  const dx = (forward * -sin + right * cos) * speed * dt;
  const dz = (forward * -cos - right * sin) * speed * dt;
  const nx = me.x + dx;
  const nz = me.z + dz;
  if (!collides(nx, me.z)) me.x = nx;
  if (!collides(me.x, nz)) me.z = nz;
  me.x = Math.max(-24, Math.min(24, me.x));
  me.z = Math.max(-24, Math.min(24, me.z));

  bobTime += dt * (moving ? (speed > 6 ? 10 : 7) : 1.5);
  const bobY = Math.sin(bobTime) * (moving ? 0.03 : 0.008);
  const bobX = Math.cos(bobTime * 0.5) * (moving ? 0.015 : 0.004);

  // footsteps
  if (moving) {
    footstepTimer -= dt;
    if (footstepTimer <= 0) {
      playSound("step");
      footstepTimer = (speed > 6 ? 0.34 : 0.48);
    }
  } else {
    footstepTimer = 0;
  }

  // crosshair spread
  const spreadTarget = (moving ? 10 : 0) + (ads ? -4 : 0) + (recoil * 8);
  crosshairSpread += (spreadTarget - crosshairSpread) * 0.15;
  const ch = document.getElementById("crosshair");
  if (ch) ch.style.transform = `translate(-50%,-50%) scale(${1 + crosshairSpread * 0.03})`;

  camera.position.set(me.x, 1.6 + bobY, me.z);
  camera.rotation.order = "YXZ";
  camera.rotation.y = yaw;
  camera.rotation.x = pitch + recoil * 0.012;

  if (gunGroup) {
    const targetX = (ads ? 0.06 : 0) - bobX;
    const targetY = (ads ? 0.03 : 0) - Math.abs(bobY) * 0.3 - recoil * 0.01;
    const targetZ = ads ? 0.12 : 0;
    gunGroup.position.x += (targetX - gunGroup.position.x) * 0.12;
    gunGroup.position.y += (targetY - gunGroup.position.y) * 0.12;
    gunGroup.position.z += (targetZ - gunGroup.position.z) * 0.12;
    gunGroup.rotation.x = -recoil * 0.04;
  }

  targetFov = ads ? 58 : 75;
  camera.fov += (targetFov - camera.fov) * 0.15;
  camera.updateProjectionMatrix();
}

let lastSent = 0;
function sendState(now) {
  if (!spawnSynced) return;
  if (now - lastSent < 50) return;
  lastSent = now;
  socket.emit("state", { x: me.x, z: me.z, ry: yaw, pitch });
}

function reload() {
  if (weapon.reloading || weapon.ammo === weapon.mag || !me.alive) return;
  weapon.reloading = true;
  playSound("reload");
  ammoVal.textContent = `... / ∞`;
  setTimeout(() => {
    weapon.ammo = weapon.mag;
    weapon.reloading = false;
    updateAmmoHud();
  }, 900);
}
function updateAmmoHud() {
  ammoVal.textContent = `${weapon.ammo} / ∞`;
}

function tryShoot() {
  if (!me.alive || weapon.reloading) return;
  const now = performance.now();
  if (now < weapon.nextFire) return;
  if (weapon.ammo <= 0) { playSound("empty"); reload(); return; }
  weapon.nextFire = now + 120;
  weapon.ammo -= 1;
  updateAmmoHud();

  const dir = new THREE.Vector3(0, 0, -1).applyEuler(camera.rotation).normalize();
  const origin = { x: camera.position.x, y: camera.position.y, z: camera.position.z };
  socket.emit("shoot", { dir: { x: dir.x, y: dir.y, z: dir.z }, origin });

  // recoil / visuals / sound
  recoil = Math.min(1.8, recoil + 0.35);
  recoilVel = 0;
  pitch -= 0.006;
  yaw += (Math.random() - 0.5) * 0.003;
  playSound("shot");
  showMuzzleFlash();
  if (weapon.ammo === 0) reload();
}

function showMuzzleFlash() {
  if (!muzzleFlash) return;
  muzzleFlash.material.opacity = 1;
  muzzleFlash.rotation.z = Math.random() * Math.PI;
  muzzleFlash.scale.setScalar(0.8 + Math.random() * 0.6);
  setTimeout(() => { muzzleFlash.material.opacity = 0; }, 35);
}

function ensureOtherPlayer(p) {
  if (otherMeshes.has(p.id)) return otherMeshes.get(p.id).group;
  const group = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: colorForId(p.id), roughness: 0.85, metalness: 0.05 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x2f343b, roughness: 0.9 });
  const skin = new THREE.MeshStandardMaterial({ color: 0xd8b28a, roughness: 0.9 });

  const legs = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.85, 0.28), dark);
  legs.position.y = 0.425;
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.7, 0.32), bodyMat);
  torso.position.y = 1.15;
  const shoulders = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.2, 0.3), bodyMat);
  shoulders.position.y = 1.42;
  const head = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.36, 0.34), skin);
  head.position.y = 1.75;
  const helmet = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.18, 0.36), dark);
  helmet.position.y = 1.9;
  const gun = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.1, 0.75), new THREE.MeshStandardMaterial({ color: 0x1f242b, roughness: 0.7, metalness: 0.3 }));
  gun.position.set(0.2, 1.2, -0.35);
  const armL = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.55, 0.14), bodyMat);
  armL.position.set(-0.38, 1.12, -0.05);
  armL.rotation.x = -0.5;
  const armR = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.55, 0.14), bodyMat);
  armR.position.set(0.34, 1.15, -0.15);
  armR.rotation.x = -0.9;

  group.add(legs, torso, shoulders, head, helmet, gun, armL, armR);

  const name = makeNameSprite(p.name || "Player");
  name.position.y = 2.35;
  group.add(name);
  group.userData.nameSprite = name;
  group.userData.name = p.name;

  scene.add(group);
  otherMeshes.set(p.id, { group, targetPos: new THREE.Vector3(p.x, 0, p.z), targetRy: p.ry || 0, hp: p.hp, alive: !!p.alive });
  return group;
}

function colorForId(id) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
  const hue = Math.abs(hash) % 360;
  return new THREE.Color(`hsl(${hue}, 35%, 38%)`);
}

function makeNameSprite(text) {
  const canvas = document.createElement("canvas");
  canvas.width = 256; canvas.height = 64;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0,0,256,64);
  ctx.fillStyle = "rgba(0,0,0,0.45)";
  ctx.fillRect(18, 12, 220, 40);
  ctx.strokeStyle = "rgba(255,255,255,0.12)";
  ctx.strokeRect(18,12,220,40);
  ctx.font = "bold 26px Segoe UI";
  ctx.fillStyle = "#f2f6fb";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text.slice(0, 16), 128, 33);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(2.0, 0.5, 1);
  return sprite;
}

function removeMissingPlayers(activeIds) {
  for (const [id, entry] of otherMeshes.entries()) {
    if (!activeIds.has(id)) {
      scene.remove(entry.group);
      otherMeshes.delete(id);
    }
  }
}

function updateFromState(state) {
  if (!state || !state.players) return;
  latestState = state;
  const active = new Set();
  let meServer = null;
  for (const p of state.players) {
    playersMeta.set(p.id, { name: p.name, kills: p.kills, deaths: p.deaths, hp: p.hp, alive: p.alive });
    if (p.id === myId) { meServer = p; continue; }
    active.add(p.id);
    ensureOtherPlayer(p);
    const entry = otherMeshes.get(p.id);
    entry.targetPos.set(p.x, 0, p.z);
    entry.targetRy = p.ry || 0;
    entry.hp = p.hp;
    entry.alive = !!p.alive;
  }
  removeMissingPlayers(active);
  if (meServer) {
    me.hp = meServer.hp;
    const wasAlive = me.alive;
    me.alive = !!meServer.alive;
    if (meServer.alive) {
      if (!spawnSynced) {
        me.x = meServer.x; me.z = meServer.z;
        yaw = meServer.ry || 0;
        pitch = meServer.pitch || 0;
        spawnSynced = true;
      } else {
        const dx = meServer.x - me.x;
        const dz = meServer.z - me.z;
        if (Math.hypot(dx, dz) > 3.5) { me.x = meServer.x; me.z = meServer.z; }
      }
      if (!wasAlive) {
        // respawned handled by event too, but keep safe
      }
    } else {
      camera.position.set(meServer.x, 1.6, meServer.z);
    }
    hpVal.textContent = String(Math.max(0, me.hp));
    hpFill.style.width = Math.max(0, me.hp) + "%";
    if (!me.alive) {
      centerMsg.style.display = "block";
      centerTitle.textContent = "Ты погиб";
      centerText.textContent = "Респавн через пару секунд...";
      if (document.pointerLockElement) document.exitPointerLock();
    } else if (!pointerLocked) {
      // keep pause/start message
    }
  }
  renderScoreboard();
}

function renderScoreboard() {
  const players = Array.from(playersMeta.entries()).map(([id, p]) => ({ id, ...p }));
  players.sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
  playerCountEl.textContent = `Игроков: ${players.length}/6`;
  scoreList.innerHTML = players.map(p => {
    const meClass = p.id === myId ? "me" : "";
    const dead = p.alive ? "" : " ☠";
    return `<div class="scoreRow ${meClass}"><span>${escapeHtml(p.name)}${dead}</span><span>${p.kills} / ${p.deaths}</span></div>`;
  }).join("");
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function addKillFeed(text) {
  const el = document.createElement("div");
  el.className = "kill";
  el.textContent = text;
  killFeed.prepend(el);
  while (killFeed.children.length > 5) killFeed.removeChild(killFeed.lastChild);
  setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity .5s"; setTimeout(() => el.remove(), 600); }, 3500);
}

function showHitMarker() {
  hitMarker.style.opacity = "1";
  hitMarker.style.transform = "translate(-50%,-50%) scale(1.1)";
  setTimeout(() => { hitMarker.style.opacity = "0"; hitMarker.style.transform = "translate(-50%,-50%) scale(1)"; }, 90);
}
function showDamageFlash() {
  damageFlash.style.opacity = "1";
  setTimeout(() => { damageFlash.style.opacity = "0"; }, 140);
}

// Socket events
socket.on("roomUpdate", (room) => {
  if (!room) return;
  roomCodeTag.textContent = room.code || myRoomCode || "-----";
  playerCountEl.textContent = `Игроков: ${room.players.length}/6`;
  for (const p of room.players) {
    const prev = playersMeta.get(p.id) || {};
    playersMeta.set(p.id, { ...prev, name: p.name, kills: p.kills, deaths: p.deaths, hp: p.hp, alive: p.alive });
  }
  renderScoreboard();
});

socket.on("gameState", (state) => { updateFromState(state); });

socket.on("shot", (evt) => {
  if (!evt) return;
  if (evt.origin && evt.dir) spawnTracer(evt.origin, evt.dir);
  if (evt.shooterId === myId && evt.hit) { showHitMarker(); playSound("hit"); }
  if (evt.hit && evt.targetId === myId && evt.shooterId !== myId) { showDamageFlash(); }
  // play remote shot sound quietly
  if (evt.shooterId !== myId && myId) {
    // distance-based volume simple: just a softer shot
    // reuse shot sound at lower gain by quick hack: play normal (ok for prototype)
    // keep quiet by not calling; tracer is enough
  }
});

socket.on("kill", (evt) => {
  if (!evt) return;
  const head = evt.head ? " (хедшот)" : "";
  addKillFeed(`${evt.killer} убил ${evt.victim}${head}`);
  if (evt.killer && evt.killer === (playersMeta.get(myId)?.name)) playSound("kill");
});

socket.on("respawn", (info) => {
  if (!info) return;
  if (info.id === myId) {
    me.x = info.x; me.y = info.y; me.z = info.z; me.hp = 100; me.alive = true;
    pitch = 0; yaw = 0; recoil = 0;
    weapon.ammo = weapon.mag; weapon.reloading = false; updateAmmoHud();
    camera.position.set(me.x, 1.6, me.z);
    centerTitle.textContent = "Ты возродился";
    centerText.textContent = "Кликни по экрану, чтобы продолжить.";
    centerMsg.style.display = "block";
  }
});

socket.on("disconnect", () => {
  centerMsg.style.display = "block";
  centerTitle.textContent = "Соединение потеряно";
  centerText.textContent = "Обнови страницу и подключись к комнате снова.";
});

function spawnTracer(origin, dir) {
  const start = new THREE.Vector3(origin.x, origin.y, origin.z);
  const direction = new THREE.Vector3(dir.x, dir.y, dir.z).normalize();
  // offset start a bit forward so it doesn't clip camera
  start.add(direction.clone().multiplyScalar(0.6));
  const end = start.clone().add(direction.clone().multiplyScalar(45));
  const geo = new THREE.BufferGeometry().setFromPoints([start, end]);
  const mat = new THREE.LineBasicMaterial({ color: 0xffe8a3, transparent: true, opacity: 0.75 });
  const line = new THREE.Line(geo, mat);
  scene.add(line);
  setTimeout(() => { scene.remove(line); geo.dispose(); mat.dispose(); }, 55);
}

// ping
setInterval(() => {
  const t0 = performance.now();
  socket.emit("pingCheck", () => {
    const ms = Math.round(performance.now() - t0);
    pingText.textContent = `Пинг: ${ms} ms`;
  });
}, 2000);

window.__game = {
  getState: () => ({ x: me.x, y: me.y, z: me.z, yaw, pitch, hp: me.hp, alive: me.alive, started, pointerLocked, isTouchMode, keys: Array.from(keys) }),
};

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);

  // recoil recovery
  recoil = Math.max(0, recoil - dt * 4.5);

  // auto fire (mobile/space hold)
  if (fireHeld && me.alive && started) {
    tryShoot();
  }

  // interpolate other players
  for (const [id, entry] of otherMeshes.entries()) {
    entry.group.position.lerp(entry.targetPos, 0.18);
    const cur = entry.group.rotation.y;
    let diff = entry.targetRy - cur;
    diff = ((diff + Math.PI) % (Math.PI * 2)) - Math.PI;
    if (diff < -Math.PI) diff += Math.PI * 2;
    entry.group.rotation.y = cur + diff * 0.18;
    entry.group.visible = !!entry.alive;
  }

  if (me.alive) moveLocal(dt);
  sendState(performance.now());
  renderer.render(scene, camera);
}
