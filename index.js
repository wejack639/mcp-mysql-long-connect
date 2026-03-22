#!/usr/bin/env node

import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import mysql from 'mysql2/promise';

const TIMEZONE_OFFSET_REGEX = /^[+-]?\d{2}:\d{2}$/;

const server = new Server(
  {
    name: 'mcp-mysql-long-connect',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

const connectionEntries = new Map();
const toolRegistry = new Map();
const SHUTDOWN_TIMEOUT_MS = 5000;

let mysqlInstances = [];
let activeInstances = [];
let toolCatalog = [];

const DDL_KEYWORDS = ['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME'];
const DML_KEYWORDS = ['INSERT', 'UPDATE', 'DELETE', 'REPLACE'];

/**
 * 方法说明：统一输出服务日志，并在需要时附加结构化上下文字段
 *
 * @param {string} message 日志主消息
 * @param {object} [details] 结构化上下文
 */
function log(message, details) {
  const suffix = details ? ` ${JSON.stringify(details)}` : '';
  console.error(`[mcp-mysql-long-connect] ${message}${suffix}`);
}

function parseList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }

  if (typeof value === 'string') {
    return value.split(',').map((item) => item.trim()).filter(Boolean);
  }

  return [];
}

function parseBoolean(value, defaultValue) {
  if (value === undefined || value === null) {
    return defaultValue;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['false', '0', 'no', 'off'].includes(normalized)) {
    return false;
  }

  return defaultValue;
}

