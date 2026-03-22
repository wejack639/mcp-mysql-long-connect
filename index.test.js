import test from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';

import {
  buildToolCatalog,
  closeAllConnections,
  connectionEntries,
  createSignalShutdownHandler,
  createUncaughtExceptionHandler,
  createSharedDefaults,
  destroyConnection,
  ensureConnection,
  getConnectionEntry,
  handleCallToolRequest,
  normalizeInstanceConfig,
  preconnectTargetsOnStartup,
  resetShutdownStateForTest,
  scheduleReconnect,
  setActiveInstancesForTest,
  shutdown,
  startKeepAlive,
} from './index.js';

/**
 * 方法说明：构造测试用的连接目标
 *
 * @param {object} [overrides] 覆盖字段
 * @return {object} 连接目标对象
 */
function buildTarget(overrides = {}) {
  return {
    key: overrides.key ?? 'instance-1::db1',
    label: overrides.label ?? 'instance-1::db1',
    host: '127.0.0.1',
    port: 3306,
    user: 'root',
    password: '',
    database: 'db1',
    timezone: '+08:00',
    keepAliveEnabled: true,
    keepAliveIntervalMs: 60_000,
    keepAliveSql: 'SELECT 1',
    ...overrides,
  };
}

/**
 * 方法说明：构造实例归一化所需的默认配置
 *
 * @return {object} 默认配置对象
 */
function buildInstanceDefaults() {
  return {
    host: '127.0.0.1',
    port: 3306,
    user: 'root',
    password: '',
    timezone: '+08:00',
    enabled: true,
    allowDDL: false,
    allowDML: false,
    keepAliveEnabled: true,
    keepAliveIntervalMs: 60_000,
    keepAliveSql: 'SELECT 1',
  };
}

test('createSharedDefaults 会将 MYSQL_PRECONNECT 解析为布尔值，默认 false', () => {
  const defaultDefaults = createSharedDefaults({});
  const enabledDefaults = createSharedDefaults({
    MYSQL_PRECONNECT: 'yes',
    MYSQL_TIMEZONE: '+08:00',
  });
  const disabledDefaults = createSharedDefaults({
    MYSQL_PRECONNECT: 'off',
    MYSQL_TIMEZONE: '+08:00',
  });

  assert.equal(defaultDefaults.preconnect, false);
  assert.equal(enabledDefaults.preconnect, true);
  assert.equal(disabledDefaults.preconnect, false);
});

/**
 * 方法说明：构造测试用的 MySQL 实例配置
 *
 * @param {object} [overrides] 覆盖字段
 * @return {object} 实例配置对象
 */
function buildInstance(overrides = {}) {
  return {
    name: overrides.name ?? 'instance-1',
    host: '127.0.0.1',
    port: 3306,
    user: 'root',
    password: '',
    timezone: '+08:00',
    enabled: true,
    allowDDL: false,
    allowDML: false,
    keepAliveEnabled: true,
    keepAliveIntervalMs: 60_000,
    keepAliveSql: 'SELECT 1',
    databases: overrides.databases ?? ['db1'],
    ...overrides,
  };
}

test('ensureConnection 使用单飞 Promise 避免并发重复建连', async (t) => {
  const originalCreateConnection = mysql.createConnection;
  const target = buildTarget();
  let createCount = 0;

  t.after(async () => {
    await destroyConnection(getConnectionEntry(target), { markClosed: true });
    mysql.createConnection = originalCreateConnection;
    connectionEntries.clear();
  });

  mysql.createConnection = async () => {
    createCount += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return {
      execute: async () => [{}],
      query: async () => [[{ wait_timeout: 300 }]],
      ping: async () => undefined,
      end: async () => undefined,
    };
  };

  const [conn1, conn2] = await Promise.all([
    ensureConnection(target),
    ensureConnection(target),
  ]);

  const entry = getConnectionEntry(target);
  assert.equal(createCount, 1);
  assert.equal(conn1, conn2);
  assert.equal(entry.conn, conn1);
  assert.equal(entry.state, 'ready');
  assert.equal(entry.connectPromise, null);
  assert.ok(entry.keepAliveTimer);
});

