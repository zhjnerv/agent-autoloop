# agent-autoloop

## 本 Fork 的维护范围

自有修改只提交到 `zhjnerv/agent-autoloop`，不向官方 `KKKKhazix/agent-autoloop` 推送、创建 PR 或发送评论。`main` 跟随官方；`office` 保存本 Fork 的扩展。运行实例的升级是独立操作，不随源码同步自动执行。具体见 [Fork 维护说明](docs/office-maintenance.md)。

改动提交前运行：

- `npm run format:check`
- `npm run typecheck`
- `npm run test:quick`（改动 `kernel/`、`protocol/`、`sim/` 时运行 `npm test`）

架构边界、零运行时依赖、插件规范、工作流 SHA 固定与文档链接均由 `tests/purity.test.ts` 与 `tests/guard-repo-rules.test.ts` 自动检查。
