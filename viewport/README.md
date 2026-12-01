# viewport

`node --test` 跑自检。

- `src/viewport.mjs` — dp/px 换算、设计稿缩放、安全区
- `src/foldable.mjs` — 折叠屏尺寸变化的监听时机、防抖、双断点滞回

静一静之后才重排、边界附近不来回切、同一段折叠重放两次结果一致，都由
`test/foldable.test.mjs` 覆盖（手动时钟，不依赖真实时间）。
