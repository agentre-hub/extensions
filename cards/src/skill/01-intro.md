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
