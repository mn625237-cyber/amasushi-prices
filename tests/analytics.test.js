const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const APP_ID = '1:972743740267:web:24eb04cf828b545a41da2e';
const state = {
  verifyCalls: [],
  verifyOptions: [],
  rejectToken: false,
  alreadyConsumed: false,
  appId: APP_ID,
  documents: new Map(),
  transactionCount: 0
};
const fakeApp = {};

const db = {
  collection(collectionName) {
    return {
      doc(documentId) {
        return { path: `${collectionName}/${documentId}`, collectionName, documentId };
      }
    };
  },
  async runTransaction(callback) {
    state.transactionCount++;
    const pending = new Map();
    const transaction = {
      async get(ref) {
        const document = state.documents.get(ref.path);
        return { exists: Boolean(document), data: () => document };
      },
      create(ref, document) {
        if (state.documents.has(ref.path)) throw new Error('already-exists');
        pending.set(ref.path, document);
      },
      set(ref, document) { pending.set(ref.path, document); }
    };
    const result = await callback(transaction);
    for (const [path, document] of pending) state.documents.set(path, document);
    return result;
  }
};

const fakeModules = {
  'firebase-admin/app': {
    cert: credentials => credentials,
    getApps: () => [],
    initializeApp: () => fakeApp
  },
  'firebase-admin/app-check': {
    getAppCheck(app) {
      assert.equal(app, fakeApp);
      return {
        async verifyToken(token, options) {
          state.verifyCalls.push(token);
          state.verifyOptions.push(options);
          if (state.rejectToken) throw new Error('invalid token');
          return { appId: state.appId, alreadyConsumed: state.alreadyConsumed };
        }
      };
    }
  },
  'firebase-admin/firestore': {
    FieldValue: { serverTimestamp: () => ({ operation: 'serverTimestamp' }) },
    getFirestore(app) {
      assert.equal(app, fakeApp);
      return db;
    }
  }
};

const originalModuleLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (fakeModules[request]) return fakeModules[request];
  return originalModuleLoad.call(this, request, parent, isMain);
};
process.env.FIREBASE_CREDENTIALS = JSON.stringify({ project_id: 'test-project' });
const handler = require('../api/analytics');
Module._load = originalModuleLoad;

function makeRequest(body, overrides = {}) {
  return {
    method: 'POST',
    headers: {
      origin: 'https://amasushi-prices.vercel.app',
      'content-type': 'application/json',
      'x-timestamp': String(Date.now()),
      'x-firebase-appcheck': 'limited-use-test-token',
      'x-forwarded-for': '203.0.113.20'
    },
    body,
    ...overrides
  };
}

function makeResponse() {
  return {
    headers: {},
    statusCode: 200,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    end() { this.ended = true; return this; }
  };
}

async function invoke(request) {
  const response = makeResponse();
  await handler(request, response);
  return response;
}

function eventId(index = 1) {
  return `event-${String(index).padStart(20, '0')}`;
}

function visitBody(id = eventId()) {
  return { type: 'visit', eventId: id, device: 'mobile', browser: 'Chrome', os: 'Android 14 · Samsung' };
}

function reset() {
  state.verifyCalls.length = 0;
  state.verifyOptions.length = 0;
  state.rejectToken = false;
  state.alreadyConsumed = false;
  state.appId = APP_ID;
  state.documents.clear();
  state.transactionCount = 0;
}

test.beforeEach(reset);

test('stores only server timestamp and validated visit metadata', async () => {
  const response = await invoke(makeRequest(visitBody()));

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { success: true });
  assert.deepEqual(state.verifyOptions, [undefined]);
  assert.deepEqual(state.documents.get(`amasushi_visits/${eventId()}`), {
    timestamp: { operation: 'serverTimestamp' },
    device: 'mobile',
    browser: 'Chrome',
    os: 'Android 14 · Samsung'
  });
  assert.equal([...state.documents.keys()].some(path => path.startsWith('api_request_controls/')), true);
  assert.doesNotMatch(JSON.stringify([...state.documents.values()]), /limited-use-test-token|query/);
});

