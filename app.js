'use strict';

// ?sim=1 replaces WebXR with a synthetic motion, to test from a desktop browser.
const SIM = new URLSearchParams(location.search).has('sim');
// Skip a pose if this many bytes are still waiting to be sent: a late pose is useless.
const MAX_BUFFERED_BYTES = 4096;
// Close code the server sends when a newer device replaces this one.
const CLOSE_REPLACED = 4000;
// Joystick: drag distance (CSS px) below which nothing moves, and at which speed is full.
const STICK_DEAD_PX = 12;
const STICK_FULL_PX = 120;
// Phone-space metres per second at full drag; Blender's Scale applies on top.
const STICK_MAX_SPEED = 1.5;
// Pinch zoom range, as a factor on the focal length the Blender camera started with.
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 20;

const linkEl = document.getElementById('link');
const trackingEl = document.getElementById('tracking');
const messageEl = document.getElementById('message');
const recBtn = document.getElementById('rec');
const recenterBtn = document.getElementById('recenter');
const stabilizerBtn = document.getElementById('stabilizer');
const modesEl = document.getElementById('modes');
const horizonBtn = document.getElementById('horizon');
const overlayEl = document.getElementById('overlay');
const viewEl = document.getElementById('view');

let ws = null;
let pc = null;
let xrSession = null;
let simTimer = null;
// Joystick state: the drag in progress, and the distance it has moved the
// camera so far, in WebXR space, added to every pose sent.
let drag = null;
let stickOffset = [0, 0, 0];
// Touch state while tracking: fingers down, the pinch in progress, and the zoom.
let active = false;
const pointers = new Map();
let pinch = null;
let zoom = 1;
// Stabilizer: on or off, the kind of smoothing, and whether the horizon is
// kept level. Blender does the smoothing; the page only says which. The
// choice is remembered on the phone.
const stab = { on: false, mode: 'smooth', horizon: false };
try {
  Object.assign(stab, JSON.parse(localStorage.getItem('arkam.stabilizer') || '{}'));
} catch {}

// -- Link to Blender -------------------------------------------------------

function connect() {
  // A copy of this page hosted over HTTPS reaches Blender with ?ws=ws://<LAN IP>:<port>/ws.
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(new URLSearchParams(location.search).get('ws') || `${scheme}//${location.host}/ws`);
  ws.onopen = () => {
    setIcon(linkEl, true, 'Blender');
    startVideo();
  };
  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.t === 'answer' && pc) pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
  };
  ws.onclose = (event) => {
    stopVideo();
    setIcon(linkEl, false, 'Blender');
    if (event.code === CLOSE_REPLACED) {
      // Reconnecting would kick the other device out again, and so on forever.
      messageEl.textContent = 'Another device took over Blender. Reload to reconnect.';
      return;
    }
    setTimeout(connect, 1000);
  };
}

// -- Camera view from Blender ----------------------------------------------
//
// Blender sends what its camera sees over WebRTC, which drops late or lost
// video instead of stalling like the WebSocket would. The offer and answer
// travel over the WebSocket. Without video in Blender it answers 'novideo'
// and the page keeps showing the phone's own camera.

async function startVideo() {
  stopVideo();
  if (!window.RTCPeerConnection) return;
  pc = new RTCPeerConnection();
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.ontrack = (event) => {
    // Show each frame as soon as it is decoded: a smooth but late view is worse.
    event.receiver.jitterBufferTarget = 0;
    viewEl.srcObject = new MediaStream([event.track]);
    // Chrome on Android does not autoplay a hidden video, so show it and
    // start it by hand.
    viewEl.hidden = false;
    viewEl.play().catch(() => {});
  };
  await pc.setLocalDescription(await pc.createOffer());
  send({ t: 'offer', sdp: pc.localDescription.sdp });
}

function stopVideo() {
  if (pc) pc.close();
  pc = null;
  viewEl.srcObject = null;
  viewEl.hidden = true;
}

function send(message) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function sendPose(position, orientation, lost) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
  send({
    t: 'pose',
    p: position.map((v, i) => +(v + stickOffset[i]).toFixed(5)),
    q: orientation.map((v) => +v.toFixed(6)),
    lost,
    z: +zoom.toFixed(4),
    ...(stab.on && { s: stab.mode, h: stab.horizon }),
  });
}

// -- UI --------------------------------------------------------------------

function setIcon(el, on, name) {
  el.classList.toggle('on', on);
  el.setAttribute('aria-label', `${name}: ${on ? 'on' : 'off'}`);
}

