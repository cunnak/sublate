/**
 * check-legacy-import-card.mjs — S2-E2-01 static guard for the D2.2 1A legacy import card.
 * Zero dependencies. Run: node e2e/m6/check-legacy-import-card.mjs
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..", "..");
const settingsPath = path.join(desktop, "src", "pages", "settings", "SettingsPage.tsx");
const ipcPath = path.join(desktop, "shared", "ipc-contract.ts");
const i18nPath = path.join(desktop, "src", "i18n", "zh-CN.ts");

function stripComments(text) {
  const withoutBlocks = text.replace(/\/\*[\s\S]*?\*\//g, (match) => "\n".repeat((match.match(/\n/g) || []).length));
  return withoutBlocks.replace(/\/\/[^\n]*/g, "");
}

const checks = [];
function check(name, pass, detail) {
  checks.push({ name, pass, detail });
  if (!pass) console.error("[FAIL] " + name + (detail ? " :: " + detail : ""));
}
function keysOf(block) {
  return [...block.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/gm)].map((match) => match[1]).sort();
}

const source = readFileSync(settingsPath, "utf8");
const code = stripComments(source);
const ipc = readFileSync(ipcPath, "utf8");
const i18n = readFileSync(i18nPath, "utf8");
const legacyI18n = i18n
  .split("\n")
  .filter((line) => line.includes("settings.legacy_import."))
  .join("\n");

const infoBlock = ipc.match(/export interface LegacyImportInfo \{([\s\S]*?)\n\}/);
check("legacy-info-interface", Boolean(infoBlock));
if (infoBlock) {
  const infoKeys = keysOf(infoBlock[1]);
  check(
    "legacy-info-4-keys",
    JSON.stringify(infoKeys) === JSON.stringify(["available", "completed", "has_credential", "source_dir"]),
    infoKeys.join(","),
  );
}
check("appinfo-legacy-optional", ipc.includes("legacy_import?: LegacyImportInfo;"));

const rpcBlock = ipc.match(/"app\.legacy_import\.run": \{([\s\S]*?)\n  \};/);
const rpcText = rpcBlock ? rpcBlock[1] : "";
check(
  "run-params-include-credential",
  rpcText.includes("params: { include_credential?: boolean };"),
);
check(
  "run-result-3-keys",
  ["imported_tables: Record<string, number>;", "credential_imported: boolean;", "source_dir: string;"].every(
    (field) => rpcText.includes(field),
  ),
);
check(
  "run-old-fields-removed",
  Boolean(rpcBlock) && !/\b(imported|skipped|db_bytes|has_key|backup_path|imported_at)\s*:/.test(rpcText),
);

check("available-gate", /const legacyAvailable = legacyInfo\.available === true;/.test(code));
check("completed-branch", /const legacyCompleted = legacyInfo\.completed === true;/.test(code));
check(
  "completed-readonly",
  code.includes('data-testid="settings-legacy-import-completed"') && code.includes("{legacyAvailable && !legacyCompleted ? ("),
);
check(
  "visible-gate",
  /const legacyVisible = legacyAvailable \|\| legacyCompleted;/.test(code) && /\{legacyVisible \? \(/.test(code),
);
check(
  "source-dir-available",
  /const legacySourceDir = pickString\(legacyInfo, \["source_dir"\]\);/.test(code) &&
    /legacyAvailable && legacySourceDir/.test(code) &&
    code.includes('data-testid="settings-legacy-import-source"'),
);
check("has-credential", /const legacyHasCredential = legacyInfo\.has_credential === true;/.test(code));
check(
  "credential-checkbox",
  code.includes('data-testid="settings-legacy-import-credential"') &&
    code.includes("checked={legacyIncludeCredential}") &&
    code.includes("if (legacyHasCredential && legacyIncludeCredential) params.include_credential = true;"),
);
check(
  "result-summary",
  code.includes("asRecord(legacyResult?.imported_tables)") &&
    code.includes("legacyRowTotal") &&
    code.includes('data-testid="settings-legacy-import-result"'),
);
check("no-reimport", !/reimport/i.test(code) && !code.includes("setLegacyConfirm"));
check("no-old-fields", !/db_bytes|has_key|has_config|imported_at|legacyStats/.test(code));
check("no-bare-cjk", !/[\u4e00-\u9fff]/.test(code));
check("no-bili-settings", !/bili[-_]scribe/i.test(source));
check("no-bili-i18n", !/bili[-_]scribe/i.test(legacyI18n));
check("no-old-i18n-keys", !/(stats|key\.ready|key\.missing|skipped|reimport)/.test(legacyI18n));

const failed = checks.filter((entry) => !entry.pass);
if (failed.length) {
  console.log("LEGACY_CARD_CHECKS=0 FAIL");
  process.exitCode = 1;
} else {
  console.log("LEGACY_CARD_CHECKS=" + checks.length + " PASS");
}
