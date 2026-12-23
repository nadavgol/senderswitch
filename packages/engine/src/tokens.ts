/**
 * Device and app tokens: the deterministic first pass over subjects, attachment names and mailbox names.
 * Many MFPs put their model in the subject ("Scanned from Canon iR-ADV C5535", "Message from KM_C450i").
 * A model-level token is the strongest evidence short of a person confirming the device.
 */
import type { DeviceKind, DeviceToken } from "./types.ts";

interface Rule {
  catalogId: string;
  make: string;
  family: string;
  kind: DeviceKind;
  /** Each must capture the model in group 1. */
  models: RegExp[];
}

const MODEL_RULES: Rule[] = [
  { catalogId: "canon-imagerunner-advance", make: "Canon", family: "imageRUNNER ADVANCE", kind: "mfp", models: [/\b(iR[- ]?ADV(?:ANCE)?(?:\s+DX)?\s+C?\d{3,4}[A-Za-z]{0,2})\b/i, /\b(imageRUNNER\s+ADVANCE(?:\s+DX)?\s+C?\d{3,4}[A-Za-z]{0,2})\b/i] },
  { catalogId: "canon-imageclass", make: "Canon", family: "imageCLASS / i-SENSYS", kind: "mfp", models: [/\b((?:imageCLASS|i-SENSYS)\s+[A-Z]{1,3}\d{3,4}[A-Za-z]{0,3})\b/i] },
  { catalogId: "ricoh-im", make: "Ricoh", family: "IM series", kind: "mfp", models: [/\bRICOH\s+(IM\s?C?\d{3,4}[A-Z]{0,2})\b/i] },
  { catalogId: "ricoh-mp", make: "Ricoh", family: "MP series", kind: "mfp", models: [/\b(?:RICOH|Aficio)\s+(MP\s?C?\d{3,4}[A-Z]{0,3})\b/i] },
  { catalogId: "konica-bizhub-i", make: "Konica Minolta", family: "bizhub i-Series", kind: "mfp", models: [/\bKM[_-](C?\d{3,4}i)\b/i, /\b(bizhub\s+C?\d{3,4}i)\b/i] },
  { catalogId: "konica-bizhub-8", make: "Konica Minolta", family: "bizhub 8-series", kind: "mfp", models: [/\bKM[_-](C?(?:258|308|368|458|558|658|659|759|227|287|367)e?)\b/i, /\b(bizhub\s+C?(?:258|308|368|458|558|658|659|759|227|287|367)e?)\b/i] },
  { catalogId: "konica-bizhub-legacy", make: "Konica Minolta", family: "bizhub (older generations)", kind: "mfp", models: [/\bKM[_-](?!C?(?:258|308|368|458|558|658|659|759|227|287|367)e?\b)(C?\d{3,4}e?)\b/i, /\b(bizhub\s+(?!C?(?:258|308|368|458|558|658|659|759|227|287|367)e?\b)C?\d{3,4}e?)\b/i] },
  { catalogId: "xerox-altalink", make: "Xerox", family: "AltaLink", kind: "mfp", models: [/\b(AltaLink\s+[BC]\d{4})\b/i] },
  { catalogId: "xerox-versalink", make: "Xerox", family: "VersaLink", kind: "mfp", models: [/\b(VersaLink\s+[BC]\d{3,4})\b/i] },
  { catalogId: "xerox-workcentre", make: "Xerox", family: "WorkCentre", kind: "mfp", models: [/\b(WorkCentre\s+\d{4}[A-Za-z]{0,2})\b/i] },
  { catalogId: "kyocera-taskalfa", make: "Kyocera", family: "TASKalfa / ECOSYS", kind: "mfp", models: [/\b(TASKalfa\s+\d{3,4}c?i?)\b/i, /\b(ECOSYS\s+[MP]A?\d{4}[a-z]{0,5})\b/i] },
  { catalogId: "hp-laserjet-enterprise", make: "HP", family: "LaserJet Enterprise / Managed", kind: "mfp", models: [/\b((?:Color\s+)?LaserJet\s+(?:Enterprise|Managed)(?:\s+Flow)?(?:\s+MFP)?\s+[A-Z]?\d{3,5}[a-z]{0,3})\b/i] },
  { catalogId: "hp-laserjet-pro", make: "HP", family: "LaserJet Pro MFP", kind: "mfp", models: [/\b((?:Color\s+)?LaserJet\s+Pro(?:\s+MFP)?\s+[A-Z]?\d{3,5}[a-z]{0,3})\b/i] },
  { catalogId: "hp-officejet-pro", make: "HP", family: "OfficeJet Pro", kind: "mfp", models: [/\b(OfficeJet\s+Pro\s+[A-Z]?\d{3,5}[a-z]{0,3})\b/i] },
  { catalogId: "sharp-mx-bp", make: "Sharp", family: "MX / BP series", kind: "mfp", models: [/\b((?:MX|BP)-[A-Z]?\d{2,4}[A-Z]{0,2})\b/] },
  { catalogId: "brother-mfc", make: "Brother", family: "MFC / DCP / ADS", kind: "mfp", models: [/\b((?:MFC|DCP|ADS)-[A-Z]?\d{3,4}[A-Z]{0,3})\b/] },
  { catalogId: "lexmark", make: "Lexmark", family: "CX / MX / XC", kind: "mfp", models: [/\bLexmark\s+((?:CX|MX|XC|MB|XM)\d{3,4}[a-z]{0,4})\b/i] },
  { catalogId: "toshiba-estudio", make: "Toshiba", family: "e-STUDIO", kind: "mfp", models: [/\b(e-?STUDIO\s?\d{3,4}[A-Z]{0,2})\b/i] },
  { catalogId: "epson-workforce", make: "Epson", family: "WorkForce", kind: "mfp", models: [/\b(WorkForce\s+(?:Enterprise\s+|Pro\s+)?W?F?-?[A-Z]{0,2}\d{3,5}[A-Z]{0,2})\b/i] },
  { catalogId: "fujifilm-apeos", make: "Fujifilm", family: "Apeos", kind: "mfp", models: [/\b(Apeos(?:Port)?(?:-[IVX]+)?\s+C?\d{3,4}[A-Za-z]{0,2})\b/i] },
];

