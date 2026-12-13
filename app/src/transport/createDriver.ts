import type { AppConfig } from "../core/config.js";
import { DirectProtocolDriver } from "./directProtocolDriver.js";
import type { WeChatTransportDriver } from "./types.js";

/**
 * 统一传输驱动工厂：
 * 1. 配置了协议服务地址（WX_PROTOCOL_URL / PROTOCOL_URL）时启用直连驱动
 * 2. 未配置时返回未激活驱动，进入纯本地归档浏览模式
 */
export function createTransportDriver(cfg: Pick<AppConfig, "protocolUrl">): WeChatTransportDriver {
  return new DirectProtocolDriver((cfg.protocolUrl || "").trim());
}