test('destroyConnection 接收 ConnectionEntry 并清理连接状态与心跳', async (t) => {
  const target = buildTarget({ key: 'instance-1::db2', label: 'instance-1::db2' });
  const entry = getConnectionEntry(target);
  let endCalled = 0;

  t.after(() => {
    connectionEntries.clear();
  });

  entry.conn = {
    end: async () => {
      endCalled += 1;
    },
  };
  entry.state = 'ready';
  startKeepAlive(target, entry);

  assert.ok(entry.keepAliveTimer);

  await destroyConnection(entry, { markClosed: true });

  assert.equal(endCalled, 1);
  assert.equal(entry.conn, null);
  assert.equal(entry.keepAliveTimer, null);
  assert.equal(entry.keepAliveInFlight, false);
  assert.equal(entry.state, 'closed');
});

test('ensureConnection 建连失败后会回写失败状态并释放单飞 Promise', async (t) => {
  const originalCreateConnection = mysql.createConnection;
  const target = buildTarget({ key: 'instance-1::db3', label: 'instance-1::db3' });

  t.after(() => {
    mysql.createConnection = originalCreateConnection;
    connectionEntries.clear();
  });

  mysql.createConnection = async () => {
    throw new Error('connect failed');
  };

  await assert.rejects(() => ensureConnection(target), /connect failed/);

  const entry = getConnectionEntry(target);
  assert.equal(entry.conn, null);
  assert.equal(entry.state, 'idle');
  assert.equal(entry.connectPromise, null);
  assert.equal(entry.failureCount, 1);
  assert.ok(entry.lastFailureAt);
});

test('scheduleReconnect 使用指数退避并在重连成功后重置失败计数', async (t) => {
  const originalCreateConnection = mysql.createConnection;
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const originalConsoleError = console.error;
  const target = buildTarget({ key: 'instance-1::db4', label: 'instance-1::db4', keepAliveEnabled: false });
  const delays = [];
  const logs = [];
  let timeoutCallback = null;
  let createCount = 0;

  t.after(() => {
    mysql.createConnection = originalCreateConnection;
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
    console.error = originalConsoleError;
    connectionEntries.clear();
  });

  mysql.createConnection = async () => {
    createCount += 1;
    return {
      execute: async () => [{}],
      query: async () => [[{ wait_timeout: 300 }]],
      ping: async () => undefined,
      end: async () => undefined,
    };
  };

  global.setTimeout = (callback, delay) => {
    delays.push(delay);
    timeoutCallback = callback;
    return { delay };
  };
  global.clearTimeout = () => {};
  console.error = (message) => {
    logs.push(String(message));
  };

  const entry = getConnectionEntry(target);

  for (const failureCount of [1, 2, 3, 4, 5, 8]) {
    entry.failureCount = failureCount;
    entry.reconnectTimer = null;
    scheduleReconnect(target, entry);
  }

  assert.deepEqual(delays, [1000, 2000, 5000, 10000, 30000, 30000]);

  entry.failureCount = 3;
  entry.reconnectTimer = null;
  scheduleReconnect(target, entry);

  assert.equal(entry.state, 'reconnecting');
  assert.equal(typeof timeoutCallback, 'function');

  await timeoutCallback();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(createCount, 1);
  assert.equal(entry.state, 'ready');
  assert.equal(entry.failureCount, 0);
  assert.ok(entry.conn);
  assert.ok(logs.some((message) => (
    message.includes('Reconnect scheduled')
    && message.includes(target.label)
    && message.includes('"attempt":1')
    && message.includes('"backoffDelayMs":1000')
  )));
});

test('startKeepAlive 心跳失败后会销毁连接并调度自动重连', async (t) => {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const originalConsoleError = console.error;
  const target = buildTarget({ key: 'instance-1::db5', label: 'instance-1::db5' });
  const entry = getConnectionEntry(target);
  const logs = [];
  const timeoutDelays = [];
  let intervalCallback = null;
  let endCalled = 0;

  t.after(() => {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
    console.error = originalConsoleError;
    connectionEntries.clear();
  });

  global.setInterval = (callback) => {
    intervalCallback = callback;
    return { timer: 'interval' };
  };
  global.clearInterval = () => {};
  global.setTimeout = (callback, delay) => {
    timeoutDelays.push(delay);
    return { timer: 'timeout', delay, callback };
  };
  global.clearTimeout = () => {};
  console.error = (message) => {
    logs.push(String(message));
  };

  entry.conn = {
    execute: async () => {
      throw new Error('heartbeat failed');
    },
    end: async () => {
      endCalled += 1;
    },
  };
  entry.state = 'ready';

  startKeepAlive(target, entry);

  assert.equal(typeof intervalCallback, 'function');

  await intervalCallback();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(endCalled, 1);
  assert.equal(entry.conn, null);
  assert.equal(entry.state, 'reconnecting');
  assert.equal(entry.failureCount, 1);
  assert.deepEqual(timeoutDelays, [1000]);
  assert.ok(logs.some((message) => (
    message.includes('Keepalive failed')
    && message.includes(target.label)
    && message.includes('heartbeat failed')
  )));
});

