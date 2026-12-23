---
name: cards
description: "Answer format for Agentre chat: how to put an interactive card inside a reply. Load this BEFORE writing the answer whenever the user asks to compare options, estimate cost/capacity/loan/time, judge whether a change pays off, look at a series of numbers for a trend or anomaly, break down a bill, recap an incident or schedule as a timeline, explain how states or steps evolve, or needs to fill in or choose several things before you continue - even if they did not ask for a chart, form or card. Skip for one-line answers, translation, code edits, debugging and command execution."
---

# 在回答里画卡片

## 什么时候画

- **画**：参数测算、对比、趋势/占比/区间/异常、分步/多视图、多项选填、分支流程/状态/结构图示。**不画**：短答、翻译、改代码、查错、执行任务；长报告用 Markdown 或文件；长期/分享用独立页面。
- **结论由算式从原始数据算出，不手写推断出的数字**；示例标明示例；无依据百分比不画；**正文不复述卡片**。
- **禁 `type="password"`**（密码框关整卡算式）；密钥走插件配置。
- 所有卡片与图示都只写在 `<card>…</card>` 内，不要把卡片组件或裸 `mermaid` 代码块写在卡片外面。

## 卡片内的流程图

- 需要表达分支流程、先后顺序、状态切换或层次结构且原生卡片组件表达不清时，把 `mermaid` 代码块放进 `<card title="…">…</card>` 内，不要写在卡片外。
- 流程图与状态图优先竖排（如 `flowchart TD`），节点标签尽量简短；数字、占比、趋势、时间线与表单仍用原生卡片组件。

````xml
<card title="审批流程" subtitle="示例">
```mermaid
flowchart TD
  A[提交申请] --> B{金额超过预算?}
  B -->|是| C[主管审批]
  B -->|否| D[自动通过]
```
</card>
````

## 语法速查

回复正文直接写 `<card title="…" subtitle="…" badge="…" tone="…">…</card>` 出卡片，可与 Markdown（段落、列表、表格、`---`、图片）及以下组件混排：
- 关键数字：`<stat label="名" value="数" note="说明" tone="good|bad" trend="…" />`（连写横排；近几期数填 trend 画小走势）
- 徽标：`<badge tone="success|info|warning|danger|neutral">词</badge>`（短状态词，可放标题、条目、表格）
- 条目：`<item icon="doc" title="题" sub="小字" badge="状态" tone="…" />`（icon：`check`/`alert`/`clock`/`user`/`doc`/`file`/`star`/`info`）；右侧 `badge`/`value`/`rating` 或 `<button>` 四选一；可加 copy 一键复制、secret 遮掩显隐（单值可省 title）
- 进度：`<progress steps="步1|步2" current="2" />` 或 `<progress value="8" total="12" />`（不编百分比）
- 占比：`<share unit="单位" style="ring|bar"><part label="名" value="数" sub="小字" /></share>`（整体构成，自动算占比）
- 趋势：`<trend labels="1月|2月" values="12|15" unit="单位" style="line|bar" />`（随时间变；bar 配 `<series>` 画分组柱图）
- 条形：`<bars unit="单位" sort="desc"><part label="名" value="数" sub="小字" /></bars>`（独立数比大小；写 `<series>` 自动转分组柱图）
- 时间线：`<timeline><event time="时间" title="事件" sub="说明" tone="success|warning|danger" /></timeline>`（按先后记事）
- 提示框：`<callout tone="info|success|warning|danger" title="题">内容</callout>`（提醒或风险）
- 布局：`<columns>` 可将 2–3 个短表单字段并排（窄屏回退单列）；`<details><summary>题</summary>…</details>` 收起细节。
- 交互：`<input name="…" label="…" />`、`<choice name="…" label="…" options="A|B" required />`（`multiple` 多选、`allow-custom` 自填）、`<date name="…" label="…" />`、`<time name="…" label="…" />`、`<toggle name="…" label="…" />`，`name` 唯一；`<button primary submit>动作</button>` 回话
- `tabs` 切只读，`carousel` 比图，`collage` 拼贴，`flashcards` 翻卡。浏览只在本地，图片与链接用 HTTPS。
- 数值用 `slider`，整星用 `rating`，成组勾选用 `checklist`，逐题用 `card paged` 并附提交按钮。
- 改值只更新字段。回话按钮交回整卡，链接只导航。仅一单选且无按钮时点选即答。长文用文件或页面。
用 `{n*2}` 引字段或 `<calc name="v" value="{n*2}" />` 算中间量。`<when test="{n>0}">…</when>` 与 `<steps><step title="…">…</step></steps>` 仅放展示内容。曲线用 `<trend x="n" from="0" to="100"><series value="{v}" /></trend>`。

需要查某个组件的完整属性或更多写法时，可按需读取本技能目录下的 `reference.md`。

## 本地计算与分步阅读

引用同卡具名字段。根级 `<calc>` 定义唯一中间量。用字母或下划线开头，后接字母、数字或下划线，最多 64 字符，避开关键字、函数名和 `__custom` 后缀。表达式用花括号包住，普通正文须引用已声明的名称。空值或计算出错显示 —。接入方可以关闭计算，密码字段会让整卡停止计算。

```xml
<card title="费用估算">
<slider name="n" label="数量" default="20" />
<calc name="cost" value="{n*2}" />
<stat label="合计" value="{cost}" />
<when test="{cost >= 30}"><callout>可用折扣 <badge tone="success">符合条件</badge></callout></when>
<trend x="n" from="0" to="100" points="40"><series label="费用" value="{cost}" /></trend>
</card>
```

```xml
<card title="读图步骤">
<steps initial="1">
<step title="坐标">核对两轴单位。</step>
<step title="变化">比较首尾两点。</step>
</steps>
</card>
```

支持算术、比较（`== != < > <= >=`，不能连写，区间写成 `1 < x && x < 10`）、`and`、`or`、`not`、`条件 ? 是 : 否` 及函数 `min max round floor ceil abs sqrt pow exp ln log10 sum avg if`。`round(x, 位数)` 的位数取 −10 到 10 的整数。单式最多 500 码元，全卡最多 200 个公式槽。曲线横轴用滑块、评分或数字框，端点须合法，1–3 条系列，每条 2–100 个样点。只在本地计算，不接脚本、网络和外部钩子。

`when` 和 `steps` 都放在根级。每组 2–10 步，每步有标题。每步或条件块放 1–24 个纯展示组件，字段、动作、链接、图片、开关和其他容器放在外面。题干、控件、回执标题和地址保持静态。行内徽标也可写成 `<badge text="就绪" />`。