function parseInteger(value, defaultValue) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }

  const parsed = parseInt(value, 10);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid numeric value: ${value}`);
  }

  return parsed;
}

/**
 * 方法说明：基于环境变量构造共享默认配置，供单实例和多实例配置路径复用
 *
 * @param {object} [env=process.env] 环境变量对象
 * @return {object} 标准化后的共享默认配置
 */
function createSharedDefaults(env = process.env) {
  return {
    host: env.MYSQL_HOST || 'localhost',
    port: parseInt(env.MYSQL_PORT || '3306', 10),
    user: env.MYSQL_USER || 'root',
    password: env.MYSQL_PASSWORD || '',
    timezone: normalizeTimezone(env.MYSQL_TIMEZONE || '+08:00', 'shared defaults'),
    enabled: true,
    allowDDL: parseBoolean(env.ALLOW_DDL, false),
    allowDML: parseBoolean(env.ALLOW_DML, false),
    keepAliveEnabled: parseBoolean(env.MYSQL_KEEPALIVE, true),
    keepAliveIntervalMs: parseInt(env.MYSQL_KEEPALIVE_INTERVAL_MS || '240000', 10),
    keepAliveSql: env.MYSQL_KEEPALIVE_SQL || 'SELECT 1',
    preconnect: parseBoolean(env.MYSQL_PRECONNECT, false),
  };
}

const sharedDefaults = createSharedDefaults();

/**
 * 方法说明：校验并标准化时区偏移量配置，阻止非法字符串进入 SQL 上下文
 *
 * @param {unknown} timezone 原始时区配置
 * @param {string} configLabel 配置来源标识
 * @return {string} 标准化后的时区字符串
 */
function normalizeTimezone(timezone, configLabel) {
  const normalizedTimezone = String(timezone).trim();

  // 【关键逻辑】仅允许 ±HH:MM 格式的固定时区偏移，避免通过时区配置注入 SQL
  if (!TIMEZONE_OFFSET_REGEX.test(normalizedTimezone)) {
    throw new Error(`Invalid timezone for ${configLabel}: ${normalizedTimezone}. Expected format ±HH:MM.`);
  }

  return normalizedTimezone;
}

function normalizeInstanceConfig(rawInstance, index, defaults) {
  const name = String(rawInstance?.name || `instance-${index + 1}`).trim();
  if (!name) {
    throw new Error(`MySQL instance at index ${index} is missing a valid name.`);
  }

  const databases = [...new Set(parseList(rawInstance?.databases ?? rawInstance?.database))];
  if (databases.length === 0) {
    throw new Error(`MySQL instance "${name}" must define "database" or "databases".`);
  }

  const timezone = normalizeTimezone(rawInstance?.timezone ?? defaults.timezone, `instance "${name}"`);

  return {
    name,
    host: rawInstance?.host ?? defaults.host,
    port: parseInteger(rawInstance?.port, defaults.port),
    user: rawInstance?.user ?? defaults.user,
    password: rawInstance?.password ?? defaults.password,
    timezone,
    enabled: parseBoolean(rawInstance?.enabled, defaults.enabled),
    allowDDL: parseBoolean(rawInstance?.allowDDL, defaults.allowDDL),
    allowDML: parseBoolean(rawInstance?.allowDML, defaults.allowDML),
    keepAliveEnabled: parseBoolean(rawInstance?.keepAliveEnabled, defaults.keepAliveEnabled),
    keepAliveIntervalMs: parseInteger(rawInstance?.keepAliveIntervalMs, defaults.keepAliveIntervalMs),
    keepAliveSql: rawInstance?.keepAliveSql ?? defaults.keepAliveSql,
    databases,
  };
}

function loadFlatInstanceEnvVars() {
  // Scan for MYSQL_INSTANCE_1_NAME, MYSQL_INSTANCE_2_NAME, etc.
  const instanceMap = new Map();

  for (const [key, value] of Object.entries(process.env)) {
    const match = key.match(/^MYSQL_INSTANCE_(\d+)_(.+)$/);
    if (!match) continue;

    const num = parseInt(match[1], 10);
    const field = match[2].toLowerCase();

    if (!instanceMap.has(num)) {
      instanceMap.set(num, {});
    }
    instanceMap.get(num)[field] = value;
  }

  if (instanceMap.size === 0) return null;

  // Sort by instance number and convert to array
  const sorted = [...instanceMap.entries()].sort((a, b) => a[0] - b[0]);
  return sorted.map(([, config]) => ({
    name: config.name,
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    databases: config.databases,
    database: config.database,
    enabled: config.enabled,
    allowDDL: config.allowddl ?? config.allow_ddl,
    allowDML: config.allowdml ?? config.allow_dml,
    keepAliveEnabled: config.keepaliveenabled ?? config.keepalive_enabled,
    keepAliveIntervalMs: config.keepaliveintervalms ?? config.keepalive_interval_ms,
    keepAliveSql: config.keepalivesql ?? config.keepalive_sql,
    timezone: config.timezone,
  }));
}

function loadMySqlInstances() {
  // Priority: flat env (MYSQL_INSTANCE_N_*) > MYSQL_INSTANCES_FILE > MYSQL_INSTANCES > MYSQL_DATABASES
  const flatInstances = loadFlatInstanceEnvVars();
  const instancesFilePath = process.env.MYSQL_INSTANCES_FILE;
  const instancesEnv = process.env.MYSQL_INSTANCES;

  let rawInstances = null;

  if (flatInstances) {
    rawInstances = flatInstances;
    log(`Loaded ${rawInstances.length} instance(s) from flat env vars (MYSQL_INSTANCE_N_*)`);
  } else if (instancesFilePath) {
    try {
      const fileContent = readFileSync(instancesFilePath, 'utf-8');
      rawInstances = JSON.parse(fileContent);
      log(`Loaded instances from file: ${instancesFilePath}`);
    } catch (error) {
      throw new Error(`Failed to load MYSQL_INSTANCES_FILE (${instancesFilePath}): ${error.message}`);
    }
  } else if (instancesEnv) {
    try {
      rawInstances = JSON.parse(instancesEnv);
    } catch (error) {
      throw new Error(`Failed to parse MYSQL_INSTANCES: ${error.message}`);
    }
  }

  if (rawInstances !== null) {
    if (!Array.isArray(rawInstances) || rawInstances.length === 0) {
      throw new Error('MYSQL_INSTANCES must be a non-empty JSON array.');
    }

    const instances = rawInstances.map((rawInstance, index) => normalizeInstanceConfig(rawInstance, index, sharedDefaults));
    const seenNames = new Set();

    for (const instance of instances) {
      if (seenNames.has(instance.name)) {
        throw new Error(`Duplicate MySQL instance name detected: ${instance.name}`);
      }
      seenNames.add(instance.name);
    }

    return instances;
  }

  const legacyDatabases = parseList(process.env.MYSQL_DATABASES || process.env.MYSQL_DATABASE || '');
  if (legacyDatabases.length === 0) {
    throw new Error('No databases configured. Use MYSQL_INSTANCE_N_* env vars, MYSQL_INSTANCES_FILE, MYSQL_INSTANCES, or MYSQL_DATABASES / MYSQL_DATABASE.');
  }

  return [
    {
      name: 'default',
      ...sharedDefaults,
      databases: legacyDatabases,
    },
  ];
}

function buildTargetKey(instanceName, database) {
  return `${instanceName}::${database}`;
}

function buildToolSuffix(instance, database) {
  const parts = [];

  if (activeInstances.length > 1) {
    parts.push(instance.name);
  }

  if (instance.databases.length > 1) {
    parts.push(database);
  }

  return parts.length > 0 ? `_${parts.join('_')}` : '';
}

function buildToolDescription(instance, database) {
  if (activeInstances.length > 1 && instance.databases.length > 1) {
    return ` (instance: ${instance.name}, database: ${database})`;
  }

  if (activeInstances.length > 1) {
    return ` (instance: ${instance.name})`;
  }

  if (instance.databases.length > 1) {
    return ` (database: ${database})`;
  }

  return '';
}

function buildConnectionTarget(instance, database) {
  const key = buildTargetKey(instance.name, database);
  return {
    key,
    instanceName: instance.name,
    database,
    host: instance.host,
    port: instance.port,
    user: instance.user,
    password: instance.password,
    timezone: instance.timezone,
    allowDDL: instance.allowDDL,
    allowDML: instance.allowDML,
    keepAliveEnabled: instance.keepAliveEnabled,
    keepAliveIntervalMs: instance.keepAliveIntervalMs,
    keepAliveSql: instance.keepAliveSql,
    label: `${instance.name}::${database}`,
  };
}

/**
 * 方法说明：枚举所有已启用实例下的数据库连接目标，供状态快照复用
 *
 * @return {object[]} 连接目标列表
 */
function listConnectionTargets() {
  const targets = [];

  for (const instance of activeInstances) {
    for (const database of instance.databases) {
      targets.push(buildConnectionTarget(instance, database));
    }
  }

  return targets;
}

/**
 * 方法说明：汇总所有连接目标的当前观测状态，供 connection_status 工具返回
 *
 * @return {object} 以目标标签为键的状态快照
 */
function buildConnectionStatusSnapshot() {
  const snapshot = {};

  for (const target of listConnectionTargets()) {
    const entry = connectionEntries.get(target.key);

    snapshot[target.label] = {
      state: entry?.state ?? 'idle',
      lastSuccessAt: entry?.lastSuccessAt ?? null,
      lastFailureAt: entry?.lastFailureAt ?? null,
      failureCount: entry?.failureCount ?? 0,
      reconnectCount: entry?.reconnectCount ?? 0,
    };
  }

  return snapshot;
}

function buildToolCatalog() {
  toolRegistry.clear();

  const tools = [
    {
      name: 'connection_status',
      description: 'Return connection status for all configured MySQL targets',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
  ];

  // 【关键逻辑】连接状态工具是全局单例，不按实例或数据库重复生成
  toolRegistry.set('connection_status', {
    baseName: 'connection_status',
  });

  for (const instance of activeInstances) {
    for (const database of instance.databases) {
      const target = buildConnectionTarget(instance, database);
      const suffix = buildToolSuffix(instance, database);
      const descriptionSuffix = buildToolDescription(instance, database);

      const toolDefinitions = [
        {
          baseName: 'query',
          description: `Execute a SELECT query on the MySQL database${descriptionSuffix}`,
          inputSchema: {
            type: 'object',
            properties: {
              sql: {
                type: 'string',
                description: 'The SQL SELECT query to execute',
              },
            },
            required: ['sql'],
          },
        },
        {
          baseName: 'execute',
          description: `Execute an INSERT, UPDATE, or DELETE query on the MySQL database${descriptionSuffix}`,
          inputSchema: {
            type: 'object',
            properties: {
              sql: {
                type: 'string',
                description: 'The SQL query to execute',
              },
            },
            required: ['sql'],
          },
        },
        {
          baseName: 'list_tables',
          description: `List all tables in the database${descriptionSuffix}`,
          inputSchema: {
            type: 'object',
            properties: {},
          },
        },
        {
          baseName: 'describe_table',
          description: `Describe the structure of a table${descriptionSuffix}`,
          inputSchema: {
            type: 'object',
            properties: {
              table: {
                type: 'string',
                description: 'The name of the table to describe',
              },
            },
            required: ['table'],
          },
        },
      ];

      for (const definition of toolDefinitions) {
        const name = `${definition.baseName}${suffix}`;
        tools.push({
          name,
          description: definition.description,
          inputSchema: definition.inputSchema,
        });

        toolRegistry.set(name, {
          ...target,
          baseName: definition.baseName,
        });
      }
    }
  }

  toolCatalog = tools;
  return tools;
}

function getSqlType(sql) {
  const upperSql = sql.trim().toUpperCase();
  for (const keyword of DDL_KEYWORDS) {
    if (upperSql.startsWith(keyword)) return 'DDL';
  }
  for (const keyword of DML_KEYWORDS) {
    if (upperSql.startsWith(keyword)) return 'DML';
  }
  return 'OTHER';
}

function checkPermission(sql, toolTarget) {
  const sqlType = getSqlType(sql);
  if (sqlType === 'DDL' && !toolTarget.allowDDL) {
    throw new Error('DDL operations are not allowed. Set ALLOW_DDL=true to enable.');
  }
  if (sqlType === 'DML' && !toolTarget.allowDML) {
    throw new Error('DML operations are not allowed. Set ALLOW_DML=true to enable.');
  }
}

/**
 * 方法说明：创建连接条目并初始化默认状态
 *
 * @return {object} 连接条目对象
 */
function createConnectionEntry() {
  return {
    conn: null,
    state: 'idle',
    connectPromise: null,
    keepAliveTimer: null,
    reconnectTimer: null,
    keepAliveInFlight: false,
    lastSuccessAt: null,
    lastFailureAt: null,
    failureCount: 0,
    reconnectCount: 0,
    waitTimeoutChecked: false,
  };
}

/**
 * 方法说明：按目标获取连接条目，不存在时自动创建
 *
 * @param {object} target 连接目标配置
 * @return {object} 连接条目对象
 */
function getConnectionEntry(target) {
  let entry = connectionEntries.get(target.key);
  if (!entry || entry.state === 'closed') {
    entry = createConnectionEntry();
    connectionEntries.set(target.key, entry);
  }

  return entry;
}

/**
 * 方法说明：创建数据库连接并同步更新连接状态
 *
 * @param {object} target 连接目标配置
 * @param {object} entry 连接条目对象
 * @return {Promise<object>} mysql2 连接对象
 */
async function createConnection(target, entry) {
  // 【关键逻辑】根据失败历史区分首次连接与重连状态
  entry.state = entry.failureCount > 0 || entry.reconnectCount > 0 ? 'reconnecting' : 'connecting';

  const conn = await mysql.createConnection({
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database: target.database,
    supportBigNumbers: true,
    bigNumberStrings: true,
    timezone: target.timezone,
    dateStrings: true,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
  });

  await conn.execute(`SET time_zone = '${target.timezone}'`);
  entry.conn = conn;
  entry.state = 'ready';
  entry.lastSuccessAt = Date.now();
  entry.failureCount = 0;
  stopReconnect(entry);
  return conn;
}

async function isConnectionValid(conn) {
  try {
    await conn.ping();
    return true;
  } catch {
    return false;
  }
}

/**
 * 方法说明：停止心跳定时器并重置运行标记
 *
 * @param {object} entry 连接条目对象
 */
function stopKeepAlive(entry) {
  if (!entry) {
    return;
  }

  if (entry.keepAliveTimer) {
    clearInterval(entry.keepAliveTimer);
    entry.keepAliveTimer = null;
  }

  entry.keepAliveInFlight = false;
}

/**
 * 方法说明：停止重连定时器，避免重复调度自动重连
 *
 * @param {object} entry 连接条目对象
 */
function stopReconnect(entry) {
  if (!entry) {
    return;
  }

  if (entry.reconnectTimer) {
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }
}

/**
 * 方法说明：根据连续失败次数计算指数退避时长
 *
 * @param {number} failureCount 连续失败次数
 * @return {number} 重连延迟毫秒数
 */
function getReconnectDelayMs(failureCount) {
  const delays = [1000, 2000, 5000, 10000, 30000];
  const index = Math.min(Math.max(failureCount - 1, 0), delays.length - 1);
  return delays[index];
}

/**
 * 方法说明：销毁连接条目中的连接资源
 *
 * @param {object} entry 连接条目对象
 * @param {object} [options] 销毁选项
 * @param {boolean} [options.markClosed=false] 是否标记为已关闭
 */
async function destroyConnection(entry, options = {}) {
  const { markClosed = false } = options;
  stopKeepAlive(entry);
  if (markClosed) {
    stopReconnect(entry);
  }

  if (!entry) {
    return;
  }

  const conn = entry.conn;
  entry.conn = null;
  entry.connectPromise = null;
  entry.state = markClosed ? 'closed' : 'idle';

  if (!conn) {
    return;
  }

  try {
    await conn.end();
  } catch (error) {
    try {
      if (typeof conn.destroy === 'function') {
        conn.destroy();
      }
    } catch {
      // Ignore cleanup errors during shutdown or reconnect.
    }
  }
}

/**
 * 方法说明：在心跳失败后按指数退避策略调度自动重连
 *
 * @param {object} target 连接目标配置
 * @param {object} entry 连接条目对象
 */
function scheduleReconnect(target, entry) {
  if (!entry || entry.state === 'closed' || entry.reconnectTimer || shuttingDown) {
    return;
  }

  const delayMs = getReconnectDelayMs(entry.failureCount);
  entry.state = 'reconnecting';
  entry.reconnectCount += 1;
  const attempt = entry.reconnectCount;

  log('Reconnect scheduled', {
    target: target.label,
    attempt,
    backoffDelayMs: delayMs,
  });

  // 【关键逻辑】同一连接在任意时刻只允许存在一个待执行的重连任务
  entry.reconnectTimer = setTimeout(() => {
    entry.reconnectTimer = null;

    // 【异常处理】已关闭的连接不再继续发起自动重连
    if (entry.state === 'closed' || shuttingDown) {
      return;
    }

    entry.state = 'reconnecting';

    // 【关键逻辑】重连统一复用 ensureConnection，避免旁路创建连接破坏单飞控制
    void ensureConnection(target)
      .then(() => {
        entry.failureCount = 0;
        log('Reconnect succeeded', {
          target: target.label,
          attempt,
        });
      })
      .catch((error) => {
        log('Reconnect failed', {
          target: target.label,
          attempt,
          error: error.message,
        });
        scheduleReconnect(target, entry);
      });
  }, delayMs);
}

/**
 * 方法说明：为指定连接启动心跳保活
 *
 * @param {object} target 连接目标配置
 * @param {object} entry 连接条目对象
 */
function startKeepAlive(target, entry) {
  if (!target.keepAliveEnabled || entry.keepAliveTimer) {
    return;
  }

  const runKeepAlive = async () => {
    // 【分支判断】进入关闭流程后不再执行心跳，避免关闭期间继续访问数据库
    if (shuttingDown) {
      return;
    }

    if (entry.keepAliveInFlight) {
      return;
    }

    entry.keepAliveInFlight = true;

    try {
      const conn = entry.conn;
      if (!conn || entry.state !== 'ready') {
        return;
      }

      await conn.execute(target.keepAliveSql);
      entry.lastSuccessAt = Date.now();
      entry.failureCount = 0;
      log('Keepalive succeeded', {
        target: target.label,
        timestamp: new Date(entry.lastSuccessAt).toISOString(),
      });
    } catch (error) {
      // 【异常处理】心跳失败后销毁失效连接，并立即进入自动重连流程
      entry.lastFailureAt = Date.now();
      entry.failureCount += 1;
      log('Keepalive failed', {
        target: target.label,
        error: error.message,
      });
      await destroyConnection(entry);
      scheduleReconnect(target, entry);
    } finally {
      entry.keepAliveInFlight = false;
    }
  };

  const timer = setInterval(() => {
    // 【异常处理】显式消费异步心跳任务异常，避免定时器产生未处理的 Promise 拒绝
    void runKeepAlive().catch((error) => {
      entry.keepAliveInFlight = false;
      log('Keepalive loop crashed', {
        target: target.label,
        error: error.message,
      });
    });
  }, target.keepAliveIntervalMs);

  entry.keepAliveTimer = timer;
}

/**
 * 方法说明：首次建连成功后读取 wait_timeout，并检查心跳间隔是否存在超时风险
 *
 * @param {object} target 连接目标配置
 * @param {object} entry 连接条目对象
 * @param {object} conn mysql2 连接对象
 */
async function checkWaitTimeout(target, entry, conn) {
  if (entry.waitTimeoutChecked) {
    return;
  }

  entry.waitTimeoutChecked = true;

  try {
    const [rows] = await conn.query('SELECT @@wait_timeout AS wait_timeout');
    const waitTimeoutSeconds = Number.parseInt(rows?.[0]?.wait_timeout, 10);

    // 【分支判断】只有拿到有效的 wait_timeout 数值时，才进行保活间隔风险检查
    if (!Number.isFinite(waitTimeoutSeconds)) {
      log('Warning: failed to parse MySQL wait_timeout', {
        target: target.label,
      });
      return;
    }

    // 【关键逻辑】心跳间隔必须严格小于 wait_timeout，否则连接可能在心跳前已被服务端回收
    if (target.keepAliveIntervalMs >= waitTimeoutSeconds * 1000) {
      log('Warning: keepalive interval is not shorter than MySQL wait_timeout', {
        target: target.label,
        keepAliveIntervalMs: target.keepAliveIntervalMs,
        waitTimeoutSeconds,
      });
    }
  } catch (error) {
    // 【异常处理】wait_timeout 观测失败不影响正常建连，仅记录诊断信息
    log('Warning: failed to inspect MySQL wait_timeout', {
      target: target.label,
      error: error.message,
    });
  }
}

/**
 * 方法说明：确保目标连接可用，并通过单飞 Promise 避免并发重复建连
 *
 * @param {object} target 连接目标配置
 * @return {Promise<object>} 可用连接对象
 */
async function ensureConnection(target) {
  const entry = getConnectionEntry(target);
  if (entry.connectPromise) {
    return entry.connectPromise;
  }

  // 【关键逻辑】同一个 target 的并发请求共享同一个建连 Promise
  const connectPromise = (async () => {
    if (entry.conn) {
      const isValid = await isConnectionValid(entry.conn);
      if (isValid) {
        entry.state = 'ready';
        entry.failureCount = 0;
        stopReconnect(entry);
        await checkWaitTimeout(target, entry, entry.conn);
        startKeepAlive(target, entry);
        return entry.conn;
      }

      // 【异常处理】旧连接已失效时，先清理资源再重建连接
      log('Connection was invalid, reconnecting', {
        target: target.label,
      });
      entry.lastFailureAt = Date.now();
      entry.failureCount += 1;
      entry.reconnectCount += 1;
      await destroyConnection(entry);
    }

    try {
      const conn = await createConnection(target, entry);
      log('Connected to MySQL target', {
        target: target.label,
      });
      await checkWaitTimeout(target, entry, conn);
      startKeepAlive(target, entry);
      return conn;
    } catch (error) {
      // 【异常处理】建连失败时记录失败信息，并恢复到可再次重试的空闲状态
      entry.lastFailureAt = Date.now();
      entry.failureCount += 1;
      entry.state = 'idle';
      throw error;
    }
  })();

  entry.connectPromise = connectPromise;

  try {
    return await connectPromise;
  } finally {
    if (entry.connectPromise === connectPromise) {
      entry.connectPromise = null;
    }
  }
}

/**
 * 方法说明：启动阶段按目标列表执行可选预建连，并为每个目标分别记录结果
 *
 * @param {object[]} targets 待预建连的目标列表
 * @param {object} [dependencies] 可注入依赖，便于测试
 * @param {Function} [dependencies.ensureConnection] 建连函数
 * @param {Function} [dependencies.log] 日志函数
 */
async function preconnectTargetsOnStartup(targets, dependencies = {}) {
  const ensureConnectionFn = dependencies.ensureConnection ?? ensureConnection;
  const logFn = dependencies.log ?? log;

  // 【关键逻辑】启动预建连必须并行执行，并且单个目标失败不能中断整个启动流程
  const results = await Promise.allSettled(
    targets.map((target) => ensureConnectionFn(target))
  );

  for (const [index, result] of results.entries()) {
    const target = targets[index];

    // 【分支判断】成功和失败分别记录结构化日志，便于启动阶段快速定位异常目标
    if (result.status === 'fulfilled') {
      logFn('Startup preconnect succeeded', {
        target: target.label,
      });
      continue;
    }

    logFn('Startup preconnect failed', {
      target: target.label,
      error: result.reason?.message ?? String(result.reason),
    });
  }
}

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: toolCatalog };
});

/**
 * 方法说明：处理 MCP 工具调用请求，并根据工具类型执行对应 SQL
 *
 * @param {object} request MCP 工具调用请求
 * @param {object} [dependencies] 可注入依赖，便于测试
 * @param {Function} [dependencies.resolveToolTarget] 工具名到目标配置的解析函数
 * @param {Function} [dependencies.ensureConnection] 获取数据库连接的函数
 * @return {Promise<object>} MCP 工具调用响应
 */
async function handleCallToolRequest(request, dependencies = {}) {
  const resolveToolTarget = dependencies.resolveToolTarget ?? ((toolName) => toolRegistry.get(toolName));
  const ensureConnectionFn = dependencies.ensureConnection ?? ensureConnection;
  const buildConnectionStatusSnapshotFn = dependencies.buildConnectionStatusSnapshot ?? buildConnectionStatusSnapshot;
  const { name, arguments: args } = request.params;

  try {
    const toolTarget = resolveToolTarget(name);
    if (!toolTarget) {
      throw new Error(`Unknown tool: ${name}`);
    }

    // 【关键逻辑】全局状态工具不依赖实时建连，直接返回当前连接快照即可
    if (toolTarget.baseName === 'connection_status') {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(buildConnectionStatusSnapshotFn(), null, 2),
          },
        ],
      };
    }

    const conn = await ensureConnectionFn(toolTarget);

    switch (toolTarget.baseName) {
      case 'query': {
        const sqlType = getSqlType(args.sql);
        if (sqlType === 'DDL') {
          throw new Error('DDL operations are not allowed in query tool. Use execute tool instead.');
        }
        if (sqlType === 'DML') {
          throw new Error('DML operations are not allowed in query tool. Use execute tool instead.');
        }
        // 【关键逻辑】用户输入 SQL 一律走 query，避免大量不同语句占满 prepared statement 缓存
        const [rows] = await conn.query(args.sql);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(rows, null, 2),
            },
          ],
        };
      }

      case 'execute': {
        checkPermission(args.sql, toolTarget);
        // 【关键逻辑】执行类工具同样走 query，避免多样化 SQL 导致 prepared statement 膨胀
        const [result] = await conn.query(args.sql);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  affectedRows: result.affectedRows,
                  insertId: result.insertId,
                  changedRows: result.changedRows,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      case 'list_tables': {
        const [rows] = await conn.query('SHOW TABLES');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(rows, null, 2),
            },
          ],
        };
      }

      case 'describe_table': {
        const escapedTable = String(args.table).replace(/`/g, '``');
        const [rows] = await conn.query(`DESCRIBE \`${escapedTable}\``);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(rows, null, 2),
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return {
      content: [
        {
          type: 'text',
          text: `Error: ${error.message}`,
        },
      ],
      isError: true,
    };
  }
}