test('startKeepAlive 成功时日志包含目标和时间戳', async (t) => {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const originalConsoleError = console.error;
  const target = buildTarget({ key: 'instance-1::db6', label: 'instance-1::db6' });
  const entry = getConnectionEntry(target);
  const logs = [];
  let intervalCallback = null;

  t.after(() => {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
    console.error = originalConsoleError;
    connectionEntries.clear();
  });

  global.setInterval = (callback) => {
    intervalCallback = callback;
    return { timer: 'interval' };
  };
  global.clearInterval = () => {};
  console.error = (message) => {
    logs.push(String(message));
  };

  entry.conn = {
    execute: async () => [{}],
  };
  entry.state = 'ready';

  startKeepAlive(target, entry);

  await intervalCallback();
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(logs.some((message) => (
    message.includes('Keepalive succeeded')
    && message.includes(target.label)
    && /"timestamp":"\d{4}-\d{2}-\d{2}T/.test(message)
  )));
});

test('normalizeInstanceConfig 会拒绝非法 timezone 配置', () => {
  const defaults = buildInstanceDefaults();

  assert.throws(
    () => normalizeInstanceConfig({
      name: 'prod',
      databases: ['clx_order'],
      timezone: `'+08:00'; DROP TABLE users;--`,
    }, 0, defaults),
    /Invalid timezone/
  );
});

test('handleCallToolRequest 对用户发起的 SQL 统一使用 conn.query', async () => {
  const queryCalls = [];
  const executeCalls = [];
  const fakeConn = {
    query: async (sql) => {
      queryCalls.push(sql);

      // 【分支说明】execute 工具需要返回写操作统计字段，其余工具返回普通结果集
      if (sql === 'UPDATE orders SET status = 1') {
        return [{
          affectedRows: 2,
          insertId: 0,
          changedRows: 2,
        }];
      }

      return [[{ ok: true }]];
    },
    execute: async (sql) => {
      executeCalls.push(sql);
      return [[{ ok: true }]];
    },
  };

  const resolveToolTarget = (name) => ({
    query_tool: { ...buildTarget(), baseName: 'query' },
    execute_tool: { ...buildTarget({ allowDML: true }), baseName: 'execute' },
    list_tables_tool: { ...buildTarget(), baseName: 'list_tables' },
    describe_table_tool: { ...buildTarget(), baseName: 'describe_table' },
  }[name]);

  await handleCallToolRequest(
    {
      params: {
        name: 'query_tool',
        arguments: { sql: 'SELECT 1' },
      },
    },
    {
      resolveToolTarget,
      ensureConnection: async () => fakeConn,
    }
  );

  await handleCallToolRequest(
    {
      params: {
        name: 'execute_tool',
        arguments: { sql: 'UPDATE orders SET status = 1' },
      },
    },
    {
      resolveToolTarget,
      ensureConnection: async () => fakeConn,
    }
  );

  await handleCallToolRequest(
    {
      params: {
        name: 'list_tables_tool',
        arguments: {},
      },
    },
    {
      resolveToolTarget,
      ensureConnection: async () => fakeConn,
    }
  );

  await handleCallToolRequest(
    {
      params: {
        name: 'describe_table_tool',
        arguments: { table: 'orders' },
      },
    },
    {
      resolveToolTarget,
      ensureConnection: async () => fakeConn,
    }
  );

  assert.deepEqual(queryCalls, [
    'SELECT 1',
    'UPDATE orders SET status = 1',
    'SHOW TABLES',
    'DESCRIBE `orders`',
  ]);
  assert.deepEqual(executeCalls, []);
});

