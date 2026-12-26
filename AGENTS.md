# Amicite · 兰言 开发规范（AGENTS.md）

## 1. 全局 UI 组件规范（强制遵循 shadcn/ui）

前端工程位于 `app/client/`（React 19 + TypeScript + Vite 8 + Tailwind CSS v4），**所有页面、弹窗、抽屉、表单与交互控件必须严格遵循 [https://ui.shadcn.com/](https://ui.shadcn.com/) 规范**。

### 1.1 配置与新增组件方式

- 配置文件：`app/client/components.json`（`style: "new-york"`、`baseColor: "zinc"`、`cssVariables: true`、`iconLibrary: "lucide"`、`rsc: false`）。
- **禁止手写基础交互原语**：需要新基础组件时，先通过官方 CLI 安装：
  ```bash
  cd app/client && npx shadcn@latest add <component>
  ```
- 若 CLI 生成的导入路径不是 `@/lib/utils`，统一修正为 `import { cn } from "@/lib/utils"`。
- `app/client/src/components/ui/` 中所有原语必须保持 React 19 函数式组件风格（不使用多余 `React.forwardRef`），并在根节点与子槽位保留 `data-slot="..."` 属性。

### 1.2 主题与语义化 Token 规范

- 主题配置位于 `app/client/src/index.css`：采用 **shadcn/ui 官方 Zinc oklch 基底 + 兰言品牌绿 `--primary`**，并启用 `@import "tw-animate-css";`。
- **禁止在业务组件中硬编码 Tailwind 色板或十六进制色值**（如 `bg-emerald-500`、`text-amber-600`、`bg-blue-500`、`text-sky-600`、`#06b6d4` 等）；必须使用语义化 Token：
  - 表面与文字：`bg-background`、`bg-card`、`bg-popover`、`bg-muted`、`bg-accent`、`bg-sidebar`、`text-foreground`、`text-muted-foreground`、`border-border`
  - 品牌与状态：`bg-primary` / `text-primary`、`bg-secondary`、`destructive`、`success`、`warning`、`info`、`highlight`
  - 图表：`--chart-1` ~ `--chart-5`
- 例外：二维码白底静区（`bg-white`）为扫码可读性刚需；媒体深色预览舞台使用 `dark bg-background text-foreground` 复用暗色 Token。
- 动态混色使用 `color-mix(in oklab, ...)`（不要用 `in oklch` 混合透明或中性色）。

### 1.3 场景到官方原语映射（禁止手写替代）

| 场景 | 必须使用的 shadcn/ui 原语 | 禁止写法 |
| :--- | :--- | :--- |
| 破坏性确认（删除/清空） | `AlertDialog` | 用普通 `Dialog` 或 `window.confirm` |
| 常规表单/详情弹窗 | `Dialog`（关闭按钮控制用 `showCloseButton`） | 手写 `fixed inset-0` 遮罩 |
| 侧边抽屉 / 窄屏详情栏 | `Sheet` | 手写 `<aside role="dialog">` 遮罩 |
| 复选框 / 多选列表 | `Checkbox` + `Label` | 用 Lucide `Square`/`CheckSquare` 假装复选框 |
| 单选卡片 / 单选组 | `RadioGroup` + `RadioGroupItem` + `Label` | 手写 `role="radiogroup"` + 圆点 `<span>` |
| 开关切换 | `Switch` + `Label htmlFor` | 手写滑块 `<div>` |
| 分段筛选 / 类别切换 | `ToggleGroup` / `Tabs` / `Toggle` | 手写一排自定义样式 `<button>` |
| 折叠分组 | `Collapsible` | 手写状态切换 div 折叠区 |
| 面包屑导航 | `Breadcrumb` | 手写 `<button>` + `<ChevronRight>` 拼接 |
| 快捷键提示 | `Kbd` | 裸 `<kbd>` 自行拼样式 |
| 空状态展示 | `Empty` (`EmptyHeader`/`EmptyMedia`/`EmptyTitle`/`EmptyDescription`/`EmptyContent`) | 随手拼 `border-dashed` 居中 div |
| 操作按钮 / 图标按钮 | `Button`（含 `size="xs"` / `"icon-xs"` / `"icon-sm"`）+ `Tooltip` | 裸 `<button>` 拼 hover 样式 |
| 卡片头部右上角操作/徽章 | `CardHeader` + `CardAction` | 在 `CardHeader` 内手写多余 flex 容器 |
| 提示条 / 警告 / 成功反馈 | `Alert`（`default`/`destructive`/`warning`/`success`/`info`）或 `sonner` `toast` | 彩色圆角 `<div>` 硬编码背景 |
| 图表可视化 | `ChartContainer` + `ChartTooltip` + Recharts | 未接入 `--chart-*` 的硬编码配色图表 |

### 1.4 无障碍与暗色模式规范

- 所有表单输入与开关必须通过 `Label htmlFor` 与控件 `id` 显式关联。
- 应用根节点包裹 `<TooltipProvider>`，弹窗/抽屉保留语义化 `Title` 与 `Description`（不需要视觉展示时使用 `sr-only`）。
- 图标按钮必须提供 `aria-label`。
- 状态表达不依赖单一颜色，需配合文案或图标。

## 2. 构建与验证命令

改动前端代码后必须执行：
```bash
make build-client   # 类型检查 + Vite 打包输出到 app/web/
make test           # 后端 typecheck + 前端 typecheck
```
