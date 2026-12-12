# tests

零依赖：只用 Node 内置 `node:test` + `node:assert/strict`。

```bash
npm install --ignore-scripts --no-audit --no-fund
npm test        # = node --test
```

- **不需要浏览器、抖音登录或网络**（CI 就是这种环境）。
- `node --test` 不加路径：Node 18 把目录参数当文件、Node 22+ 当 glob，写
  `tests/` 只会在其中一端报 `Cannot find module`。工作目录即仓库根。
- `_helpers.mjs` 不是测试文件。`tools/*.mjs` 是 CLI 入口（模块级
  `process.exitCode = main(...)`、无导出），所以 CSV/BOM 纯函数靠「原样复制 +
  只删入口行 + 补 export」加载，断言仍打在仓库真实代码上。
- 未覆盖：依赖 `page.evaluate` 的浏览器逻辑（probe/collector/send flow），
  只能由 `scripts/verify.ps1` 在真实页面验证，单测不造假 DOM。