server.setRequestHandler(CallToolRequestSchema, handleCallToolRequest);

async function closeAllConnections() {
  const entries = [...connectionEntries.values()];

  // 【步骤1】先取消所有待执行的重连任务，避免关闭过程中再次触发建连
  for (const entry of entries) {
    stopReconnect(entry);
  }

  // 【步骤2】并发等待所有连接释放完成，确保不会遗漏任何异步清理任务
  const results = await Promise.allSettled(
    entries.map((entry) => destroyConnection(entry, { markClosed: true }))
  );

  connectionEntries.clear();

  const rejected = results
    .filter((result) => result.status === 'rejected')
    .map((result) => result.reason);

  // 【异常处理】即使个别连接清理失败，也要在所有清理都完成后统一抛错
  if (rejected.length > 0) {
    throw new AggregateError(rejected, 'Failed to close one or more MySQL connections.');
  }
}

let shuttingDown = false;
let shutdownPromise = null;

/**
 * 方法说明：等待关闭流程完成，并在超过限定时间后强制退出进程
 *
 * @param {Promise<void>} cleanupPromise 关闭流程 Promise
 * @param {object} dependencies 可注入依赖
 * @param {string} dependencies.signal 触发关闭的信号名
 * @param {Function} dependencies.setTimeout 定时器函数
 * @param {Function} dependencies.clearTimeout 清理定时器函数
 * @param {Function} dependencies.log 日志函数
 * @param {Function} dependencies.exit 进程退出函数
 * @return {Promise<{timedOut: boolean}>} 关闭结果
 */
