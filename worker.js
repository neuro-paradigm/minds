// The MINDS page and its backend on Cloudflare: setup steps are in README.md.
//
//   browser --> this Worker --(MINDS login)--> api.neuroparadigm.in/<model>/score
//
// Cloudflare secrets:
//   MINDS_USER, MINDS_PASS   the login of the live models. It never reaches the browser. Until both are set,
//                            the page opens but every model shows as unreachable.
//   RUN_PASS                 the password for running a model. Everyone can look around; without this password
//                            nobody can run anything, also not while it is not set.
//   PAGE_USER, PAGE_PASS     optional: a login for opening the page. With neither, the page is open to everyone.
//
// The live services have one call, POST /score, with a flat result. The page was made for the laptop servers
// (/hub/info, /api/v1/analyze, /predict). SERVICES translates between the two.
import sample from './schizoeye_sample.json';

const MAX_UPLOAD = 100 * 1000 * 1000;   // Cloudflare's own limit on the Free and Pro plans
const POSE = '/pose/1.5.0/';   // these files never change: a new version gets a new folder
const NOT_LIVE = 'The MRI model is not on the live server yet.';

// ---------------------------------------------------------------- live result -> what the page draws
// The live services join lists into 'a; b' text; some builds send the list itself.
const listed = v => Array.isArray(v) ? v : String(v || '').split('; ').filter(Boolean);

function paceResult(out) {
  return { ...out, warnings: listed(out.warnings) };
}

function skeletalResult(out) {
  return {
    ...out,
    input: { frames: out.frames, fps: out.fps, fps_source: out.fps_source },
    input_meta: { windows_analyzed: out.windows_analyzed, ood_score: out.ood_score },
    result_stability: { consistency: out.result_consistency },
    // Only the names of the reduced pairs are sent, not their coordination values.
    bilateral_asymmetry: listed(out.flagged_asymmetry).map(pair => ({ pair, status: 'reduced' })),
  };
}

function eyeResult(out) {
  const found = listed(out.top_features).map(part => /^(.*) \(([+-]?\d+(?:\.\d+)?) SD\)$/.exec(part)).filter(Boolean);
  return {
    ...out,
    bands: { no_refer_below: out.no_refer_below, refer_at_or_above: out.refer_at_or_above },
    top_features: found.map(m => ({ label: m[1], std_dev_from_typical: Number(m[2]) })),
    ood_features: listed(out.ood_features),
  };
}

function schizoResult(out) {
  // The build now live nests the two probabilities under "prediction"; dgx/schizoeye/api.py has them at the top.
  const p = out.prediction && typeof out.prediction === 'object' ? out.prediction : out;
  return {
    ...out,
    class_probabilities: { Healthy: p.healthy_probability, Schizophrenia: p.schizophrenia_probability },
    missing_features: listed(out.missing_features),
  };
}

function depressionResult(out) {
  return { ...out, warnings: listed(out.warnings) };
}

// path prefix -> the page's name for the model, the path it posts to, and the translation of the result
const SERVICES = {
  'gait-pace': { name: 'gait_pace', post: '/api/v1/analyze', result: paceResult,
    inputs: { accept: ['.npy', '.json', '.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v'], training_fps: 60 } },
  'gait-skeletal': { name: 'gait_skeletal', post: '/api/v1/analyze', result: skeletalResult },
  'asd-eye': { name: 'asd_eye', post: '/api/v1/analyze', result: eyeResult },
  'schizoeye': { name: 'schizoeye', post: '/predict', result: schizoResult },
  'depression-speech': { name: 'depression_speech', post: '/predict', result: depressionResult },
};

// ---------------------------------------------------------------- calls to the live services
class LiveError extends Error {}   // the live side gave no usable answer; the text is shown in the page

function parse(text) {
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : {};
  } catch { return {}; }
}

function problem(status, service) {
  return status === 401 ? 'The MINDS server refused the login stored for this page. Set MINDS_USER and MINDS_PASS again.'
    : `${service} on the MINDS server answered HTTP ${status}.`;
}

async function live(env, method, path, { headers = {}, ...init } = {}) {
  const missing = ['MINDS_USER', 'MINDS_PASS'].filter(name => !env[name]);   // the page still opens; only the models are off
  if (missing.length) throw new LiveError(`The models are not connected right now: ${missing.join(' and ')} is not set in Cloudflare.`);
  try {
    const res = await fetch(env.MINDS_URL + path, {
      method, redirect: 'manual', ...init,
      headers: { ...headers, Authorization: 'Basic ' + base64(`${env.MINDS_USER}:${env.MINDS_PASS}`) },
    });
    return { status: res.status, text: await res.text() };
  } catch (e) {
    console.error(`${method} ${path}: ${e.name}: ${e.message}`);
    throw new LiveError(e.name === 'TimeoutError' ? 'The MINDS server did not answer in time.' : 'Cannot reach the MINDS server.');
  }
}

const states = new Map();   // service -> { until, status, error }. The page asks every 15 s; 'ready' is kept for a minute.

