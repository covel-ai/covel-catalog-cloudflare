# 目录策略续期与黑名单管理

## 自动续期

部署带有 Cron Trigger 的 Worker 后，Cloudflare 每天在 **03:37 UTC** 检查一次线上策略。如果策略仍然有效且剩余时间不超过 7 天，Worker 就沿用原有的全部规则，将 `sequence` 加 1，更新 `version` 和签发时间，有效期从续期时算起 30 天。续期无需重新采集目录，也不会改写 Git 仓库。

维护期间暂停续期。如果人工发布抢先完成，续期任务不能覆盖新规则。缺失或已经过期的策略需要人工恢复，目录与下载在此期间继续返回 503。检查 [线上策略](https://api.covel.cc/v1/policy) 的 `expiresAt` 和 Cloudflare 的 Cron 执行记录，单看 `/healthz` 无法确认目录可用。

## 人工变更或恢复

[`catalog/policy.json`](../catalog/policy.json) 保存人工审核的规则。仓库公开，规则和撤销原因也公开。凭据只放在 GitHub Environment Secrets 或 Cloudflare Worker Secrets。

1. 从 `GET /v1/policy` 核对当前规则和 **线上** `sequence`。自动续期后，仓库中的序号可能已落后。若接口返回 `policy_unavailable`，用运维凭据从 `GET /admin/status` 读取 `policy.sequence`，并核对上次审核发布的规则。
2. 编辑 `rules`，恢复服务时保留已审核的规则。将 `sequence` 设为线上序号加 1（首次发布用 1），填写新 `version`、当前 UTC `issuedAt` 和 30 天后的 `expiresAt`。
3. 审阅并提交到 `main`。提交本身不会发布策略。
4. 到仓库 Actions，选择 **Publish reviewed policy**，点击 **Run workflow**，选择 `main`。只有 `main` 可以取得 `catalog-policy` 环境的发布 Secret。
5. 确认工作流成功，复核线上序号、规则和有效期，并确认 [世界目录](https://api.covel.cc/v1/catalog?kind=worlds) 和 [插件目录](https://api.covel.cc/v1/catalog?kind=plugins) 都可读取。如果发布时序号发生冲突，重新核对线上规则和序号后再提交。

规则示例（数字仅示意，必须换成实际 GitHub numeric ID）：

```json
{
  "id": "withdraw-plugin-example",
  "kind": "plugins",
  "repositoryId": 123456789,
  "path": "plugins/example",
  "reason": "作者要求撤下此包",
  "createdAt": "2026-10-29T00:00:00.000Z"
}
```

删除 `path` 可撤销整个仓库；用 `ownerId` 可以撤销该所有者的包；`repositoryId` + 完整 `commitSha` 可以撤销特定提交；`contentHash` 或 `artifactSha256` 可以撤销已核验的内容或 ZIP。不要使用仓库名称替代 numeric ID。一个规则中的多个条件需要同时命中，多个规则之间任意命中即撤销。此部署最多接受 100 条当前规则。

新策略发布后立即用于查询、签票、旧票据、旧版本和缓存命中，无需等待采集或重打 ZIP。已传出的文件无法收回。策略缺失或过期时目录和下载拒绝服务，不会默默忽略过期黑名单。恢复误撤销需要删除对应规则并发布更高 sequence；不能回滚数据库或重用旧 sequence。

策略工作流只取得策略发布凭据，采集工作流只取得任务凭据。它们均不向前端提供密钥，也不运行包内脚本。