function waitForShutdownCleanup(cleanupPromise, dependencies) {
  const {
    signal,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    log: logFn,
    exit: exitFn,
  } = dependencies;

  return new Promise((resolve, reject) => {
    const timeoutId = setTimeoutFn(() => {
      logFn('Shutdown timeout reached, forcing exit', {
        signal,
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
      });
      exitFn(1);
      resolve({ timedOut: true });
    }, SHUTDOWN_TIMEOUT_MS);

    cleanupPromise
      .then(() => {
        clearTimeoutFn(timeoutId);
        resolve({ timedOut: false });
      })
      .catch((error) => {
        clearTimeoutFn(timeoutId);
        reject(error);
      });
  });
}

/**
 * 方法说明：统一处理关闭流程中的异常，记录错误后以失败状态退出
 *
 * @param {string} signal 触发关闭的信号名
 * @param {Error} error 关闭阶段抛出的异常
 * @param {object} [dependencies] 可注入依赖
 * @param {Function} [dependencies.errorLogger] 错误输出函数
 * @param {Function} [dependencies.exit] 进程退出函数
 */
function handleShutdownError(signal, error, dependencies = {}) {
  const errorLogger = dependencies.errorLogger ?? console.error;
  const exitFn = dependencies.exit ?? process.exit;

  errorLogger(new Error(`Shutdown failed after ${signal}: ${error.message}`));
  exitFn(1);
}