async function stateOf(env, service) {
  const known = states.get(service);
  if (known && Date.now() < known.until) return known;
  const get = path => live(env, 'GET', `/${service}${path}`, { signal: AbortSignal.timeout(10000) });
  let status = 'ready', error = null;
  const asked = await get('/health/status'), info = parse(asked.text);
  if (asked.status === 200 && ['ready', 'loading', 'error'].includes(info.status)) {
    status = info.status; error = info.error ?? null;
  } else {   // older builds have no /health/status: a greeting means the service is up
    const hi = await get('/health/hi');
    if (hi.status !== 200 || !hi.text.startsWith('Hello')) throw new LiveError(problem(hi.status, service));
  }
  const state = { until: Date.now() + (status === 'ready' ? 60000 : 5000), status, error };
  states.set(service, state);
  return state;
}

const formPart = (boundary, name, value, filename) =>
  `--${boundary}\r\nContent-Disposition: form-data; name="${name}"`
  + (filename ? `; filename="${filename}"\r\nContent-Type: application/json` : '') + `\r\n\r\n${value}\r\n`;

async function score(request, env, service) {
  const started = Date.now(), reqId = 'page-' + crypto.randomUUID();
  let type = request.headers.get('Content-Type') || '', body;
  const boundary = /boundary="?([^";]+)/.exec(type);
  if (boundary) {
    // The page's own form, passed on as it arrives with the request id put in front. It is not held in memory:
    // a walking video can be close to the 128 MB a Worker has.
    const size = Number(request.headers.get('Content-Length'));
    if (!size) return json(411, { detail: 'The upload has no length.' });
    if (size > MAX_UPLOAD) return json(413, { detail: 'The upload is over 100 MB.' });
    const first = new TextEncoder().encode(formPart(boundary[1], 'reqId', reqId));
    const { readable, writable } = new FixedLengthStream(first.length + size);
    (async () => {
      const writer = writable.getWriter();
      await writer.write(first);
      writer.releaseLock();
      await request.body.pipeTo(writable);
    })().catch(e => console.error(`upload to ${service} stopped: ${e.message}`));   // the fetch below fails too
    body = readable;
  } else {   // SchizoEye: the page sends JSON, the live service takes it as a file in a form
    const limit = crypto.randomUUID();
    body = formPart(limit, 'reqId', reqId) + formPart(limit, 'features', await request.text(), 'features.json') + `--${limit}--\r\n`;
    type = `multipart/form-data; boundary=${limit}`;
  }
  const { status, text } = await live(env, 'POST', `/${service}/score`, { body, headers: { 'Content-Type': type } });
  const answer = parse(text);
  if (status !== 200 || !answer.output || typeof answer.output !== 'object') {
    states.delete(service);
    throw new LiveError(String(answer.error || problem(status, service)));
  }
  return json(200, { seconds: Math.round((Date.now() - started) / 100) / 10, ...SERVICES[service].result(answer.output) });
}

// ---------------------------------------------------------------- speech to text
// Whisper on Cloudflare itself, so the voice goes to no other company; Cloudflare says that it keeps no recordings.
const MAX_SPEECH = 1100 * 1000;   // the page sends 30 s at a time at most: 960 KB as 16 kHz mono WAV

async function transcribe(request, env) {
  if (!env.AI) return json(503, { detail: 'Speech to text is not set up here. Type it instead.' });
  const size = Number(request.headers.get('Content-Length'));
  if (!size) return json(411, { detail: 'The recording has no length.' });
  if (size > MAX_SPEECH) return json(413, { detail: 'The recording is too long for one part.' });
  const audio = new Uint8Array(await request.arrayBuffer()).toBase64();
  try {
    const { text } = await env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio, language: 'en', vad_filter: true });
    return json(200, { text: String(text || '').trim() });
  } catch (e) {
    console.error(`speech to text: ${e.message}`);
    throw new LiveError(/allocation|neurons/i.test(e.message) ? 'Speech to text is used up for today. Type it instead.' : 'The speech could not be typed out.');
  }
}

// ---------------------------------------------------------------- the page's side
const json = (status, data) => Response.json(data, { status });
const base64 = text => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

async function same(given, expected) {   // takes equally long however much of it is right
  // Hashing first gives both sides one length, which timingSafeEqual needs.
  const hash = text => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return crypto.subtle.timingSafeEqual(...await Promise.all([hash(given), hash(expected)]));
}

const loggedIn = (request, env) =>
  same(request.headers.get('Authorization') || '', 'Basic ' + base64(`${env.PAGE_USER}:${env.PAGE_PASS}`));

// ---------------------------------------------------------------- the password for running a model
// The right password gets the browser a cookie: the time it ends, signed with the password. Nothing is stored
// here, page scripts cannot read it, and changing RUN_PASS ends every cookie at once.
const OPEN_FOR = 3600 * 1000;   // one hour
const NO_PASSWORD = 'Running the models is locked: no password has been set yet (RUN_PASS in Cloudflare).';

