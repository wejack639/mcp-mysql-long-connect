# MCP MySQL Long Connect 心跳保活优化 — 开发设计文档

> **Plan-ID**: 03221202-01-brainstorm-keepalive-design
> **项目**: `/Users/domino/develop/IdeaProjects/mcp/mcp-mysql-long-connect`
> **主入口**: [index.js](file:///Users/domino/develop/IdeaProjects/mcp/mcp-mysql-long-connect/index.js)

## 1. 设计概述

用户反馈 `mcp-mysql-long-connect` 的心跳保活功能"感觉没有生效"。经 4 个 AI Agent（2 × Codex 架构师、Claude 实现者、Claude 审查+调试）联合分析后，确认存在 **多个根因** 共同导致心跳机制形同虚设。本文档给出完整修复和优化方案。

## 2. 多视角分析

### 🔴 各模型共识（全票通过）

| 问题 | 影响 | 发现者 |
|------|------|--------|
| **心跳失败后不重连** — `startKeepAlive` catch 中只销毁连接，不触发重建 | 连接断开后变成"僵尸"，直到下次工具调用才恢复 | 全部 4 个 Agent |
| **`getConnection` 无并发控制** — 异步间隙允许多个创建操作同时进行 | 连接泄漏，MySQL 端 fd 积累 | 全部 4 个 Agent |
| **惰性建连** — 启动时不创建连接，keepalive 定时器不存在 | 如果长期无工具调用，连接根本不存在，心跳无从谈起 | Architect-1, Implementer |
| **`execute()` 滥用** — 用户任意 SQL 走 prepared statement | `max_prepared_stmt_count` 耗尽风险 | Implementer, Debugger, Reviewer |
| **`timezone` SQL 注入** — 字符串直接拼入 `SET time_zone` | 配置被篡改时可注入任意 SQL | Architect-1, Debugger, Reviewer |

### 🟡 部分模型指出

| 问题 | 发现者 |
|------|--------|
| MySQL `wait_timeout` 可能短于心跳间隔（云数据库场景） | Architect-2, Reviewer, Debugger |
| `setInterval` 异步回调的未捕获 rejection | Debugger |
| `shutdown` 中 `process.exit(0)` 未等待 server 关闭 | Debugger |
| TCP keepalive 与应用层 keepalive 职责不清 | Implementer, Reviewer |

### 🟢 争议点

| 议题 | Architect-1 | Architect-2 | Reviewer |
|------|-------------|-------------|---------|
| 是否升级为连接池 | 暂不升级，先补齐单连接生命周期 | 同意分步，但标注长期必须升级 | 单连接可接受，但应评估 |

**最终决策**：本次**保留单连接模型**，通过引入连接管理器 + Promise 单飞 + 自动重连彻底解决问题。连接池作为后续增强。

## 3. 设计决策

### 核心修复方案：连接管理器状态机

引入 `ConnectionEntry` 数据结构替代当前散落的 3 个 Map（`connections`、`keepAliveTimers`、`keepAliveRunning`）：

```javascript
// ConnectionEntry 结构
{
  conn: null,                    // mysql2 Connection
  state: 'idle',                 // idle | connecting | ready | reconnecting | closed
  connectPromise: null,          // 并发请求共享的 Promise
  keepAliveTimer: null,          // setInterval ID
  keepAliveInFlight: false,      // 防抖标志
  lastSuccessAt: null,           // 最近心跳成功时间
  lastFailureAt: null,           // 最近失败时间
  failureCount: 0,               // 连续失败次数
  reconnectCount: 0,             // 总重连次数
}
```

### 关键行为变化

1. **心跳失败 → 自动重连**（带指数退避：1s → 2s → 5s → 10s → 30s，上限 30s）
2. **启动时预建连**（可选，通过 `MYSQL_PRECONNECT=true` 控制）
3. **`getConnection` Promise 单飞**：同一 target 并发请求共享同一个创建 Promise
4. **用户 SQL 使用 `conn.query()` 替代 `conn.execute()`**
5. **`timezone` 白名单校验**：正则 `^[+-]?\d{2}:\d{2}$`
6. **新增 `connection_status` MCP 工具**：返回各连接的状态、最近心跳时间、重连次数

## 4. 约束条件

- ✅ MCP 协议完全兼容（`@modelcontextprotocol/sdk`）
- ✅ 环境变量接口完全向后兼容
- ✅ 单实例/多实例配置方式不变
- ✅ 工具命名规则不变
- ⚠️ **行为变化**：若开启预建连，启动时即连接数据库（需要 `MYSQL_PRECONNECT=true` 显式启用）

## 5. 任务分解（TOT，按依赖顺序）

### Task 1: 重构连接管理 — 引入 ConnectionEntry
- **文件**: [index.js](file:///Users/domino/develop/IdeaProjects/mcp/mcp-mysql-long-connect/index.js)
- **变更**:
  - 移除 `connections`、`keepAliveTimers`、`keepAliveRunning` 三个 Map
  - 引入 `connectionEntries = new Map<string, ConnectionEntry>()`
  - 重构 `getConnection()` 为 `ensureConnection()`，内置 Promise 单飞
  - 重构 `createConnection()` 更新 `ConnectionEntry.state`
  - 重构 `destroyConnection()` 接受 `ConnectionEntry` 而非裸参数

### Task 2: 修复心跳失败后自动重连
- **文件**: [index.js](file:///Users/domino/develop/IdeaProjects/mcp/mcp-mysql-long-connect/index.js)
- **变更**:
  - `startKeepAlive` catch 分支中调用 `scheduleReconnect(target, entry)`
  - 实现 `scheduleReconnect()`：指数退避（1s/2s/5s/10s/30s），最大重试无上限（始终尝试）
  - `setInterval` 回调增加 `.catch()` 兜底

### Task 3: 安全修复
- **文件**: [index.js](file:///Users/domino/develop/IdeaProjects/mcp/mcp-mysql-long-connect/index.js)
- **变更**:
  - `timezone` 参数增加正则校验 `^[+-]?\d{2}:\d{2}$`
  - 用户 SQL 从 `conn.execute()` 改为 `conn.query()`
  - 内部固定 SQL（`SHOW TABLES`、`DESCRIBE`、心跳 SQL）保留 `conn.query()`

### Task 4: 可观测性增强
- **文件**: [index.js](file:///Users/domino/develop/IdeaProjects/mcp/mcp-mysql-long-connect/index.js)
- **变更**:
  - 心跳成功/失败/重连事件输出结构化日志
  - 新增 `connection_status` MCP 工具，返回各 target 的连接状态
  - 启动时检查 `keepAliveIntervalMs` 是否合理（<5 分钟警告已存在，增强为检查首次连接时查询 `@@wait_timeout`）

### Task 5: 可选的启动预建连
- **文件**: [index.js](file:///Users/domino/develop/IdeaProjects/mcp/mcp-mysql-long-connect/index.js)
- **变更**:
  - 新增 `MYSQL_PRECONNECT` 环境变量（默认 `false`）
  - `main()` 中 `server.connect()` 之后（若 `preconnect=true`）遍历所有 target 并行调用 `ensureConnection()`
  - 预建连失败不阻止启动，仅输出警告

### Task 6: 优雅关闭完善
- **文件**: [index.js](file:///Users/domino/develop/IdeaProjects/mcp/mcp-mysql-long-connect/index.js)
- **变更**:
  - `shutdown` 中先调用 `server.close()`，再关闭所有连接
  - 确保所有 `await` 被正确等待

## 6. 风险与缓解

| 风险 | 概率 | 影响 | 缓解 |
|------|------|------|------|
| 重连风暴（心跳持续失败，频繁重连） | 中 | MySQL 服务端负载 | 指数退避 + 最大间隔 30s |
| 预建连导致启动慢或失败 | 低 | 用户体验 | 默认关闭，失败不阻塞 |
| `query()` 替代 `execute()` 后行为差异 | 低 | 查询结果格式 | mysql2 中 query/execute 返回格式一致 |
| 单连接仍无法应对高并发 | 中 | 请求排队 | MCP stdio 本身是串行的，影响有限 |

## 7. 测试策略

### 手动验证

1. **心跳失败重连测试**
   - 启动 MCP 服务器连接到本地 MySQL
   - 通过 `KILL CONNECTION <id>` 杀掉连接
   - 等待心跳间隔触发，观察 stderr 日志是否出现重连成功消息
   - 发起工具调用验证功能正常

2. **`connection_status` 工具测试**
   - 启动服务器后调用 `connection_status` 工具
   - 验证返回各连接的状态、心跳时间等信息

3. **配置校验测试**
   - 设置 `MYSQL_TIMEZONE="'+00:00'; DROP TABLE--"` 启动服务器
   - 验证启动失败并报错

4. **预建连测试**
   - 设置 `MYSQL_PRECONNECT=true` 启动
   - 观察日志确认启动时即建立连接
