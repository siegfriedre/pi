# 改动指导：生产打包（`npm run build`）自动压缩前端 JS 与 CSS

> **给内网 AI 的执行说明**：
> - 本改动**仅修改 1 个文件**：`daas-web/build.mjs`（约 18 行）；
> - **零新增第三方依赖**（直接复用已有构建期 `esbuild`），**不改动任何业务源码**（`public/`、`server/`、`.daas/` 保持原样便于开发调试）；
> - 仅在执行 `npm run build` 产出 `daas-web/dist/` 时，原地压缩 `dist/public/app.js`、`dist/public/loader.js`、`dist/public/styles.css`（缩短内部变量名与函数名、移除全部注释与换行、不生成 `.map` 文件）。

---

## 精确改动步骤（文件：`daas-web/build.mjs`）

### 定位方法
打开 `daas-web/build.mjs`，找到将 `['server', 'public', '.daas']` 拷贝到 `stage` 目录的循环（位于 `const built = await esbuild.build({` 正上方）。

### 修改前（查找原文）
```js
  for (const folder of ['server', 'public', '.daas']) {
    await cp(join(root, folder), join(stage, folder), {
      recursive: true,
      filter,
    });
  }
  const built = await esbuild.build({
```

### 修改后（完整替换为以下全部代码）
```js
  for (const folder of ['server', 'public', '.daas']) {
    await cp(join(root, folder), join(stage, folder), {
      recursive: true,
      filter,
    });
  }
  for (const asset of [
    { file: 'app.js', format: 'esm' },
    { file: 'loader.js', format: 'iife' },
    { file: 'styles.css' },
  ]) {
    const target = join(stage, 'public', asset.file);
    await esbuild.build({
      entryPoints: [target],
      outfile: target,
      allowOverwrite: true,
      bundle: true,
      minify: true,
      sourcemap: false,
      legalComments: 'none',
      target: ['es2022', 'chrome96'],
      ...(asset.format ? { format: asset.format } : {}),
    });
  }
  const built = await esbuild.build({
```

---

## 改完后的验收命令与自检项

1. 执行完整构建与检查：
   ```sh
   npm run check
   npm run build
   ```
2. 检查压缩产物（在仓库根目录执行）：
   - `daas-web/dist/public/app.js`、`loader.js`、`styles.css` 均已压缩为单行、无中文开发注释、无 `.map` 文件；
   - `daas-web/dist/public/loader.js` 中必须保留 `__DAAS_LOADER_CONFIG__` 与 `DaasAgent`（确保服务端动态注入与宿主调用正常）；
   - `daas-web/public/` 源码目录保持原样未受影响。