test('buildToolCatalog 只注册一个全局 connection_status 工具，且返回所有目标状态', async (t) => {
  const activeInstances = [
    buildInstance({ name: 'prod', databases: ['clx_order', 'clx_user'] }),
  ];

  t.after(() => {
    setActiveInstancesForTest([]);
    connectionEntries.clear();
  });

  setActiveInstancesForTest(activeInstances);
  const tools = buildToolCatalog();
  const connectionStatusTools = tools.filter((tool) => tool.name === 'connection_status');
  const orderTarget = buildTarget({
    key: 'prod::clx_order',
    label: 'prod::clx_order',
    database: 'clx_order',
  });
  const orderEntry = getConnectionEntry(orderTarget);

  // 【步骤1】先写入一个已有连接目标的观测状态，验证工具会透出真实值
  orderEntry.state = 'ready';
  orderEntry.lastSuccessAt = 1_710_000_000_000;
  orderEntry.lastFailureAt = 1_709_000_000_000;
  orderEntry.failureCount = 2;
  orderEntry.reconnectCount = 3;

  const response = await handleCallToolRequest({
    params: {
      name: 'connection_status',
      arguments: {},
    },
  });

  const payload = JSON.parse(response.content[0].text);

  assert.equal(connectionStatusTools.length, 1);
  assert.deepEqual(payload['prod::clx_order'], {
    state: 'ready',
    lastSuccessAt: 1_710_000_000_000,
    lastFailureAt: 1_709_000_000_000,
    failureCount: 2,
    reconnectCount: 3,
  });
  assert.deepEqual(payload['prod::clx_user'], {
    state: 'idle',
    lastSuccessAt: null,
    lastFailureAt: null,
    failureCount: 0,
    reconnectCount: 0,
  });
});

test('ensureConnection 首次建连成功后会检查 wait_timeout 并输出告警', async (t) => {
  const originalCreateConnection = mysql.createConnection;
  const originalConsoleError = console.error;
  const target = buildTarget({
    key: 'instance-1::db7',
    label: 'instance-1::db7',
    keepAliveIntervalMs: 90_000,
  });
  const logs = [];
  const queryCalls = [];

  t.after(async () => {
    await destroyConnection(getConnectionEntry(target), { markClosed: true });
    mysql.createConnection = originalCreateConnection;
    console.error = originalConsoleError;
    connectionEntries.clear();
  });

  mysql.createConnection = async () => ({
    execute: async () => [{}],
    query: async (sql) => {
      queryCalls.push(sql);
      return [[{ wait_timeout: 60 }]];
    },
    ping: async () => undefined,
    end: async () => undefined,
  });
  console.error = (message) => {
    logs.push(String(message));
  };

  await ensureConnection(target);
  await ensureConnection(target);

  assert.deepEqual(queryCalls, ['SELECT @@wait_timeout AS wait_timeout']);
  assert.ok(logs.some((message) => (
    message.includes('Warning: keepalive interval is not shorter than MySQL wait_timeout')
    && message.includes(target.label)
    && message.includes('"waitTimeoutSeconds":60')
    && message.includes('"keepAliveIntervalMs":90000')
  )));
});

test('preconnectTargetsOnStartup 会并行预建连并记录成功和失败日志，且失败不抛出', async () => {
  const targets = [
    buildTarget({ key: 'prod::clx_order', label: 'prod::clx_order', database: 'clx_order' }),
    buildTarget({ key: 'prod::clx_user', label: 'prod::clx_user', database: 'clx_user' }),
  ];
  const ensureConnectionCalls = [];
  const logs = [];

  await assert.doesNotReject(async () => {
    await preconnectTargetsOnStartup(targets, {
      ensureConnection: async (target) => {
        ensureConnectionCalls.push(target.label);

        // 【分支说明】模拟一个目标预建连成功，另一个目标预建连失败
        if (target.database === 'clx_user') {
          throw new Error('access denied');
        }
      },
      log: (message, details) => {
        logs.push({ message, details });
      },
    });
  });

  assert.deepEqual(ensureConnectionCalls, ['prod::clx_order', 'prod::clx_user']);
  assert.deepEqual(logs, [
    {
      message: 'Startup preconnect succeeded',
      details: { target: 'prod::clx_order' },
    },
    {
      message: 'Startup preconnect failed',
      details: {
        target: 'prod::clx_user',
        error: 'access denied',
      },
    },
  ]);
});