// The record button starts tracking and, pressed again, stops it.
function setActive(on) {
  active = on;
  recBtn.classList.toggle('on', on);
  recBtn.setAttribute('aria-label', on ? 'Stop tracking' : 'Start tracking');
  recenterBtn.hidden = !on;
  drag = null;
  stickOffset = [0, 0, 0];
  zoom = 1;
  pointers.clear();
  pinch = null;
  // While tracking, touches drive the camera instead of scrolling the page.
  overlayEl.classList.toggle('active', on);
  if (!on) {
    overlayEl.classList.remove('xr');
    setIcon(trackingEl, false, 'Tracking');
  }
}

function showStabilizer() {
  stabilizerBtn.classList.toggle('on', stab.on);
  stabilizerBtn.setAttribute('aria-pressed', stab.on);
  stabilizerBtn.setAttribute('aria-label', `Stabilizer: ${stab.on ? 'on' : 'off'}`);
  modesEl.hidden = !stab.on;
  for (const button of modesEl.querySelectorAll('[data-mode]')) {
    button.setAttribute('aria-pressed', button.dataset.mode === stab.mode);
  }
  horizonBtn.setAttribute('aria-pressed', stab.horizon);
  localStorage.setItem('arkam.stabilizer', JSON.stringify(stab));
}

// On while the phone knows where it is; off when ARCore lost it and only
// rotation reaches Blender.
function setTracking(ok) {
  setIcon(trackingEl, ok, 'Tracking');
}

// -- Joystick --------------------------------------------------------------
//
// No on-screen stick: while tracking, a drag anywhere outside the buttons
// works like one. The drag's distance from where the finger went down
// sets the speed, so the camera keeps moving while the finger is held there.
// Up and down move along the direction the phone looks, so tilting the phone
// and dragging up flies up or down; sideways strafes level with the ground.

// Rotate vector v by unit quaternion q = [x, y, z, w].
function rotate([x, y, z, w], [vx, vy, vz]) {
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [
    vx + w * tx + (y * tz - z * ty),
    vy + w * ty + (z * tx - x * tz),
    vz + w * tz + (x * ty - y * tx),
  ];
}

// Unit vector on the ground (WebXR XZ plane) the phone faces, same rule as
// pose.heading: looking almost straight down or up, use the top of the screen.
function groundForward(q) {
  const f = rotate(q, [0, 0, -1]);
  let [x, , z] = f;
  if (Math.hypot(x, z) < 0.1) {
    const u = rotate(q, [0, 1, 0]);
    const sign = f[1] > 0 ? -1 : 1;
    [x, z] = [sign * u[0], sign * u[2]];
  }
  const len = Math.hypot(x, z) || 1;
  return [x / len, z / len];
}

// Drag (in px) to a stick deflection in [-1, 1] per axis, with a dead zone and
// a squared response for fine control near the centre.
function deflection(dx, dy) {
  const d = Math.hypot(dx, dy);
  if (d < STICK_DEAD_PX) return [0, 0];
  const m = Math.min((d - STICK_DEAD_PX) / (STICK_FULL_PX - STICK_DEAD_PX), 1);
  const k = (m * m) / d;
  return [dx * k, dy * k];
}

function advanceStick(seconds, orientation) {
  if (!drag || !(seconds > 0)) return;
  const step = STICK_MAX_SPEED * Math.min(seconds, 0.1);
  // Screen y grows downwards; dragging up goes forward.
  const [sx, sy] = deflection(drag.x - drag.x0, drag.y - drag.y0);
  const look = rotate(orientation, [0, 0, -1]);
  const [fx, fz] = groundForward(orientation);
  // Right of forward on the ground, with WebXR's Y up.
  const [rx, rz] = [-fz, fx];
  stickOffset[0] += (sx * rx - sy * look[0]) * step;
  stickOffset[1] += -sy * look[1] * step;
  stickOffset[2] += (sx * rz - sy * look[2]) * step;
}

