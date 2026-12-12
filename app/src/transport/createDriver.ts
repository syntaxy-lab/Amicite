import type { AppConfig } from "../config.js";
import { DirectProtocolDriver } from "./directProtocolDriver.js";
import { HttpBridgeTransportDriver } from "./httpBridgeDriver.js";
import type { WeChatTransportDriver } from "./types.js";

/**
 * 统一传输驱动工厂：
 * 1. 优先使用单体直连协议模式（WX_PROTOCOL_URL / PROTOCOL_URL）
 * 2. 若未配置直连地址但显式配置了外置桥接地址（WX_BRIDGE_URL），兼容回退到 HTTP 桥接驱动
 * 3. 均未配置时返回未激活驱动，进入纯本地归档浏览模式
 */
export function createTransportDriver(cfg: Pick<AppConfig, "protocolUrl" | "bridgeUrl">): WeChatTransportDriver {
  const protocolUrl = (cfg.protocolUrl || "").trim();
  if (protocolUrl) {
    return new DirectProtocolDriver(protocolUrl);
  }
  const bridgeUrl = (cfg.bridgeUrl || "").trim();
  if (bridgeUrl) {
    return new HttpBridgeTransportDriver(bridgeUrl);
  }
  return new DirectProtocolDriver("");
}
