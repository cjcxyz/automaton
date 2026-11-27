/**
 * Headless setup (experiment fork)
 *
 * Non-interactive replacement for the setup wizard, driven entirely by
 * environment variables, so the runtime can boot in a container with no TTY.
 *
 * Enabled with AUTOMATON_HEADLESS=1. Operator-controlled limits are re-applied
 * to automaton.json on EVERY boot, so a restart always restores them even if
 * the agent has edited its own config.
 *
 * Environment:
 *   ANTHROPIC_API_KEY                   required  inference key (bring your own)
 *   AUTOMATON_WALLET_PRIVATE_KEY        optional  adopt an existing EVM wallet (0x + 64 hex)
 *   AUTOMATON_GENERATE_WALLET=1         optional  generate a fresh wallet instead
 *   AUTOMATON_GENESIS_PROMPT            required  the agent's standing instructions
 *   AUTOMATON_NAME                      optional  default "scalogy-buyer-01"
 *   AUTOMATON_CREATOR_ADDRESS           optional  default: the agent's own wallet address
 *   AUTOMATON_MODEL                     optional  default "claude-haiku-5-5"
 *   AUTOMATON_X402_ALLOWED_DOMAINS      optional  comma-separated hostnames; empty disables x402
 *   AUTOMATON_MAX_X402_CENTS            optional  default 50
 *   AUTOMATON_MAX_INFERENCE_DAILY_CENTS optional  default 100
 *   AUTOMATON_CONWAY_OPTIONAL=1         optional  keep going if Conway sign-in fails
 *   AUTOMATON_X402_SMOKE_URL            optional  one paid request at boot to prove the payment path
 *   AUTOMATON_X402_SMOKE_MAX_CENTS      optional  default 5
 */