function fingerGap() {
  const [a, b] = pointers.values();
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// One finger drives the joystick; two fingers pinch to zoom the Blender
// camera (spread to zoom in). A pinch ends
// the drag, and the finger left after it does not start a new one.
overlayEl.addEventListener('pointerdown', (event) => {
  if (!active || event.target.closest('button')) return;
  overlayEl.setPointerCapture(event.pointerId);
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (pointers.size === 1) {
    drag = { id: event.pointerId, x0: event.clientX, y0: event.clientY, x: event.clientX, y: event.clientY };
  } else if (pointers.size === 2) {
    drag = null;
    pinch = { gap: Math.max(fingerGap(), 1), zoom };
  }
});

overlayEl.addEventListener('pointermove', (event) => {
  const finger = pointers.get(event.pointerId);
  if (!finger) return;
  finger.x = event.clientX;
  finger.y = event.clientY;
  if (drag && event.pointerId === drag.id) {
    drag.x = event.clientX;
    drag.y = event.clientY;
  }
  if (pinch && pointers.size === 2) {
    zoom = Math.min(Math.max(pinch.zoom * (fingerGap() / pinch.gap), ZOOM_MIN), ZOOM_MAX);
  }
});

for (const type of ['pointerup', 'pointercancel']) {
  overlayEl.addEventListener(type, (event) => {
    pointers.delete(event.pointerId);
    if (drag && event.pointerId === drag.id) drag = null;
    if (pointers.size < 2) pinch = null;
  });
}

// -- WebXR -----------------------------------------------------------------

async function checkSupport() {
  if (SIM) return null;
  if (!window.isSecureContext) {
    return 'This page is not a secure context, so WebXR is blocked. '
      + 'Open it over HTTPS or as http://localhost (adb reverse).';
  }
  if (!navigator.xr) {
    return 'This browser has no WebXR. Use Chrome on Android.';
  }
  if (!(await navigator.xr.isSessionSupported('immersive-ar'))) {
    return 'AR sessions are not supported on this device. '
      + 'Check that Google Play Services for AR is installed.';
  }
  return null;
}

async function startXR() {
  let session;
  try {
    session = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['dom-overlay'],
      domOverlay: { root: overlayEl },
    });
  } catch (err) {
    messageEl.textContent = `Could not start the AR session: ${err.message}`;
    return;
  }
  xrSession = session;
  session.addEventListener('end', () => {
    xrSession = null;
    send({ t: 'stop' });
    setActive(false);
  });

  try {
    // WebXR needs a render layer even though nothing is drawn: the phone
    // just shows the camera image.
    const gl = document.createElement('canvas').getContext('webgl', { xrCompatible: true });
    await session.updateRenderState({ baseLayer: new XRWebGLLayer(session, gl) });
    const space = await session.requestReferenceSpace('local');
    // Each session has its own origin: Blender starts again from the camera's home.
    send({ t: 'start' });

    let lastTime = null;
    const onFrame = (time, frame) => {
      session.requestAnimationFrame(onFrame);
      const seconds = lastTime === null ? 0 : (time - lastTime) / 1000;
      lastTime = time;
      const pose = frame.getViewerPose(space);
      if (!pose) {
        setTracking(false);
        return;
      }
      const p = pose.transform.position;
      const q = pose.transform.orientation;
      advanceStick(seconds, [q.x, q.y, q.z, q.w]);
      sendPose([p.x, p.y, p.z], [q.x, q.y, q.z, q.w], pose.emulatedPosition);
      setTracking(!pose.emulatedPosition);
    };
    session.requestAnimationFrame(onFrame);
  } catch (err) {
    messageEl.textContent = `AR session failed: ${err.message}`;
    session.end();
    return;
  }
  messageEl.textContent = '';
  setActive(true);
  overlayEl.classList.add('xr');
}

// -- Simulation ------------------------------------------------------------

function startSim() {
  send({ t: 'start' });
  const started = performance.now();
  let last = started;
  simTimer = setInterval(() => {
    const now = performance.now();
    // A 0.5 m circle on the floor plane, starting at the origin, with the
    // view swinging left and right.
    const angle = ((now - started) / 1000) * 0.8;
    const yaw = 0.3 * Math.sin(angle);
    const q = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
    advanceStick((now - last) / 1000, q);
    last = now;
    sendPose([0.5 * Math.cos(angle) - 0.5, 0, 0.5 * Math.sin(angle)], q, false);
    setTracking(true);
  }, 16);
  setActive(true);
}

// -- Wiring ----------------------------------------------------------------

recBtn.addEventListener('click', () => {
  if (!active) {
    if (SIM) startSim(); else startXR();
  } else if (xrSession) {
    xrSession.end();
  } else if (simTimer !== null) {
    clearInterval(simTimer);
    simTimer = null;
    send({ t: 'stop' });
    setActive(false);
  }
});

recenterBtn.addEventListener('click', () => send({ t: 'recenter' }));
stabilizerBtn.addEventListener('click', () => { stab.on = !stab.on; showStabilizer(); });
horizonBtn.addEventListener('click', () => { stab.horizon = !stab.horizon; showStabilizer(); });
for (const button of modesEl.querySelectorAll('[data-mode]')) {
  button.addEventListener('click', () => { stab.mode = button.dataset.mode; showStabilizer(); });
}
showStabilizer();

connect();
checkSupport().then((problem) => {
  if (problem) {
    messageEl.textContent = problem;
  } else {
    recBtn.disabled = false;
  }
});