/**
 * 方法说明：构造信号关闭处理器，通过 .catch() 显式消费关闭异常
 *
 * @param {string} signal 触发关闭的信号名
 * @param {object} [dependencies] 可注入依赖
 * @return {Function} 可注册到 process.on 的处理函数
 */
function createSignalShutdownHandler(signal, dependencies = {}) {
  const shutdownFn = dependencies.shutdown ?? shutdown;
  const errorLogger = dependencies.errorLogger ?? console.error;
  const exitFn = dependencies.exit ?? process.exit;

  return () => {
    shutdownFn(signal).catch((error) => {
      handleShutdownError(signal, error, {
        errorLogger,
        exit: exitFn,
      });
    });
  };
}

/**
 * 方法说明：构造未捕获异常处理器，先输出原始异常，再走统一关闭流程
 *
 * @param {object} [dependencies] 可注入依赖
 * @return {Function} 未捕获异常处理函数
 */
function createUncaughtExceptionHandler(dependencies = {}) {
  const shutdownFn = dependencies.shutdown ?? shutdown;
  const errorLogger = dependencies.errorLogger ?? console.error;
  const exitFn = dependencies.exit ?? process.exit;

  return (error) => {
    errorLogger(error);
    shutdownFn('uncaughtException').catch((shutdownError) => {
      handleShutdownError('uncaughtException', shutdownError, {
        errorLogger,
        exit: exitFn,
      });
    });
  };
}

