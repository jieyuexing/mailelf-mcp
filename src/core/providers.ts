import type { ProviderId } from "./types";

export interface ProviderPreset {
  id: ProviderId;
  label: string;
  host: string;
  port: number;
  secure: boolean;
  /** Where the user gets the password, in clear words. */
  credentialHint: string;
}

/**
 * Hosts and ports follow the providers' official pages:
 * - Gmail IMAP: imap.gmail.com:993, implicit TLS —
 *   https://developers.google.com/gmail/imap/imap-smtp
 * - QQ IMAP: imap.qq.com:993, SSL/TLS, 16-character authorization code —
 *   https://help.mail.qq.com/detail/108/1090/
 */
export const PROVIDER_PRESETS: ReadonlyArray<ProviderPreset> = [
  {
    id: "gmail",
    label: "Gmail",
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    credentialHint:
      "需要应用专用密码：Google 账号 → 安全性 → 两步验证 → 应用专用密码。不要填网页登录密码。",
  },
  {
    id: "qq",
    label: "QQ 邮箱",
    host: "imap.qq.com",
    port: 993,
    secure: true,
    credentialHint:
      "需要 16 位授权码：QQ 邮箱网页版 → 设置 → 账号与安全 → 开启 IMAP 并生成授权码。不要填 QQ 密码。",
  },
  {
    id: "other",
    label: "其他 IMAP",
    host: "",
    port: 993,
    secure: true,
    credentialHint: "填对方服务商给出的 IMAP 主机、端口和密码（或应用密码）。",
  },
];

export const providerPreset = (id: ProviderId): ProviderPreset =>
  PROVIDER_PRESETS.find((preset) => preset.id === id) ?? PROVIDER_PRESETS[2]!;