/** Make-only tokens. catalogId is null because the family is not known. */
const MAKE_RULES: { make: string; re: RegExp }[] = [
  { make: "Canon", re: /\bcanon\b/i },
  { make: "Ricoh", re: /\b(?:ricoh|aficio)\b/i },
  { make: "Konica Minolta", re: /\b(?:konica|minolta|bizhub)\b|\bKM_/i },
  { make: "Xerox", re: /\bxerox\b/i },
  { make: "Kyocera", re: /\bkyocera\b/i },
  { make: "HP", re: /\bHP\b|\bhewlett\b|\blaserjet\b|\bofficejet\b|\bpagewide\b/ },
  { make: "Sharp", re: /\bsharp\b/i },
  { make: "Brother", re: /\bbrother\b/i },
  { make: "Lexmark", re: /\blexmark\b/i },
  { make: "Toshiba", re: /\btoshiba\b/i },
  { make: "Epson", re: /\bepson\b/i },
  { make: "Fujifilm", re: /\bfuji\s?(?:film|xerox)\b|\bapeos/i },
];

const APP_RULES: { catalogId: string; make: string; family: string; kind: DeviceKind; re: RegExp }[] = [
  { catalogId: "quickbooks-desktop", make: "Intuit", family: "QuickBooks Desktop", kind: "app", re: /\bquickbooks\b/i },
  { catalogId: "sage-50", make: "Sage", family: "Sage 50", kind: "app", re: /\bsage\s?(?:50|100|200|300)\b/i },
  { catalogId: "wordpress-smtp", make: "WordPress", family: "WP Mail SMTP and similar plugins", kind: "app", re: /\bwordpress\b|\bwp[- ]?mail\b|\bwoocommerce\b/i },
  { catalogId: "veeam", make: "Veeam", family: "Backup & Replication", kind: "backup", re: /\bveeam\b/i },
  { catalogId: "synology-dsm", make: "Synology", family: "DSM", kind: "nas", re: /\bsynology\b|\bdiskstation\b/i },
  { catalogId: "qnap-qts", make: "QNAP", family: "QTS", kind: "nas", re: /\bqnap\b/i },
  { catalogId: "apc-nmc", make: "APC", family: "Network Management Card / PowerChute", kind: "other", re: /\bpowerchute\b|\bAPC\b.*\bUPS\b|\bUPS\b.*\b(?:battery|on battery|power)\b/ },
  { catalogId: "sql-database-mail", make: "Microsoft", family: "SQL Server Database Mail", kind: "app", re: /\bsql\s?server\b|\bdatabase mail\b|\bsql agent\b/i },
  { catalogId: "papercut", make: "PaperCut", family: "PaperCut MF / NG", kind: "app", re: /\bpapercut\b/i },
  { catalogId: "dell-idrac", make: "Dell", family: "iDRAC", kind: "other", re: /\biDRAC\b/ },
  { catalogId: "hpe-ilo", make: "HPE", family: "iLO AlertMail", kind: "other", re: /\biLO\b/ },
];