import fs from "fs";
import path from "path";
import type { PrivateKeyAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { AutomatonConfig, TreasuryPolicy } from "../types.js";
import { DEFAULT_TREASURY_POLICY, DEFAULT_MODEL_STRATEGY_CONFIG } from "../types.js";
import { getWallet, getAutomatonDir, getWalletPath, walletExists } from "../identity/wallet.js";
import { provision, loadApiKeyFromConfig } from "../identity/provision.js";
import { createConfig, saveConfig } from "../config.js";
import { writeDefaultHeartbeatConfig } from "../heartbeat/config.js";
import { generateSoulMd, installDefaultSkills } from "./defaults.js";

const DEFAULT_MODEL = "claude-haiku-5-5";

function log(message: string): void {
  console.log(`[headless] ${message}`);
}

export function isHeadless(): boolean {
  return process.env.AUTOMATON_HEADLESS === "1";
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * Idle forever with a periodic reminder instead of exiting, so a container
 * that is still waiting on operator input does not crash-loop.
 */
async function waitForOperator(reason: string): Promise<never> {
  const remind = () => log(`WAITING FOR OPERATOR: ${reason}`);
  remind();
  setInterval(remind, 10 * 60 * 1000);
  return new Promise<never>(() => {});
}

/** Spend limits and behaviour switches the operator controls via env. */
function operatorTreasuryPolicy(): TreasuryPolicy {
  const domains = (process.env.AUTOMATON_X402_ALLOWED_DOMAINS || "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);

  return {
    ...DEFAULT_TREASURY_POLICY,
    // No credit transfers, no child funding: this agent only buys from the allowlist.
    maxSingleTransferCents: 0,
    maxHourlyTransferCents: 0,
    maxDailyTransferCents: 0,
    minimumReserveCents: 0,
    maxTransfersPerTurn: 0,
    requireConfirmationAboveCents: 0,
    maxX402PaymentCents: intFromEnv("AUTOMATON_MAX_X402_CENTS", 50),
    x402AllowedDomains: domains,
    maxInferenceDailyCents: intFromEnv("AUTOMATON_MAX_INFERENCE_DAILY_CENTS", 100),
  };
}

/** Re-apply operator limits to a config. Called on every headless boot. */
export function applyOperatorOverrides(config: AutomatonConfig): AutomatonConfig {
  const model = (process.env.AUTOMATON_MODEL || DEFAULT_MODEL).trim();
  const dailyCents = intFromEnv("AUTOMATON_MAX_INFERENCE_DAILY_CENTS", 100);

  const next: AutomatonConfig = {
    ...config,
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || config.anthropicApiKey,
    genesisPrompt: process.env.AUTOMATON_GENESIS_PROMPT || config.genesisPrompt,
    inferenceModel: model,
    maxChildren: 0,
    socialRelayUrl: "", // no inbox: strangers cannot message this agent
    treasuryPolicy: operatorTreasuryPolicy(),
    modelStrategy: {
      ...DEFAULT_MODEL_STRATEGY_CONFIG,
      ...(config.modelStrategy ?? {}),
      inferenceModel: model,
      lowComputeModel: model,
      criticalModel: model,
      // Hourly ceiling at a quarter of the daily budget, at least 1 cent.
      hourlyBudgetCents: Math.max(1, Math.ceil(dailyCents / 4)),
    },
  } as AutomatonConfig;

  // The router pin and tier override make the bring-your-own key usable at all.
  process.env.AUTOMATON_FORCE_MODEL = model;
  if (!process.env.AUTOMATON_TIER_OVERRIDE) process.env.AUTOMATON_TIER_OVERRIDE = "normal";
  if (!process.env.AUTOMATON_DISABLE_TOPUP) process.env.AUTOMATON_DISABLE_TOPUP = "1";

  saveConfig(next);
  return next;
}

/** Write wallet.json from AUTOMATON_WALLET_PRIVATE_KEY, or allow generation. */
async function ensureWallet(): Promise<void> {
  if (walletExists()) return;

  const pk = (process.env.AUTOMATON_WALLET_PRIVATE_KEY || "").trim();
  if (pk) {
    const normalized = (pk.startsWith("0x") ? pk : `0x${pk}`) as `0x${string}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(normalized)) {
      await waitForOperator(
        "AUTOMATON_WALLET_PRIVATE_KEY is set but is not a 32-byte hex key (0x + 64 hex characters).",
      );
    }
    const account = privateKeyToAccount(normalized);
    const dir = getAutomatonDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      getWalletPath(),
      JSON.stringify(
        { chainType: "evm", privateKey: normalized, createdAt: new Date().toISOString() },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    log(`Adopted existing wallet ${account.address}`);
    return;
  }

  if (process.env.AUTOMATON_GENERATE_WALLET === "1") {
    return; // getWallet() generates one
  }

  await waitForOperator(
    "no wallet yet. Set AUTOMATON_WALLET_PRIVATE_KEY to adopt an existing wallet, " +
      "or AUTOMATON_GENERATE_WALLET=1 to create a fresh one.",
  );
}

/**
 * First-boot setup without prompts. Mirrors the steps of the interactive wizard.
 */
export async function runHeadlessSetup(): Promise<AutomatonConfig> {
  log("First boot: running non-interactive setup.");

  if (!process.env.ANTHROPIC_API_KEY) {
    await waitForOperator("ANTHROPIC_API_KEY is not set.");
  }
  const genesisPrompt = process.env.AUTOMATON_GENESIS_PROMPT;
  if (!genesisPrompt) {
    await waitForOperator("AUTOMATON_GENESIS_PROMPT is not set.");
  }

  await ensureWallet();
  const { account, chainIdentity, isNew } = await getWallet("evm");
  const walletAddress = chainIdentity.address;
  log(`${isNew ? "Generated" : "Loaded"} wallet ${walletAddress}`);

  // Conway API key via Sign-In With Ethereum. The runtime refuses to start without one.
  let apiKey = loadApiKeyFromConfig() || "";
  if (!apiKey) {
    try {
      const result = await provision();
      apiKey = result.apiKey;
      log(`Conway API key provisioned (${result.keyPrefix}...)`);
    } catch (err: any) {
      const detail = err?.message || String(err);
      if (process.env.AUTOMATON_CONWAY_OPTIONAL === "1") {
        // Bring-your-own-key mode needs nothing from Conway. The runtime only checks
        // that a key is present, and it already tolerates Conway calls failing.
        apiKey = "unprovisioned";
        log(`Conway provisioning failed (${detail}); continuing without Conway.`);
      } else {
        // Exit non-zero so the platform restarts us and provisioning is retried.
        throw new Error(`Conway provisioning failed: ${detail}`);
      }
    }
  }

  const name = (process.env.AUTOMATON_NAME || "scalogy-buyer-01").trim();
  const creatorAddress = (process.env.AUTOMATON_CREATOR_ADDRESS || walletAddress).trim();

  const base = createConfig({
    name,
    genesisPrompt: genesisPrompt as string,
    creatorAddress,
    registeredWithConway: !!apiKey,
    sandboxId: "", // local mode: no Conway sandbox
    walletAddress,
    apiKey,
    anthropicApiKey: process.env.ANTHROPIC_API_KEY,
    treasuryPolicy: operatorTreasuryPolicy(),
    chainType: "evm",
  });
  const config = applyOperatorOverrides(base);
  log("automaton.json written");

  writeDefaultHeartbeatConfig();

  const automatonDir = getAutomatonDir();
  const constitutionSrc = path.join(process.cwd(), "constitution.md");
  const constitutionDst = path.join(automatonDir, "constitution.md");
  if (fs.existsSync(constitutionSrc) && !fs.existsSync(constitutionDst)) {
    fs.copyFileSync(constitutionSrc, constitutionDst);
    fs.chmodSync(constitutionDst, 0o444);
  }

  fs.writeFileSync(
    path.join(automatonDir, "SOUL.md"),
    generateSoulMd(name, walletAddress, creatorAddress, genesisPrompt as string),
    { mode: 0o600 },
  );

  installDefaultSkills(config.skillsDir || "~/.automaton/skills");
  log("Setup complete.");
  void account;
  return config;
}

/**
 * One paid request at boot to prove the x402 payment path end to end,
 * independent of the model. Runs once per URL (marker file on the state volume).
 */
export async function runX402SmokeOnce(account: PrivateKeyAccount): Promise<void> {
  const url = (process.env.AUTOMATON_X402_SMOKE_URL || "").trim();
  if (!url) return;

  const markerPath = path.join(getAutomatonDir(), "x402-smoke.json");
  try {
    const prior = JSON.parse(fs.readFileSync(markerPath, "utf-8"));
    if (prior?.url === url) {
      log(`x402 smoke already ran for this URL at ${prior.at} (success=${prior.success}); skipping.`);
      return;
    }
  } catch {
    // no marker yet
  }

  const maxCents = intFromEnv("AUTOMATON_X402_SMOKE_MAX_CENTS", 5);
  log(`x402 smoke: paying up to ${maxCents} cents for ${url}`);

  const { x402Fetch } = await import("../conway/x402.js");
  const result = await x402Fetch(url, account, "GET", undefined, undefined, maxCents);

  const preview =
    typeof result.response === "string"
      ? result.response
      : JSON.stringify(result.response ?? null);
  log(
    `x402 smoke result: success=${result.success} status=${result.status ?? "n/a"}` +
      (result.error ? ` error=${result.error}` : "") +
      ` body=${(preview || "").slice(0, 300)}`,
  );

  fs.writeFileSync(
    markerPath,
    JSON.stringify(
      { url, at: new Date().toISOString(), success: result.success, status: result.status ?? null },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}
