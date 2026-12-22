import { createRequire } from "node:module";
import type { CatalogEntry, Deadlines } from "./types.ts";

const require = createRequire(import.meta.url);
export const CATALOG = require("../catalog.json") as CatalogEntry[];
/** Default dates. The web app keeps its own editable copy in the database: Microsoft has moved these before. */
export const DEFAULT_DEADLINES = require("../deadlines.json") as Deadlines & { sources: Record<string, string> };

export * from "./types.ts";
export { analyse, rankExemptions, type AnalyseOptions } from "./analyse.ts";
export { parseBundle, csvToBundle, smtpAuthCsvToRows, parseCsv, ParseError, minimise, validAddress, cleanIp } from "./parse.ts";
export { extractTokens, subjectTemplate, TOKEN_CATALOG_IDS, catalogIdFor } from "./tokens.ts";
export { runbookMarkdown, clientEmail, exemptionBlock, psQuote, ROUTE_LABEL, MS } from "./runbook.ts";
export { failCode } from "./evidence.ts";