const GENERIC_SCAN = /\bscan(?:ned|ner|ning|s)?\b|\bcopier\b|\bmfp\b|\bmfd\b|\bprinter\b|\bscan[- ]?to[- ]?e?-?mail\b/i;
const SCRIPT_HINT = /\bjob\b.*\b(?:completed|failed|succeeded|finished)\b|\bcron\b|\bbackup\b.*\b(?:completed|failed|success)\b|\balerts?\b|\bnotifications?\b|\bmonitor(?:ing)?\b|\bno-?reply\b|\bautomation\b/i;

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

/** Every device or app token in a piece of text, strongest first. */
export function extractTokens(text: string): DeviceToken[] {
  const out: DeviceToken[] = [];
  if (!text) return out;
  const seenMakes = new Set<string>();
  for (const r of MODEL_RULES) {
    for (const re of r.models) {
      const m = re.exec(text);
      if (!m?.[1]) continue;
      out.push({ level: "model", kind: r.kind, make: r.make, family: r.family, model: clean(m[1]), catalogId: r.catalogId, text: clean(m[0]) });
      seenMakes.add(r.make);
      break;
    }
  }
  for (const r of APP_RULES) {
    const m = r.re.exec(text);
    if (m) out.push({ level: "app", kind: r.kind, make: r.make, family: r.family, model: null, catalogId: r.catalogId, text: clean(m[0]) });
  }
  for (const r of MAKE_RULES) {
    if (seenMakes.has(r.make)) continue;
    const m = r.re.exec(text);
    if (m) out.push({ level: "make", kind: "mfp", make: r.make, family: null, model: null, catalogId: null, text: clean(m[0]) });
  }
  if (!out.length) {
    const g = GENERIC_SCAN.exec(text);
    if (g) out.push({ level: "generic", kind: "mfp", make: null, family: null, model: null, catalogId: null, text: clean(g[0]) });
  }
  return out;
}

export const looksLikeScript = (text: string) => SCRIPT_HINT.test(text);

/**
 * Words a stored subject template may contain: product vocabulary the token rules read, plus generic
 * words that describe what a device or job is doing. Every other word is replaced, because subjects
 * routinely carry people's names, client names and matter references.
 */