test('closeAllConnections 会取消所有待执行重连并等待全部连接清理完成', async (t) => {
  const originalClearTimeout = global.clearTimeout;
  const target1 = buildTarget({ key: 'prod::clx_order', label: 'prod::clx_order', database: 'clx_order' });
  const target2 = buildTarget({ key: 'prod::clx_user', label: 'prod::clx_user', database: 'clx_user' });
  const entry1 = getConnectionEntry(target1);
  const entry2 = getConnectionEntry(target2);
  const clearedTimers = [];
  const closeOrder = [];
  let settled = false;
  let resolveConn1;
  let resolveConn2;

  t.after(() => {
    global.clearTimeout = originalClearTimeout;
    connectionEntries.clear();
  });

  global.clearTimeout = (timer) => {
    clearedTimers.push(timer);
  };

  entry1.reconnectTimer = { id: 'timer-1' };
  entry2.reconnectTimer = { id: 'timer-2' };
  entry1.conn = {
    end: () => new Promise((resolve) => {
      resolveConn1 = () => {
        closeOrder.push('conn1');
        resolve();
      };
    }),
  };
  entry2.conn = {
    end: () => new Promise((resolve) => {
      resolveConn2 = () => {
        closeOrder.push('conn2');
        resolve();
      };
    }),
  };

  const closePromise = closeAllConnections().then(() => {
    settled = true;
  });

  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(clearedTimers, [{ id: 'timer-1' }, { id: 'timer-2' }]);
  assert.equal(settled, false);

  resolveConn1();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  resolveConn2();
  await closePromise;

  assert.deepEqual(closeOrder.sort(), ['conn1', 'conn2']);
  assert.equal(connectionEntries.size, 0);
});

test('shutdown 会先关闭 server 再关闭连接，并在成功后以 0 退出', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const events = [];
  const exitCodes = [];
  let timeoutDelay = null;
  let clearedTimeout = null;

  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
    resetShutdownStateForTest();
  });

  global.setTimeout = (callback, delay) => {
    timeoutDelay = delay;
    return { callback, delay };
  };
  global.clearTimeout = (timer) => {
    clearedTimeout = timer;
  };

  await shutdown('SIGTERM', {
    server: {
      close: async () => {
        events.push('server.close');
      },
    },
    closeAllConnections: async () => {
      events.push('closeAllConnections');
    },
    exit: (code) => {
      exitCodes.push(code);
    },
    log: () => {},
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
  });

  assert.deepEqual(events, ['server.close', 'closeAllConnections']);
  assert.deepEqual(exitCodes, [0]);
  assert.equal(timeoutDelay, 5000);
  assert.deepEqual(clearedTimeout, { callback: clearedTimeout.callback, delay: 5000 });
});

test('shutdown 超过 5 秒未完成时会强制退出，且不会再返回成功退出码', async (t) => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const exitCodes = [];
  const logs = [];
  let timeoutCallback = null;

  t.after(() => {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
    resetShutdownStateForTest();
  });

  global.setTimeout = (callback, delay) => {
    assert.equal(delay, 5000);
    timeoutCallback = callback;
    return { id: 'shutdown-timeout' };
  };
  global.clearTimeout = () => {};

  const shutdownPromise = shutdown('SIGINT', {
    server: {
      close: async () => {
        await new Promise(() => {});
      },
    },
    closeAllConnections: async () => {
      throw new Error('should not reach connection cleanup before timeout');
    },
    exit: (code) => {
      exitCodes.push(code);
    },
    log: (message, details) => {
      logs.push({ message, details });
    },
    setTimeout: global.setTimeout,
    clearTimeout: global.clearTimeout,
  });

  assert.equal(typeof timeoutCallback, 'function');
  timeoutCallback();
  await shutdownPromise;

  assert.deepEqual(exitCodes, [1]);
  assert.ok(logs.some((item) => (
    item.message === 'Shutdown timeout reached, forcing exit'
    && item.details.signal === 'SIGINT'
    && item.details.timeoutMs === 5000
  )));
});

test('createSignalShutdownHandler 会通过 .catch() 处理 shutdown 异常并以失败码退出', async () => {
  const exitCodes = [];
  const errors = [];
  const handler = createSignalShutdownHandler('SIGTERM', {
    shutdown: async () => {
      throw new Error('close failed');
    },
    errorLogger: (error) => {
      errors.push(error.message);
    },
    exit: (code) => {
      exitCodes.push(code);
    },
  });

  handler();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(errors, ['Shutdown failed after SIGTERM: close failed']);
  assert.deepEqual(exitCodes, [1]);
});

test('createUncaughtExceptionHandler 会先记录原始异常，再处理 shutdown 异常', async () => {
  const exitCodes = [];
  const errors = [];
  const handler = createUncaughtExceptionHandler({
    shutdown: async () => {
      throw new Error('shutdown failed');
    },
    errorLogger: (error) => {
      errors.push(error.message);
    },
    exit: (code) => {
      exitCodes.push(code);
    },
  });

  handler(new Error('boom'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(errors, [
    'boom',
    'Shutdown failed after uncaughtException: shutdown failed',
  ]);
  assert.deepEqual(exitCodes, [1]);
});