async function sign(env, until) {
  const bytes = text => new TextEncoder().encode(text);
  const key = await crypto.subtle.importKey('raw', bytes(env.RUN_PASS), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes(`run until ${until}`)))].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function mayRun(request, env) {
  const [, until, signature] = /(?:^|;\s*)run=(\d{1,15})\.([0-9a-f]{64})(?:;|$)/.exec(request.headers.get('Cookie') || '') || [];
  const left = Number(until) - Date.now();   // more than OPEN_FOR: from when it was longer (a minute's grace, clocks differ)
  return left > 0 && left <= OPEN_FOR + 60000 && same(signature, await sign(env, until));
}

async function unlock(request, env, url) {
  if (env.TRIES) {   // guessing: ten tries a minute from one address
    const { success } = await env.TRIES.limit({ key: request.headers.get('CF-Connecting-IP') || 'local' });
    if (!success) return json(429, { detail: 'Too many tries. Wait a minute, then try again.' });
  }
  if (!(Number(request.headers.get('Content-Length')) <= 2000)) return json(413, { detail: 'That is too long for a password.' });
  const { password } = parse(await request.text());
  if (typeof password !== 'string' || !await same(password, env.RUN_PASS)) return json(401, { detail: 'That password is not right.', locked: true });
  const until = Date.now() + OPEN_FOR, res = json(200, { unlocked: true });
  res.headers.set('Set-Cookie', `run=${until}.${await sign(env, until)}; Path=/; HttpOnly; SameSite=Strict${url.protocol === 'https:' ? '; Secure' : ''}`);
  return res;
}

async function route(request, env, url) {
  const get = request.method === 'GET', path = url.pathname;
  if (get && (path === '/' || path === '/index.html')) return env.ASSETS.fetch(new Request(new URL('/', url)));
  if (get && path.startsWith(POSE)) return env.ASSETS.fetch(request);   // the live camera's body tracker
  if (get && path === '/healthz') return new Response('ok\n');   // tells the page that this address is its gateway

  if (path === '/unlock' && (get || request.method === 'POST')) {
    if (!env.RUN_PASS) return json(503, { detail: NO_PASSWORD });
    return get ? json(200, { unlocked: await mayRun(request, env) }) : unlock(request, env, url);
  }

  const [, service, rest] = /^\/([^/]+)(\/.*)$/.exec(path) || [];
  if (service === 'asd-mri') {
    return rest === '/hub/info' ? json(200, { service: 'asd_mri', status: 'not_deployed', error: NOT_LIVE }) : json(404, { detail: NOT_LIVE });
  }
  const model = Object.hasOwn(SERVICES, service || '') && SERVICES[service];
  if (model && get && rest === '/hub/info') {
    const { status, error } = await stateOf(env, service);
    return json(200, { service: model.name, status, error, inputs: model.inputs });
  }
  if (get && path === '/schizoeye/sample') return json(200, sample);
  if (get && path === '/schizoeye/features') return json(200, { features: Object.keys(sample.features) });
  const speech = path === '/depression-speech/transcribe';
  if (model && request.method === 'POST' && (rest === model.post || speech)) {
    if (!env.RUN_PASS) return json(503, { detail: NO_PASSWORD });
    if (!await mayRun(request, env)) return json(401, { detail: 'Enter the password to run the models.', locked: true });
    return speech ? transcribe(request, env) : score(request, env, service);
  }
  return json(404, { detail: `Nothing at ${path}.` });
}

async function answer(request, env) {
  const url = new URL(request.url), local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol === 'http:' && !local) {   // before asking for a login, so it is never sent unencrypted
    url.protocol = 'https:';
    return new Response(null, { status: 301, headers: { Location: url.href } });
  }
  const open = !env.PAGE_USER && !env.PAGE_PASS;   // only one of the two is a mistake, not an open page
  if (!open && !(env.PAGE_USER && env.PAGE_PASS)) return new Response('This page is not set up yet.\n', { status: 503 });
  if (!open && !await loggedIn(request, env)) {
    return new Response('Login needed.\n', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="MINDS", charset="UTF-8"' } });
  }
  // Requests that other web sites start in a visitor's browser: refuse those.
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return json(403, { detail: 'Only this page can use this address.' });
  try {
    return await route(request, env, url);
  } catch (e) {
    if (e instanceof LiveError) return json(502, { detail: e.message });
    console.error(e.stack);
    return json(500, { detail: 'Something went wrong in the page\'s backend.' });
  }
}

export default {
  async fetch(request, env) {
    const made = await answer(request, env), res = new Response(made.body, made);   // a copy: its headers can be changed
    const fixed = [200, 304].includes(made.status) && new URL(request.url).pathname.startsWith(POSE);
    res.headers.set('Cache-Control', fixed ? 'public, max-age=31536000, immutable' : 'no-store');
    res.headers.set('Strict-Transport-Security', 'max-age=31536000');
    res.headers.set('X-Content-Type-Options', 'nosniff');
    res.headers.set('X-Frame-Options', 'DENY');
    res.headers.set('Referrer-Policy', 'no-referrer');
    return res;
  },
};
