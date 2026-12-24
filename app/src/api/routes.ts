export interface RouteDef {
  method: "GET" | "POST" | "DELETE";
  path: string;
  handler: string;
}

/**
 * 权威主路由表（遵循 REST 资源化与 IETF RFC 9110 方法语义）。
 */
export const PRIMARY_ROUTES: RouteDef[] = [
  // 实时事件推送 (SSE)
  { method: "GET", path: "/api/events/stream", handler: "eventsStreamHandle" },

  // 账号接入、登录、掉线、重登、退出与删除
  { method: "GET", path: "/api/wx/list", handler: "wxListHandle" },
  { method: "POST", path: "/api/wx/login", handler: "wxLoginHandle" },
  { method: "GET", path: "/api/wx/status", handler: "wxStatusHandle" },
  { method: "GET", path: "/api/wx/captcha/status", handler: "wxCaptchaStatusHandle" },
  { method: "POST", path: "/api/wx/captcha/stop", handler: "wxCaptchaStopHandle" },
  { method: "POST", path: "/api/wx/logout", handler: "wxLogoutHandle" },
  { method: "POST", path: "/api/wx/disconnect", handler: "wxDisconnectHandle" },
  { method: "DELETE", path: "/api/wx/del", handler: "wxDelHandle" },

  // 统一备份资源：GET 查询状态/可选会话/历史，POST 执行或取消 (action)
  { method: "GET", path: "/api/wx/backup", handler: "backupQueryHandle" },
  { method: "POST", path: "/api/wx/backup", handler: "backupActionHandle" },

  // 统一传回手机资源：GET 查询状态/就绪度/可选会话，POST 启动或取消 (action)
  { method: "GET", path: "/api/wx/restore", handler: "restoreQueryHandle" },
  { method: "POST", path: "/api/wx/restore", handler: "restoreActionHandle" },

  // 跨设备迁移包与微备份目录导入导出
  { method: "GET", path: "/api/backup/export_package", handler: "backupExportPackageHandle" },
  { method: "POST", path: "/api/backup/import_package", handler: "backupImportPackageHandle" },
  { method: "GET", path: "/api/backup/import_job", handler: "backupImportJobHandle" },
  { method: "POST", path: "/api/backup/wxbackup/scan", handler: "wxBackupScanHandle" },
  { method: "POST", path: "/api/backup/wxbackup/import", handler: "wxBackupImportHandle" },

  // 统一账号访问口令：GET 查询/校验，POST 校验/修改/关闭
  { method: "GET", path: "/api/pwd", handler: "pwdHandle" },
  { method: "POST", path: "/api/pwd", handler: "pwdHandle" },

  // 会话、消息、通讯录、多媒体与统一导出
  { method: "GET", path: "/api/msg/friend_list", handler: "friendListHandle" },
  { method: "GET", path: "/api/msg/sess_list", handler: "sessListHandle" },
  { method: "GET", path: "/api/msg/sess_chat", handler: "msgChatHandle" },
  { method: "DELETE", path: "/api/msg/delete", handler: "msgDeleteHandle" },
  { method: "GET", path: "/api/msg/search", handler: "searchHandle" },
  { method: "GET", path: "/api/msg/export", handler: "exportChatHandle" },
  { method: "POST", path: "/api/msg/export", handler: "exportChatHandle" },
  { method: "GET", path: "/api/msg/media", handler: "mediaGalleryHandle" },
  { method: "POST", path: "/api/msg/star", handler: "starMessageHandle" },
  { method: "GET", path: "/api/msg/convert_video", handler: "convertVideoHandle" },
  { method: "GET", path: "/api/msg/video_raw", handler: "videoRawHandle" },
  { method: "GET", path: "/api/msg/convert_voice", handler: "convertVoiceHandle" },
  { method: "GET", path: "/api/msg/voice_raw", handler: "voiceRawHandle" },
  { method: "GET", path: "/api/msg/file_preview", handler: "filePreviewHandle" },
  { method: "GET", path: "/api/msg/file_raw", handler: "fileRawHandle" },
  { method: "GET", path: "/api/msg/emoji_proxy", handler: "emojiProxyHandle" },

  // 统一数据分析与年度报告（支持 refresh=1 与 include=years,yearly）
  { method: "GET", path: "/api/analytics", handler: "analyticsHandle" },

  // 统一应用引导、设备名、健康、日志、目录与存储路径
  { method: "GET", path: "/api/app/bootstrap", handler: "appBootstrapHandle" },
  { method: "POST", path: "/api/app/notice/ack", handler: "noticeAckHandle" },
  { method: "GET", path: "/api/app/device_name", handler: "deviceNameHandle" },
  { method: "POST", path: "/api/app/device_name", handler: "deviceNameHandle" },
  { method: "GET", path: "/api/app/update/check", handler: "appUpdateCheckHandle" },
  { method: "GET", path: "/api/app/update/status", handler: "appUpdateStatusHandle" },
  { method: "POST", path: "/api/app/update/apply", handler: "appUpdateApplyHandle" },
  { method: "POST", path: "/api/app/update/cancel", handler: "appUpdateCancelHandle" },
  { method: "GET", path: "/api/app/health", handler: "appHealthHandle" },
  { method: "GET", path: "/api/app/logs", handler: "appLogsHandle" },
  { method: "DELETE", path: "/api/app/logs", handler: "appLogsHandle" },
  { method: "GET", path: "/api/app/folders", handler: "foldersHandle" },
  { method: "POST", path: "/api/app/folders", handler: "foldersHandle" },
  { method: "GET", path: "/api/app/storage_path", handler: "storagePathHandle" },
  { method: "POST", path: "/api/app/storage_path", handler: "storagePathHandle" },
  { method: "GET", path: "/api/app/storage/temp_cache", handler: "storageTempCacheHandle" },
  { method: "POST", path: "/api/app/storage/temp_cache", handler: "storageTempCacheHandle" },

  // 本地媒体缓存与前端 SPA
  { method: "GET", path: "/WeChatFiles/*", handler: "fileHandle" },
  { method: "GET", path: "/all/*", handler: "fileHandle" },
  { method: "GET", path: "/en/*", handler: "fileHandle" },
  { method: "GET", path: "/index", handler: "indexHandle" },
  { method: "GET", path: "/*", handler: "func1" },
];

/**
 * @deprecated 历史兼容路由别名表（仅保留向后兼容，新客户端与测试应优先调用 `PRIMARY_ROUTES`）。
 */
export const LEGACY_COMPAT_ROUTES: RouteDef[] = [
  { method: "POST", path: "/api/wx/del", handler: "wxDelHandle" },
  { method: "GET", path: "/api/wx/backup_status", handler: "backupQueryHandle" },
  { method: "GET", path: "/api/wx/restore_status", handler: "restoreQueryHandle" },
  { method: "GET", path: "/api/wx/restore_readiness", handler: "restoreQueryHandle" },
  { method: "GET", path: "/api/pwd/valid", handler: "pwdHandle" },
  { method: "POST", path: "/api/msg/delete", handler: "msgDeleteHandle" },
  { method: "POST", path: "/api/app/logs", handler: "appLogsHandle" },
];

export const ROUTES: RouteDef[] = [...PRIMARY_ROUTES, ...LEGACY_COMPAT_ROUTES];