/**
 * 方法说明：执行优雅关闭，先停止 MCP 服务，再释放数据库连接资源
 *
 * @param {string} signal 触发关闭的信号名
 * @param {object} [dependencies] 可注入依赖
 * @return {Promise<void>} 关闭完成 Promise
 */
async function shutdown(signal, dependencies = {}) {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  const serverRef = dependencies.server ?? server;
  const closeAllConnectionsFn = dependencies.closeAllConnections ?? closeAllConnections;
  const exitFn = dependencies.exit ?? process.exit;
  const logFn = dependencies.log ?? log;
  const setTimeoutFn = dependencies.setTimeout ?? global.setTimeout;
  const clearTimeoutFn = dependencies.clearTimeout ?? global.clearTimeout;

  shuttingDown = true;
  logFn(`Shutting down due to ${signal}...`);

  shutdownPromise = (async () => {
    // 【步骤1】先关闭 MCP Server，阻止新的工具请求进入关闭流程
    const cleanupPromise = (async () => {
      await serverRef.close();

      // 【步骤2】再关闭所有数据库连接，确保协议层先停止接收新请求
      await closeAllConnectionsFn();
    })();

    const result = await waitForShutdownCleanup(cleanupPromise, {
      signal,
      setTimeout: setTimeoutFn,
      clearTimeout: clearTimeoutFn,
      log: logFn,
      exit: exitFn,
    });

    // 【分支判断】超时分支已经执行强制退出，这里不再重复返回成功退出码
    if (!result.timedOut) {
      exitFn(0);
    }
  })();

  return shutdownPromise;
}

