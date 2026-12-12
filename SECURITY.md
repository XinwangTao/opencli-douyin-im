# 安全策略

## 报告漏洞

**不要开 public issue。** 请走 GitHub 的
[Private Vulnerability Reporting / Security Advisory](https://github.com/XinwangTao/opencli-douyin-im/security/advisories/new)，
或在仓库 Security 标签页点「Report a vulnerability」。

请附上：影响范围、复现步骤、opencli 与 Node 版本、以及是否涉及凭据或数据外泄。
收到后会在 7 天内给出首次响应。

## 明确**不算**漏洞的事

这些是设计如此，报上来会被关掉：

- **需要登录态才能用**：适配器复用你 Chrome 里已登录的 `douyin.com` 会话，
  不额外存密码、不存 token、不导出 cookie。没有登录态就该失败。
- **平台改版后失效**：依赖抖音网页端 DOM 与私有接口，改版即失效是预期，
  按 bug 提，不要按安全漏洞提。
- **账号被风控 / 限流**：高频调用会被平台限制，请自行控制频率（见 README 免责声明）。
- **只读命令把会话标为已读**：点开会话就会触发，是平台行为。
- **`--limit` 拿不满**：返回 `truncated=true`，属设计内降级，不是数据泄露。

## 仓库里不要提交的东西

以下文件含**真实数据**，已在 `.gitignore` 里，请勿强行 `git add -f`：

- `tools\.digest-state.json`：摘要去重基线（含真实评论 cid）
- `tools\.archive\`：评论存档（真实昵称 / 正文 / 视频）
- `tools\bench-baseline.json`：性能基线（含真实群名与视频 ID）

如果你怀疑这些文件曾经进过历史，请走上面的私下报告渠道，不要在 issue 里贴内容。
