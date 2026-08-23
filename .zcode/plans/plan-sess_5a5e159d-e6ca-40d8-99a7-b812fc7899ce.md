# OCR 智能校验 — 独立模块实施方案（v2，已采纳三点补充）

## 范围（已确认）
- **仅新建 2 个文件**：`utils/validate.js` + `scripts/test-validate.js`
- **完全不改动** `pages/ocr-extract/` 系列文件（规避 B0823-9 合并冲突）；集成所需的 JS 调用、WXML 卡片、WXSS 样式、二次确认弹窗片段以**注释形式写在模块头部**，合并后复制粘贴即用
- 三条规则全部实现；多色场景做全局平衡校验 + 组内防御性校验（组小计 OCR 识别留接口，本期不实现）

## 文件 1：utils/validate.js（新建）

CommonJS 风格（同 utils/calc.js），纯函数、零页面依赖，小程序运行时与 Node 均可直接运行。

### 输入契约
```js
validateOcrResult(data, options)
// data：直接传页面 data 快照（多余字段忽略）
//   - colorGroups: [{ key, name, entries:[{name, qty}], total, pendingSizes, ... }]
//   - blocks（可选）: [{ id, text, tag }] → 推导全局总数(tag==='quantity') + 可疑文本扫描
//   - totalQuantity（可选）: 显式覆盖，优先于 blocks 推导
// options: { outlierRatio: 0.6 }
```
总数推导复刻 `ocr-extract.js:460-464` numberTag 逻辑（join → 去千分位逗号 → 首个数字，兼容小数）。

### 返回契约
```js
{ ok, hasData, errorCount,
  errors: [{ type:'balance'|'continuity'|'outlier'|'text',
             level:'error'|'warn', groupKey, groupName, message }],
  summary }  // '检测到 N 处异常，请核对' / '数据校验通过，总数匹配'
```

### 三条规则
**① 数量平衡（balance / error）**
- 全局：Σ 所有组 entries qty ≠ 总数 → `数量不平：各尺码合计(155) ≠ 总数(200)`；总数为空/解析失败或全组配对数为 0 → 跳过
- 防御性：组内 `group.total` ≠ Σ entries → `黑色组合计字段(50)与分项和(20)不符`（兜底 ocr-extract.js:139/299/337 三处维护点失守；全局校验以 Σ entries 为准，不受脏 total 影响）
- 预留 `groupTotal` 接口注释（未来每组小计校验）

**② 尺码连续性（continuity / warn）**
- 自带 ALPHA_SIZES 副本（13 码，与 ocr-extract.js:637 同步注释，沿用项目拷贝惯例）
- 每组独立：entries ≥2 且全部为字母码才检查（数字码 100-250/均码/混排组跳过）
- 断档 → `尺码缺失：S~XL 之间未识别到 M、L 码，请确认是否漏识`

**③ 异常值/可疑文本（outlier、text / warn）**
- outlier：组内 entries ≥2，单码 qty / 组内合计 > 阈值(默认 0.6) → `数量异常：黑色组 S(90) 占合计(100)的 90%，请核对`
- text（v2 更新）：扫描 blocks 文本，**子串匹配** `/[0-9][OoIl]/`（覆盖 "5O"、"5O件" 等带单位文本）→ `识别文本异常：「5O件」疑似数字误识，请核对`。字符集不含大写 L/X，"2XL"、"S:100"、"黑100"、"S100" 均不误报；每块只报一次

### 模块头部注释：B0823-9 合并后集成指南（v2 更新挂点）
JS 挂点共 4 处，各一行 `this.setData({ validation: validate.validateOcrResult(this.data) })`：
1. `runOcr` setData 之后
2. `patchCur` 末尾（覆盖 undoSizeEntry/applySizeAssign 等全部组内变更）
3. `applyTagMenu` 之后（quantity 标签变更影响总数）
4. **`tapColorTab` 末尾**（颜色标签页切换；当前为全局校验属防御性冗余，并为将来"卡片只高亮当前组错误"预留钩子）

另附：WXML 校验卡片片段（绿✅通过态 / 红⚠️异常列表态，置于底部操作栏上方，`wx:if="{{validation.hasData}}"`）、WXSS 样式片段、`confirmExtract` 二次确认弹窗片段（仿 ocr-extract.js:405 modal 风格）。

## 文件 2：scripts/test-validate.js（新建）
仿 test-ocr-detect.js 的 check + 计数 + exit 骨架，直接 require（无需 vm）。用例：

1. 完美单 S=50/M=50/总数100 → ok
2. 总数不平（90 vs 100）→ balance error
3. 缺码（S、XL）→ continuity 提示 M、L
4. 多色全局不平（白100+黑20 vs 总数100）→ error；多色平衡通过用例
5. **多色全局平但组内不平（v2 新增）：白 S50+M50(total=100) + 黑 S20(total=50) + 总数120 → 全局 120=120 通过，黑色组防御性 error (20≠50)**
6. 无总数 → 跳过平衡不报错
7. outlier：90/100 报、50/50 不报、阈值 0.8 可配、单码组不报
8. **text 边界（v2 更新）："5O" 报、"5O件" 报、"S:100"/"黑100"/"2XL"/"S100" 不误报**
9. 数字码组 continuity 跳过
10. 空 entries + 无总数 → hasData:false

## 验证
`node scripts/test-validate.js` 全部通过（exit 0）。

## 明确不做
- 不改 pages/ocr-extract、order-edit、size-picker、cloudfunctions 任何文件
- 不做确认按钮禁用/弹窗的实际接线（仅注释片段交付）
- 不做"每组小计手动标记"新功能