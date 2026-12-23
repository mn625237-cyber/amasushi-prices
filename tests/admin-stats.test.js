const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const ADMIN_UID = 'jmarGOcrLfd0ryIk2fS3mgltqC73';
const state = {
  verifiedTokens: [],
  tokenUid: ADMIN_UID,
  rejectToken: false,
  failCounts: false,
  counts: {
    visitsAll: 1042,
    visitsToday: 8,
    mobileVisits: 721,
    searchesToday: 36
  },
  countQueries: [],
  documentQueries: [],
  recentDocs: []
};

function makeQuery(collectionName, filters = [], sort = null, queryLimit = null) {
  return {
    where(field, operator, value) {
      return makeQuery(collectionName, [...filters, { field, operator, value }], sort, queryLimit);
    },
    orderBy(field, direction) {
      return makeQuery(collectionName, filters, { field, direction }, queryLimit);
    },
    limit(value) {
      return makeQuery(collectionName, filters, sort, value);
    },
    count() {
      return {
        async get() {
          state.countQueries.push({ collectionName, filters });
          if (state.failCounts) throw new Error('Firestore unavailable');
          let count = 0;
          if (collectionName === 'amasushi_visits' && filters.length === 0) count = state.counts.visitsAll;
          else if (collectionName === 'amasushi_visits' && filters[0]?.field === 'timestamp') count = state.counts.visitsToday;
          else if (collectionName === 'amasushi_visits' && filters[0]?.field === 'device') count = state.counts.mobileVisits;
          else if (collectionName === 'amasushi_searches') count = state.counts.searchesToday;
          return { data: () => ({ count }) };
        }
      };
    },
    async get() {
      state.documentQueries.push({ collectionName, filters, sort, queryLimit });
      return { docs: state.recentDocs.slice(0, queryLimit || state.recentDocs.length) };
    }
  };
}

const fakeApp = {};
const fakeModules = {
  'firebase-admin/app': {
    cert: credentials => credentials,
    getApps: () => [],
    initializeApp: () => fakeApp
  },
  'firebase-admin/auth': {
    getAuth(app) {
      assert.equal(app, fakeApp);
      return {
        async verifyIdToken(token, checkRevoked) {
          state.verifiedTokens.push({ token, checkRevoked });
          if (state.rejectToken) throw new Error('invalid token');
          return { uid: state.tokenUid };
        }
      };
    }
  },
  'firebase-admin/firestore': {
    getFirestore(app) {
      assert.equal(app, fakeApp);
      return {
        collection(name) { return makeQuery(name); }
      };
    }
  }
};

const originalModuleLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (fakeModules[request]) return fakeModules[request];
  return originalModuleLoad.call(this, request, parent, isMain);
};
process.env.FIREBASE_CREDENTIALS = JSON.stringify({ project_id: 'test-project' });
const handler = require('../api/admin-stats');
Module._load = originalModuleLoad;

function makeRequest(overrides = {}) {
  return {
    method: 'GET',
    headers: {
      origin: 'https://amasushi-prices.vercel.app',
      authorization: 'Bearer valid-admin-token',
      'x-day-start-ms': String(Date.now() - 60 * 60 * 1000)
    },
    ...overrides
  };
}

function makeResponse() {
  return {
    headers: {},
    statusCode: null,
    body: null,
    ended: false,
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

function reset() {
  state.verifiedTokens.length = 0;
  state.tokenUid = ADMIN_UID;
  state.rejectToken = false;
  state.failCounts = false;
  state.countQueries.length = 0;
  state.documentQueries.length = 0;
  state.recentDocs = [
    { data: () => ({
      os: 'Android', browser: 'Chrome', device: 'mobile',
      timestamp: { toDate: () => new Date('2026-12-23T00:00:00.000Z') }
    }) },
    { data: () => ({ os: 'Windows', browser: 'Edge', device: 'desktop', timestamp: null }) }
  ];
}

test.beforeEach(reset);

test('returns aggregated counts and only a bounded recent visit list to the admin', async () => {
  const response = await invoke(makeRequest());

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    total: 1042,
    today: 8,
    mobile: 721,
    searchesToday: 36,
    recentVisits: [
      { os: 'Android', browser: 'Chrome', device: 'mobile', timestamp: '2026-12-23T00:00:00.000Z' },
      { os: 'Windows', browser: 'Edge', device: 'desktop', timestamp: null }
    ],
    recentVisitsLimit: 200
  });
  assert.equal(response.headers['Cache-Control'], 'private, no-store');
  assert.equal(state.verifiedTokens[0].checkRevoked, true);
  assert.ok(state.countQueries.length === 4);
  assert.deepEqual(state.documentQueries[0].sort, { field: 'timestamp', direction: 'desc' });
  assert.equal(state.documentQueries[0].queryLimit, 200);
});

test('rejects requests without an admin bearer token', async () => {
  const request = makeRequest();
  delete request.headers.authorization;
  const response = await invoke(request);

  assert.equal(response.statusCode, 401);
  assert.deepEqual(response.body, { error: 'Authentication required' });
  assert.equal(state.verifiedTokens.length, 0);
});

test('rejects a valid Firebase user who is not the configured admin', async () => {
  state.tokenUid = 'different-user';
  const response = await invoke(makeRequest());

  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.body, { error: 'Forbidden' });
  assert.equal(state.countQueries.length, 0);
});

test('rejects a day-start timestamp outside the permitted window', async () => {
  const response = await invoke(makeRequest({
    headers: { ...makeRequest().headers, 'x-day-start-ms': String(Date.now() - 48 * 60 * 60 * 1000) }
  }));

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.body, { error: 'Invalid day start' });
  assert.equal(state.countQueries.length, 0);
});

test('rejects unapproved cross-origin requests', async () => {
  const response = await invoke(makeRequest({
    headers: { ...makeRequest().headers, origin: 'https://not-amasushi.example' }
  }));

  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.body, { error: 'Forbidden origin' });
  assert.equal(state.verifiedTokens.length, 0);
});

test('returns a generic error when an aggregate query fails', async () => {
  state.failCounts = true;
  const response = await invoke(makeRequest());

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.body, { error: 'Unable to load dashboard statistics' });
});
