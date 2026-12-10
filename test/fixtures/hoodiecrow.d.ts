declare module "hoodiecrow-imap" {
  import type { Server } from "node:net";

  export interface HoodiecrowOptions {
    storage?: unknown;
    users?: Record<string, { password: string }>;
    plugins?: Array<string | ((server: any) => void)>;
  }

  export default function hoodiecrow(options?: HoodiecrowOptions): Server;
}