/**
 * 方法说明：重置关闭状态，供单元测试隔离 shutdown 相关全局状态
 */
function resetShutdownStateForTest() {
  shuttingDown = false;
  shutdownPromise = null;
}

process.on('SIGINT', createSignalShutdownHandler('SIGINT'));

process.on('SIGTERM', createSignalShutdownHandler('SIGTERM'));

process.on('uncaughtException', createUncaughtExceptionHandler());

async function main() {
  try {
    mysqlInstances = loadMySqlInstances();
    activeInstances = mysqlInstances.filter((instance) => instance.enabled !== false);

    if (activeInstances.length === 0) {
      throw new Error('No enabled MySQL instances configured. Set enabled=true on at least one instance.');
    }

    buildToolCatalog();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);

  if (sharedDefaults.preconnect) {
    const targets = listConnectionTargets();

    if (targets.length > 0) {
      log('Startup preconnect enabled', {
        targetCount: targets.length,
      });
      await preconnectTargetsOnStartup(targets);
    }
  }

  log('MCP MySQL Long Connect Server started.');
  log(`Configured instances: ${mysqlInstances.length}`);
  log(`Enabled instances: ${activeInstances.length}`);

  for (const instance of mysqlInstances) {
    const status = instance.enabled === false ? 'disabled' : 'enabled';
    log(`Instance ${instance.name} [${status}]: ${instance.host}:${instance.port} -> ${instance.databases.join(', ')}`);
  }

  const maxKeepAlive = Math.max(...activeInstances.map((instance) => instance.keepAliveIntervalMs));
  if (maxKeepAlive >= 300000) {
    log('Warning: at least one keepalive interval is not shorter than 5 minutes. For token-based auth, use a shorter interval.');
  }
}

const isDirectExecution = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false;

if (isDirectExecution) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

/**
 * 方法说明：测试中覆写已启用实例列表，便于验证工具目录和状态快照
 *
 * @param {object[]} instances 已启用实例列表
 */
function setActiveInstancesForTest(instances) {
  activeInstances = instances;
}

export {
  buildConnectionStatusSnapshot,
  buildToolCatalog,
  connectionEntries,
  createSignalShutdownHandler,
  createUncaughtExceptionHandler,
  createSharedDefaults,
  createConnectionEntry,
  createConnection,
  closeAllConnections,
  destroyConnection,
  ensureConnection,
  getConnectionEntry,
  handleShutdownError,
  handleCallToolRequest,
  normalizeInstanceConfig,
  preconnectTargetsOnStartup,
  resetShutdownStateForTest,
  scheduleReconnect,
  setActiveInstancesForTest,
  shutdown,
  startKeepAlive,
  stopReconnect,
  stopKeepAlive,
  waitForShutdownCleanup,
};
