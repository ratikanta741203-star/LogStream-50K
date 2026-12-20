/* generator.js — LogStream 50K (Lite) log data engine
   -----------------------------------------------------------------------------
   Log shape (every log, historical and streamed alike):
     {
       id:        unique integer, monotonic per engine, never reused
       timestamp: milliseconds since epoch (number), non-decreasing
       level:     'INFO' | 'WARN' | 'ERROR' | 'DEBUG'
       service:   'authentication-service' | 'payment-service' |
                  'database-service' | 'api-gateway' |
                  'notification-service' | 'worker-service'
       source:    source identifier (instance hostname, e.g. 'auth-01.prod')
       message:   realistic human-readable log message
     }

   Public API (window.LogGenerator):
     LEVELS, SERVICES
     createEngine({ seed, historicalCount, historicalWindowMs }) -> engine
       engine.generateOne(now?)            -> log  (streaming; now defaults
                                                  to Date.now(), clamped to
                                                  stay non-decreasing)
       engine.generateBatch(count)          -> logs[] (streaming batch)
       engine.generateHistoricalBatch(n)    -> logs[] (timestamps spread
                                                  evenly over the historical
                                                  window, ending at load time)
       engine.stats()                       -> { generated, historicalGenerated, nextId }
       engine.reset(seed?)
     generateOne(), generateBatch(n)        -> wrappers over a default engine
                                               (kept for compatibility)

   Engines are fully encapsulated: each owns its RNG state, id counter and
   timestamp cursor, so no log state leaks between instances. Templates are
   shared immutable constants; the only per-log allocations are the log
   object and its final message string.
*/
(function (global) {
  'use strict';

  var LEVELS = ['INFO', 'WARN', 'ERROR', 'DEBUG'];

  var SERVICES = [
    'authentication-service',
    'payment-service',
    'database-service',
    'api-gateway',
    'notification-service',
    'worker-service'
  ];
  // Roughly traffic-weighted service pick (weights sum to 100).
  var SERVICE_WEIGHTS = [16, 14, 20, 24, 10, 16];

  var SERVICE_INSTANCES = {
    'authentication-service': ['auth-01.prod', 'auth-02.prod', 'auth-03.prod'],
    'payment-service': ['pay-01.prod', 'pay-02.prod'],
    'database-service': ['db-primary.prod', 'db-replica-1.prod', 'db-replica-2.prod'],
    'api-gateway': ['gw-01.prod', 'gw-02.prod', 'gw-03.prod'],
    'notification-service': ['notify-01.prod', 'notify-02.prod'],
    'worker-service': ['worker-01.prod', 'worker-02.prod', 'worker-03.prod']
  };

  /* Generic messages per level (used for every service). Includes the
     canonical examples from the spec verbatim as stems. */
  var GENERIC = {
    INFO: [
      'API request completed: GET /api/v1/orders/{id} 200 OK in {ms}ms',
      'User authentication successful for user {user}',
      'Database connection established (pool size {n})',
      'Payment transaction processed: order {order} amount ${amt} USD',
      'Cache invalidation triggered for key session:{user}',
      'Background worker started on queue {queue}',
      'Health check passed in {ms}ms',
      'Session {user} refreshed, expires in 3600s',
      'Configuration reload complete, version {n}'
    ],
    WARN: [
      'Server response timeout after 5000ms: GET /api/v1/reports/{id}',
      'Memory usage threshold exceeded: {n}% of heap committed',
      'Authentication token expired for user {user}',
      'Slow query detected after {ms}ms on table orders',
      'Rate limit approaching for client {id} ({n}/1000 requests)',
      'Disk usage at {n}% on volume data-01',
      'Retry attempt {n} queued for upstream dependency',
      'TLS certificate expires in {n} days'
    ],
    ERROR: [
      'Database query execution failed: deadlock detected, transaction rolled back',
      'Payment authorization failed for order {order}: gateway timeout',
      'Unhandled exception: TypeError in request handler for user {user}',
      'Connection refused by upstream service after {ms}ms',
      'Failed to persist record {id}: database timeout',
      'Notification dispatch failed: SMTP connection reset by peer'
    ],
    DEBUG: [
      'Cache lookup for key user:{user} completed in {ms}ms',
      'SQL query executed in {ms}ms: SELECT * FROM orders WHERE id={id}',
      'GC pause 12ms (young generation)',
      'Payload validated against schema v{n}',
      'Heartbeat acknowledged by peer in {ms}ms',
      'Connection pool: {n}/20 connections in use'
    ]
  };

  /* Service-specific messages per level. When a service has a pool for the
     chosen level it is preferred (~72% of the time), otherwise the generic
     pool for that level is used — so any service can emit any level. */
  var BY_SERVICE = {
    'authentication-service': {
      INFO: [
        'User authentication successful for user {user} ({service-ip})',
        'MFA challenge passed for user {user}',
        'Access token issued for user {user}, TTL 3600s'
      ],
      WARN: [
        'Authentication token expired for user {user}, forcing re-login',
        'Repeated failed login attempts for user {user} ({n} attempts)'
      ],
      ERROR: [
        'Authentication failed: invalid credentials for user {user}',
        'Identity provider unreachable after {ms}ms, returning 503'
      ],
      DEBUG: ['Token introspection cache hit for user {user}']
    },
    'payment-service': {
      INFO: [
        'Payment transaction processed: order {order} amount ${amt} USD via card',
        'Refund of ${amt} issued for order {order}'
      ],
      WARN: ['Payment gateway latency high: p95 {ms}ms'],
      ERROR: [
        'Payment authorization failed for order {order}: gateway timeout',
        'Payment declined for order {order}: insufficient funds'
      ],
      DEBUG: ['Payment webhook signature verified for order {order}']
    },
    'database-service': {
      INFO: [
        'Database connection established (pool size {n})',
        'Checkpoint completed in {ms}ms, {n} buffers written'
      ],
      WARN: ['Slow query detected after {ms}ms on table orders'],
      ERROR: [
        'Database query execution failed: deadlock detected, transaction rolled back',
        'Replica lag exceeds threshold: {n}s behind primary'
      ],
      DEBUG: ['Query plan cached for statement #{n}, executed in {ms}ms']
    },
    'api-gateway': {
      INFO: [
        'API request completed: GET /api/v1/users/{id} 200 OK in {ms}ms',
        'API request completed: POST /api/v1/orders 201 Created in {ms}ms'
      ],
      WARN: ['Server response timeout after 5000ms: GET /api/v1/reports/{id}'],
      ERROR: ['Upstream 502 from payment-service after {ms}ms'],
      DEBUG: ['Route matched /api/v1/users/{id} -> user-service in {ms}ms']
    },
    'notification-service': {
      INFO: [
        'Notification delivered to user {user} via email channel',
        'SMS notification dispatched to user {user} ({n} segments)'
      ],
      WARN: ['Notification queue depth rising: {n} messages pending'],
      ERROR: ['Notification dispatch failed: SMTP connection reset by peer'],
      DEBUG: ['Notification template {n} rendered for user {user} in {ms}ms']
    },
    'worker-service': {
      INFO: [
        'Background worker started on queue {queue}',
        'Job batch-{id} completed: {n} records processed in {ms}ms'
      ],
      WARN: ['Job batch-{id} partially failed: {n} records skipped'],
      ERROR: ['Worker job failed: unhandled exception in handler for batch-{id}'],
      DEBUG: ['Worker heartbeat ack, queue {queue} depth {n}']
    }
  };

  function createEngine(options) {
    var opts = options || {};
    var rngState = (opts.seed != null ? opts.seed : 987654321) >>> 0 || 1;
    var historicalCount = opts.historicalCount || 50000;
    var historicalWindowMs = opts.historicalWindowMs || 50 * 60 * 1000;

    var nextId = 1;
    var generated = 0;
    var historicalSeq = 0;
    var lastTimestamp = 0;
    var historicalStart = Date.now() - historicalWindowMs;

    function rand() { // seeded LCG — varied, reproducible per seed
      rngState = (rngState * 1664525 + 1013904223) >>> 0;
      return rngState / 4294967296;
    }
    function pick(arr) { return arr[Math.floor(rand() * arr.length)]; }
    function pickWeighted(items, weights) {
      var r = rand() * 100, acc = 0;
      for (var i = 0; i < items.length; i++) {
        acc += weights[i];
        if (r < acc) return items[i];
      }
      return items[items.length - 1];
    }
    function pickLevel() { // INFO 50% · DEBUG 22% · WARN 18% · ERROR 10%
      var r = rand();
      if (r < 0.50) return 'INFO';
      if (r < 0.72) return 'DEBUG';
      if (r < 0.90) return 'WARN';
      return 'ERROR';
    }
    var QUEUES = ['email', 'image-resize', 'billing', 'reports', 'sync'];
    function fill(tpl) {
      var out = tpl;
      if (out.indexOf('{ms}') !== -1) out = out.split('{ms}').join(String(3 + Math.floor(rand() * 2997)));
      if (out.indexOf('{id}') !== -1) out = out.split('{id}').join(String(1000 + Math.floor(rand() * 90000)));
      if (out.indexOf('{user}') !== -1) out = out.split('{user}').join('user-' + (1000 + Math.floor(rand() * 90000)));
      if (out.indexOf('{order}') !== -1) out = out.split('{order}').join('ord-' + (100000 + Math.floor(rand() * 800000)));
      if (out.indexOf('{amt}') !== -1) out = out.split('{amt}').join((Math.floor(rand() * 90000) / 100 + 1).toFixed(2));
      if (out.indexOf('{n}') !== -1) out = out.split('{n}').join(String(1 + Math.floor(rand() * 999)));
      if (out.indexOf('{queue}') !== -1) out = out.split('{queue}').join(QUEUES[Math.floor(rand() * QUEUES.length)]);
      if (out.indexOf('{service-ip}') !== -1) out = out.split('{service-ip}').join('203.0.113.' + (1 + Math.floor(rand() * 254)));
      return out;
    }

    function buildLog(timestamp) {
      var service = pickWeighted(SERVICES, SERVICE_WEIGHTS);
      var level = pickLevel();
      var svcPool = BY_SERVICE[service] && BY_SERVICE[service][level];
      var template = (svcPool && rand() < 0.72) ? pick(svcPool) : pick(GENERIC[level]);
      var log = {
        id: nextId++,
        timestamp: timestamp,
        level: level,
        service: service,
        source: pick(SERVICE_INSTANCES[service]),
        message: fill(template)
      };
      generated++;
      return log;
    }

    function generateOne(now) {
      var ts = Math.max(now != null ? now : Date.now(), lastTimestamp);
      lastTimestamp = ts;
      return buildLog(ts);
    }

    function generateBatch(count) {
      var out = new Array(count);
      for (var i = 0; i < count; i++) out[i] = generateOne();
      return out;
    }

    // Historical logs: timestamps spread evenly across the window that ends
    // at engine-creation time, with small jitter, clamped non-decreasing.
    // Chunked calls continue the sequence, so ids and timestamps stay ordered.
    function generateHistoricalBatch(count) {
      var out = new Array(count);
      var step = historicalWindowMs / Math.max(historicalCount, 1);
      for (var i = 0; i < count; i++) {
        var idx = historicalSeq++;
        var frac = historicalCount > 1 ? idx / (historicalCount - 1) : 0;
        var ts = historicalStart + Math.floor(frac * historicalWindowMs) +
                 Math.floor(rand() * step * 0.5);
        if (ts < lastTimestamp) ts = lastTimestamp;
        if (ts > historicalStart + historicalWindowMs) ts = historicalStart + historicalWindowMs;
        lastTimestamp = ts;
        out[i] = buildLog(ts);
      }
      return out;
    }

    return {
      generateOne: generateOne,
      generateBatch: generateBatch,
      generateHistoricalBatch: generateHistoricalBatch,
      stats: function () {
        return { generated: generated, historicalGenerated: historicalSeq, nextId: nextId };
      },
      reset: function (seed) {
        if (seed != null) rngState = seed >>> 0 || 1;
        nextId = 1; generated = 0; historicalSeq = 0; lastTimestamp = 0;
        historicalStart = Date.now() - historicalWindowMs;
      }
    };
  }

  var defaultEngine = createEngine();

  global.LogGenerator = {
    LEVELS: LEVELS,
    SERVICES: SERVICES,
    SERVICE_INSTANCES: SERVICE_INSTANCES,
    createEngine: createEngine,
    // Compatibility wrappers over a default engine.
    generateOne: function () { return defaultEngine.generateOne(); },
    generateBatch: function (count) { return { logs: defaultEngine.generateBatch(count), nextSeq: 0 }; }
  };
})(window);
