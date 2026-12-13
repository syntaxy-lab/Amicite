export interface ExportOptions {
  wxid: string;
  sessionIds?: string[];
  messageIds?: string[];
  format: "html" | "txt" | "csv" | "json";
  dateStart?: string;
  dateEnd?: string;
  msgTypes?: number[];
  keyword?: string;
  includeWxid?: boolean;
  includeSystem?: boolean;
  order?: "asc" | "desc";
}
