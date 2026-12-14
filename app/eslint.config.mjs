import js from "@eslint/js";
import globals from "globals";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "web/**",
      "node_modules/**",
      "client/dist/**",
      "client/node_modules/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts", "test/**/*.ts"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    files: ["src/api/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.property.name=/^(readFileSync|writeFileSync|appendFileSync|statSync|lstatSync|realpathSync|readdirSync|mkdirSync|rmSync|rmdirSync|unlinkSync|copyFileSync|renameSync|existsSync|accessSync|statfsSync|scryptSync|pbkdf2Sync|inflateSync|inflateRawSync|gunzipSync|gzipSync|execSync|spawnSync)$/]",
          message:
            "HTTP/WS 接入层 (src/api/**) 禁止调用同步阻塞 I/O、加解密或子进程 API，请改用异步非阻塞实现。",
        },
        {
          selector:
            "CallExpression[callee.name=/^(readFileSync|writeFileSync|appendFileSync|statSync|lstatSync|realpathSync|readdirSync|mkdirSync|rmSync|rmdirSync|unlinkSync|copyFileSync|renameSync|existsSync|accessSync|statfsSync|scryptSync|pbkdf2Sync|inflateSync|inflateRawSync|gunzipSync|gzipSync|execSync|spawnSync)$/]",
          message:
            "HTTP/WS 接入层 (src/api/**) 禁止调用同步阻塞 I/O、加解密或子进程 API，请改用异步非阻塞实现。",
        },
      ],
    },
  },
  {
    files: ["client/src/**/*.{ts,tsx}", "client/test/**/*.{ts,tsx}"],
    plugins: {
      "react-hooks": reactHooks,
      "jsx-a11y": jsxA11y,
    },
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      ...jsxA11y.flatConfigs.recommended.rules,
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
      // 聊天原始视频与语音附件不包含外部 WebVTT 字幕轨道文件
      "jsx-a11y/media-has-caption": "off",
      // 仅对原生 DOM 元素禁止 autoFocus，允许模态搜索框等受控组件聚焦
      "jsx-a11y/no-autofocus": ["error", { ignoreNonDOM: true }],
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  }
);