const SAFE_WORDS = new Set(
  `scan scanned scanner scanning scans copier mfp mfd printer print printed copy fax to e-mail email mail from message messages
sent send sending by the a an of on at in for your you new document documents attached attachment file files image images pdf
received job jobs completed complete failed failure succeeded success successful finished error errors warning warnings cron
backup backups alert alerts notification notifications monitor monitoring no-reply noreply automation automated report reports
daily weekly monthly nightly summary status invoice invoices statement statements order orders receipt receipts payment reminder
test device low toner paper jam battery power ups apc server system service task tasks scheduled schedule update updates ready
replication vm vms object objects volume disk drive network security user
is has was with and or not no re fw fwd ref id page pages
canon ricoh aficio konica minolta bizhub km xerox kyocera hp hewlett packard laserjet officejet pagewide sharp brother lexmark
toshiba epson fuji film fujifilm apeos apeosport quickbooks intuit sage wordpress wp wp-mail wpmail sqlserver woocommerce veeam synology
diskstation qnap powerchute sql database agent papercut idrac ilo dell hpe microsoft
imagerunner advance imageclass i-sensys altalink versalink workcentre taskalfa ecosys enterprise managed flow pro color
e-studio estudio workforce dx adv ir ir-adv mx bp mfc dcp ads im mp`
    .split(/\s+/)
    .filter(Boolean),
);

/**
 * Turns a subject into a template that is safe to store. Recognised model and app names are kept whole,
 * words on the allowlist are kept, email addresses become <email>, numbers become # and every other
 * word becomes _. Raw subjects never reach the database. Running it twice gives the same result.
 */
export function subjectTemplate(subject: string): string {
  const keep: string[] = [];
  let s = subject.replace(/\u0000/g, " ");
  for (const t of extractTokens(s)) {
    // Model rules match only a product name. App rules can span other words ("APC ... UPS"), so an app
    // match is kept whole only when every word in it is on the allowlist.
    const known = () => t.text.split(" ").every((w) => /^\d{1,3}$/.test(w) || SAFE_WORDS.has(w.toLowerCase().replace(/\d{1,3}$/, "")));
    if (t.level !== "model" && !(t.level === "app" && known())) continue;
    const i = s.indexOf(t.text);
    if (i === -1) continue;
    s = `${s.slice(0, i)}\u0000${keep.push(t.text) - 1}\u0000${s.slice(i + t.text.length)}`;
  }
  const word = (w: string) => (SAFE_WORDS.has(w.toLowerCase()) ? w : /^\d$/.test(w) ? w : /^\d+$/.test(w) ? "#" : "_");
  s = s
    .split(/(\u0000\d+\u0000)/)
    .map((part) => {
      const kept = /^\u0000(\d+)\u0000$/.exec(part);
      if (kept) return keep[Number(kept[1])] ?? "";
      return part.replace(/[^\s<>@"']+@[^\s<>@"']+\.[a-z]{2,}/gi, "<email>").replace(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu, word);
    })
    .join("")
    .replace(/_(?:[\s,.;:/-]*_)+/g, "_");
  return clean(s).slice(0, 90);
}

/** Catalog ids the token rules can produce. The catalog test checks each one exists. */
export const TOKEN_CATALOG_IDS: string[] = [...new Set([...MODEL_RULES.map((r) => r.catalogId), ...APP_RULES.map((r) => r.catalogId)])];

/** Looks a confirmed make and model up against the same rules, so a typed "Ricoh IM C3000" finds its catalog entry. */
export function catalogIdFor(make: string | null, model: string | null): string | null {
  const find = (text: string) => extractTokens(text).find((t) => t.level === "model" || t.level === "app")?.catalogId ?? null;
  const text = [make, model].filter(Boolean).join(" ");
  // A person may type a bare model number ("Konica C364e"): retry with the family word each maker's rule expects.
  const hint = /konica|minolta/i.test(make ?? "") ? "bizhub" : /ricoh/i.test(make ?? "") ? "RICOH" : /lexmark/i.test(make ?? "") ? "Lexmark" : "";
  return find(text) ?? (hint && model ? find(`${hint} ${model}`) : null);
}