test('stores a search timestamp and never accepts or persists search text', async () => {
  const response = await invoke(makeRequest({ type: 'search', eventId: eventId(2) }));

  assert.equal(response.statusCode, 200);
  assert.deepEqual(state.documents.get(`amasushi_searches/${eventId(2)}`), {
    timestamp: { operation: 'serverTimestamp' }
  });
  assert.doesNotMatch(JSON.stringify([...state.documents.values()]), /query|search text/);
});

test('rejects search text and unexpected analytics fields', async () => {
  const response = await invoke(makeRequest({ type: 'search', eventId: eventId(3), query: 'private search text' }));

  assert.equal(response.statusCode, 400);
  assert.equal(state.transactionCount, 0);
  assert.equal(state.verifyCalls.length, 0);
});

test('is idempotent when the same event id is retried with a fresh App Check token', async () => {
  const first = await invoke(makeRequest(visitBody(eventId(4))));
  const second = await invoke(makeRequest(visitBody(eventId(4)), {
    headers: { ...makeRequest(visitBody()).headers, 'x-firebase-appcheck': 'fresh-limited-use-token' }
  }));

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.body, { success: true, duplicate: true });
  assert.equal([...state.documents.keys()].filter(path => path.startsWith('amasushi_visits/')).length, 1);
});

test('rate limits visit writes per IP and returns Retry-After', async () => {
  const responses = [];
  for (let index = 1; index <= 16; index++) {
    const request = makeRequest(visitBody(eventId(index)), {
      headers: { ...makeRequest(visitBody()).headers, 'x-firebase-appcheck': `token-${index}` }
    });
    responses.push(await invoke(request));
  }

  assert.equal(responses.slice(0, 15).every(response => response.statusCode === 200), true);
  assert.equal(responses[15].statusCode, 429);
  assert.equal(responses[15].body.error, 'rate_limited');
  assert.ok(responses[15].headers['Retry-After']);
  assert.equal([...state.documents.keys()].filter(path => path.startsWith('amasushi_visits/')).length, 15);
});

test('verifies App Check tokens without consuming them (no replay protection)', async () => {
  state.alreadyConsumed = true;
  const response = await invoke(makeRequest(visitBody()));

  assert.equal(response.statusCode, 200);
  assert.deepEqual(state.verifyOptions, [undefined]);
});

test('rejects malformed tokens, wrong app ids, origins, methods, and missing Vercel IP context', async t => {
  await t.test('missing token', async () => {
    const request = makeRequest(visitBody());
    delete request.headers['x-firebase-appcheck'];
    const response = await invoke(request);
    assert.equal(response.statusCode, 401);
  });

  await t.test('wrong app id', async () => {
    state.appId = 'different-app';
    const response = await invoke(makeRequest(visitBody()));
    assert.equal(response.statusCode, 401);
    state.appId = APP_ID;
  });

  await t.test('unapproved origin', async () => {
    const request = makeRequest(visitBody());
    request.headers.origin = 'https://preview.example.vercel.app';
    const response = await invoke(request);
    assert.equal(response.statusCode, 403);
  });

  await t.test('preview deployment origin from VERCEL_URL', async () => {
    const previous = process.env.VERCEL_URL;
    process.env.VERCEL_URL = 'amasushi-prices-abc123-mn625237-cybers-projects.vercel.app';
    try {
      const request = makeRequest(visitBody(eventId(9)));
      request.headers.origin = `https://${process.env.VERCEL_URL}`;
      const response = await invoke(request);
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['Access-Control-Allow-Origin'], request.headers.origin);
    } finally {
      if (previous === undefined) delete process.env.VERCEL_URL;
      else process.env.VERCEL_URL = previous;
    }
  });

  await t.test('unsupported method', async () => {
    const response = await invoke(makeRequest(visitBody(), { method: 'GET' }));
    assert.equal(response.statusCode, 405);
  });

  await t.test('no client IP', async () => {
    const request = makeRequest(visitBody());
    delete request.headers['x-forwarded-for'];
    const response = await invoke(request);
    assert.equal(response.statusCode, 503);
  });
});
